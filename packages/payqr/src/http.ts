#!/usr/bin/env node
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createRateLimiter, createSessionRegistry, checkBodySize, checkOrigin, runWithIp, setRequestIp, clearRequestIp, getMetrics, registerSession,
  getClientIp,
  getClientUa,
} from '@czagents/shared';
import { buildPayqrServer } from './server.js';
import {
  loadX402Config, createX402Gate, HttpFacilitator, type X402Gate,
  facilitatorAuthHeadersFor, createX402MetricsListener, getX402Metrics,
} from '@czagents/shared/x402';

// Vypnuto => null a placený nástroj se neregistruje. Zapnuto a špatně
// nakonfigurováno => loadX402Config hodí a boot padne se jménem proměnné.
const x402Config = loadX402Config();
const x402Gate: X402Gate | null = x402Config
  ? createX402Gate(
      x402Config,
      new HttpFacilitator({
        url: x402Config.facilitatorUrl,
        authMode: x402Config.facilitatorAuth,
        createAuthHeaders: facilitatorAuthHeadersFor(x402Config.facilitatorAuth),
      }),
      { onEvent: createX402MetricsListener({ service: 'payqr', tool: 'qr_payment_batch' }) },
    )
  : null;
import { getQr, getPrefill } from './qr-store.js';

const PORT = Number(process.env.PORT ?? 3032);
const MCP_PATH = process.env.MCP_PATH ?? '/mcp';
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX ?? 60);
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000);
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES ?? 10_000_000);

async function main() {
  const transports = createSessionRegistry<StreamableHTTPServerTransport>();
  const limiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: RATE_LIMIT_MAX, getIp: getClientIp });

  const http = createServer(async (req, res) => {
    // Permissive Accept rewrite — clients (Anthropic probe) sending */* otherwise hit MCP SDK strict 406.
    if (req.url?.startsWith(MCP_PATH)) {
      const accept = req.headers.accept;
      if (!accept || accept === '*/*' || accept.includes('*/*')) {
        const fixed = 'application/json, text/event-stream';
        req.headers.accept = fixed;
        const rh = req.rawHeaders;
        for (let i = 0; i + 1 < rh.length; i += 2) {
          if (rh[i] && rh[i]!.toLowerCase() === 'accept') rh[i + 1] = fixed;
        }
      }
    }
    if (req.url === '/v1/health' || req.url === '/health' || req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', service: 'cz-agents/payqr', version: '0.1.12' }));
      return;
    }

    if (req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
      res.end(`${getMetrics()}${getX402Metrics()}`);
      return;
    }

    // Ephemeral hosted QR image: GET /i/<uuid>.png — serves a recently generated QR
    // from memory (15-min TTL). Lets clients render the QR via a short, un-corruptible URL.
    const imgId = req.url?.match(/^\/i\/([0-9a-f-]{36})\.png$/)?.[1];
    if (req.method === 'GET' && imgId) {
      const png = getQr(imgId);
      if (!png) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('QR not found or expired');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=900' });
      res.end(png);
      return;
    }

    // Ephemeral prefill payload for the web app: GET /p/<uuid> — returns the payment
    // fields (JSON) for a web_url. Opaque id, 15-min TTL, no payment data in any URL.
    const prefillId = req.url?.match(/^\/p\/([0-9a-f-]{36})$/)?.[1];
    if (req.method === 'GET' && prefillId) {
      const json = getPrefill(prefillId);
      res.writeHead(json ? 200 : 404, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      res.end(json ?? '{"error":"not found or expired"}');
      return;
    }

    if (!req.url?.startsWith(MCP_PATH)) {
      res.writeHead(404);
      res.end('Not found. MCP endpoint at ' + MCP_PATH);
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, mcp-session-id',
      });
      res.end();
      return;
    }

    if (!limiter(req, res)) return;
    if (!checkOrigin(req, res)) return;
    if (!checkBodySize(req, res, MAX_BODY_BYTES)) return;

    const sessionHeader = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sessionHeader) ? sessionHeader[0] : sessionHeader;
    if (req.method === 'GET' && !sessionId) {
      res.writeHead(405, { 'Content-Type': 'application/json', Allow: 'POST, OPTIONS' });
      res.end(JSON.stringify({ error: 'method_not_allowed', message: 'Use POST for MCP requests.' }));
      return;
    }

    let transport: StreamableHTTPServerTransport;
    if (sessionId && transports.has(sessionId)) {
      transport = transports.get(sessionId)!;
    } else {
      // New session — fresh McpServer instance (SDK limitation)
      const clientIpEarly = getClientIp(req);
      const clientUaEarly = getClientUa(req);
      const newSessionId = randomUUID();
      const server = buildPayqrServer(x402Gate ?? undefined);
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => newSessionId,
        maxRequestBodySize: MAX_BODY_BYTES,
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          registerSession(id, clientIpEarly, clientUaEarly);
          transports.set(id, transport);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) transports.delete(transport.sessionId);
      };
      await server.connect(transport);
    }

    const clientIp = getClientIp(req);
    setRequestIp(clientIp);
    try {
      await runWithIp(clientIp, () => transport.handleRequest(req, res));
    } finally {
      clearRequestIp();
    }
  });

  http.listen(PORT, () => {
    console.error(`[cz-agents/payqr] Streamable HTTP MCP on :${PORT}${MCP_PATH}`);
  });
}


main().catch((err) => {
  console.error('[cz-agents/payqr] fatal:', err);
  process.exit(1);
});
