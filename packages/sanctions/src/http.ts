#!/usr/bin/env node
/**
 * Streamable HTTP entry for sanctions MCP server.
 * Listens on PORT (default 3030) at /mcp. Health probe at /health.
 * Stripe webhook at /webhook/stripe (POST). Bearer-token quota enforcement on /mcp.
 *
 * Env:
 *   SANCTIONS_DB
 *   TOKEN_DB              — path to billing token SQLite (default ./tokens.db)
 *   STRIPE_WEBHOOK_SECRET — required to enable /webhook/stripe; if unset, endpoint returns 503
 *   PORT, MCP_PATH, RATE_LIMIT_MAX, RATE_LIMIT_WINDOW_MS, MAX_BODY_BYTES
 */
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createRateLimiter,
  createRestRateLimiter,
  checkBodySize,
  checkOrigin,
  runWithIp,
  setRequestIp,
  clearRequestIp,
  getMetrics,
  getRestIp,
  jsonErr,
  jsonOk,
  parseIco,
  TokenStore,
  createQuotaGuard,
  handleStripeWebhook,
  WebhookError,
  createSessionRegistry,
  registerSession,
  getClientIp,
  getClientUa,
} from '@czagents/shared';
import { SanctionsDb } from './db.js';
import { SanctionsSearch } from './search.js';
import { buildSanctionsServer } from './server.js';
import { buildSanctionsBilling } from './billing.js';
import { handleX402Rescreen } from './x402-rest.js';
import {
  loadX402Config, createX402Gate, HttpFacilitator, type X402Gate,
  facilitatorAuthHeadersFor, createX402MetricsListener, getX402Metrics,
} from '@czagents/shared/x402';

const PORT = Number(process.env.PORT ?? 3030);
const MCP_PATH = process.env.MCP_PATH ?? '/mcp';
const RATE_LIMIT_MAX = Number(process.env.RATE_LIMIT_MAX ?? 60);
const RATE_LIMIT_WINDOW_MS = Number(process.env.RATE_LIMIT_WINDOW_MS ?? 60_000);
const MAX_BODY_BYTES = Number(process.env.MAX_BODY_BYTES ?? 100_000);

async function main() {
  const dbPath = process.env.SANCTIONS_DB ?? './sanctions.db';
  const db = new SanctionsDb(dbPath);
  const search = new SanctionsSearch(db);

  const tokenDbPath = process.env.TOKEN_DB ?? './tokens.db';
  const tokenStore = new TokenStore(tokenDbPath);
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  // Build the price→tier map only when the webhook is enabled. Fail-fast: if a
  // required canonical price-id env var is missing, boot aborts with its name
  // rather than silently mapping no prices (= paid checkout, no token minted).
  const billing = webhookSecret ? buildSanctionsBilling() : undefined;
  const quota = createQuotaGuard({ store: tokenStore, service: 'sanctions', allowAnonymous: true });

  // x402: vypnuto => gate je null a placeny endpoint neexistuje. Zapnuto a
  // spatne nakonfigurovane => loadX402Config hodi a boot padne se jmenem
  // promenne. Nikdy nedegraduje na testnet ani na "bezi, ale neplati se".
  const x402Config = loadX402Config();
  const x402Gate: X402Gate | null = x402Config
    ? createX402Gate(
        x402Config,
        new HttpFacilitator({
          url: x402Config.facilitatorUrl,
          authMode: x402Config.facilitatorAuth,
          createAuthHeaders: facilitatorAuthHeadersFor(x402Config.facilitatorAuth),
        }),
        { onEvent: createX402MetricsListener({ service: 'sanctions', tool: 'rescreen_portfolio' }) },
      )
    : null;
  if (x402Config) {
    console.error(`[sanctions] x402 zapnuto: ${x402Config.network}, ${x402Config.priceUsd} USD`);
  }

  const transports = createSessionRegistry<StreamableHTTPServerTransport>();
  const restLimiter = createRestRateLimiter();
  const limiter = createRateLimiter({ windowMs: RATE_LIMIT_WINDOW_MS, max: RATE_LIMIT_MAX, getIp: getClientIp });

  const http = createServer(async (req, res) => {
    // Permissive Accept rewrite — clients (Anthropic probe) sending */* otherwise hit MCP SDK strict 406.
    if (req.url?.startsWith(MCP_PATH)) {
      const accept = req.headers.accept;
      if (!accept || accept === "*/*" || accept.includes("*/*")) {
        const fixed = "application/json, text/event-stream";
        req.headers.accept = fixed;
        const rh = req.rawHeaders;
        for (let i = 0; i + 1 < rh.length; i += 2) {
          if (rh[i] && rh[i]!.toLowerCase() === "accept") rh[i + 1] = fixed;
        }
      }
    }
    if (req.url === '/v1/health' || req.url === '/health' || req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'ok',
        service: 'sanctions',
        version: '0.1.0',
        transport: ['mcp', 'rest'],
      }));
      return;
    }

    if (req.url?.startsWith('/onboard/token') && req.method === 'GET') {
      const url = new URL(req.url, 'http://localhost');
      const sessionId = url.searchParams.get('session_id');
      if (!sessionId || !sessionId.startsWith('cs_')) {
        res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
        res.end(JSON.stringify({ error: 'invalid_session_id' }));
        return;
      }
      const t = tokenStore.retrieveBySession(sessionId);
      res.writeHead(t ? 200 : 404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify(t
        ? { token: t.token, tier: t.tier, monthly_quota: t.monthly_quota, credits: t.credits }
        : { error: 'not_found', message: 'Session unknown or token already retrieved.' }));
      return;
    }

    if (req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
      res.end(`${getMetrics()}${getX402Metrics()}`);
      return;
    }

    if (req.url === '/webhook/stripe' && req.method === 'POST') {
      if (!webhookSecret || !billing) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'webhook_disabled', message: 'STRIPE_WEBHOOK_SECRET not configured.' }));
        return;
      }
      try {
        const rawBody = await readRawBody(req, MAX_BODY_BYTES);
        const sig = req.headers['stripe-signature'];
        const result = handleStripeWebhook({
          rawBody,
          signatureHeader: Array.isArray(sig) ? sig[0] : sig,
          webhookSecret,
          store: tokenStore,
          config: billing,
        });
        res.writeHead(result.status, { 'Content-Type': 'application/json' });
        res.end(result.body);
      } catch (e) {
        // WebhookError carries a client-safe validation message; anything else is an
        // internal fault whose raw message must not leak — log it, return a generic 500.
        if (e instanceof WebhookError) {
          res.writeHead(e.status, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'webhook_failed', message: e.message }));
        } else {
          console.error('[sanctions] webhook handler error:', e);
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'webhook_failed', message: 'Internal error.' }));
        }
      }
      return;
    }

    // Placená cesta první, ale jen pro svou jedinou pathname: `handleX402Rescreen`
    // vrací false pro cokoli jiného, takže existující REST chování zůstává beze
    // změny. Když je x402 vypnuté, vrací 404 jako každá neznámá cesta.
    if (await handleX402Rescreen(req, res, { db, gate: x402Gate, limiter: restLimiter })) {
      return;
    }

    if (await handleSanctionsRest(req, res, search, restLimiter, quota)) {
      return;
    }

    if (!req.url?.startsWith(MCP_PATH)) {
      res.writeHead(404);
      res.end(`Not found. MCP endpoint at ${MCP_PATH}`);
      return;
    }

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, mcp-session-id, authorization',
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

    const auth = quota(req, res);
    if (!auth.ok) return;

    let transport: StreamableHTTPServerTransport;
    if (sessionId && transports.has(sessionId)) {
      transport = transports.get(sessionId)!;
    } else {
      const clientIpEarly = getClientIp(req);
      const clientUaEarly = getClientUa(req);
      const newSessionId = randomUUID();
      const server = buildSanctionsServer({ db, search, x402: x402Gate ?? undefined });
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => newSessionId,
        maxRequestBodySize: MAX_BODY_BYTES,
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          console.error(`[cz-agents/sanctions] new session: ${id} (tier=${auth.token.tier})`);
          registerSession(id, clientIpEarly, clientUaEarly);
          transports.set(id, transport);
        },
      });
      transport.onclose = () => {
        if (transport.sessionId) {
          transports.delete(transport.sessionId);
          console.error(`[cz-agents/sanctions] closed session: ${transport.sessionId}`);
        }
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
    console.error(
      `[cz-agents/sanctions] listening on :${PORT}${MCP_PATH} (db: ${dbPath}, tokens: ${tokenDbPath}, webhook: ${webhookSecret ? 'enabled' : 'disabled'})`,
    );
  });
}

export async function handleSanctionsRest(
  req: import('node:http').IncomingMessage,
  res: import('node:http').ServerResponse,
  search: SanctionsSearch,
  limiter: ReturnType<typeof createRestRateLimiter>,
  quota: ReturnType<typeof createQuotaGuard>,
): Promise<boolean> {
  if (!req.url) return false;
  const url = new URL(req.url, 'http://localhost');
  if (!url.pathname.startsWith('/v1/')) return false;

  if (req.method !== 'GET') {
    jsonErr(res, 405, 'method_not_allowed', 'Use GET for REST requests.');
    return true;
  }

  if (!limiter(req, res)) return true;

  const auth = quota(req, res);
  if (!auth.ok) return true;

  const clientIp = getRestIp(req);

  await runWithIp(clientIp, async () => {
    try {
      if (url.pathname === '/v1/sanctions/check') {
        const ico = parseIco(req, res);
        if (!ico) return;
        const name = url.searchParams.get('name') ?? undefined;
        const result = search.searchByIco(ico, name);
        jsonOk(res, result, 'sanctions');
        return;
      }

      jsonErr(res, 404, 'not_found', 'REST endpoint not found.');
    } catch (e) {
      // Don't leak the raw internal message to the client; log it server-side.
      console.error('[sanctions] REST handler error:', e);
      jsonErr(res, 500, 'upstream_error', 'Request failed.');
    }
  });

  return true;
}


function readRawBody(req: import('node:http').IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new WebhookError('Body too large', 413));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// Stejná pojistka jako v index.ts: `handleSanctionsRest` se teď importuje i
// z testů (x402-rest.test.ts), a bez ní by import tohohle modulu vždycky
// nastartoval skutečný server (port, reálné .db soubory na disku). Produkci
// (`CMD node dist/http.js` v Dockerfile) se to nedotýká — tam je vždy `isDirectRun`.
const isDirectRun =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isDirectRun) {
  main().catch((err) => {
    console.error('[cz-agents/sanctions] fatal:', err);
    process.exit(1);
  });
}
