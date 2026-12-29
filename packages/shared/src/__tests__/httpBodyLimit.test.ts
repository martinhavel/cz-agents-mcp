import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Boots every HTTP server from source on localhost. Requires `npm run build`
// first (sibling packages are imported from dist), same as CI.
// Networked tools are called with invalid arguments so nothing leaves the host.
const SERVERS: Array<[name: string, pkg: string, tool: string, args: object, env?: Record<string, string>]> = [
  ['adis', 'adis', 'check_dph_payer', { ico: '27074358' }],
  ['ares', 'ares', 'lookup_by_ico', {}],
  ['ares with quota', 'ares', 'lookup_by_ico', {}, { HOSTED_TOOL_QUOTAS: '1' }],
  ['cnb', 'cnb', 'get_rates', { date: 'invalid' }],
  ['dd', 'dd', 'get_risk_score', {}],
  ['eu-registry', 'eu-registry', 'get_company', {}],
  ['isir', 'isir', 'check_ico_insolvency', { ico: '27074358' }],
  // payqr defaults to 10 MB (images); lowered here to keep the test light.
  ['payqr', 'payqr', 'qr_text', { text: 'test' }, { MAX_BODY_BYTES: '100000' }],
  ['realestate', 'realestate', 'get_district_aggregate', {}],
  ['sanctions', 'sanctions', 'search_entity', { name: 'test' }],
];
const LIMIT = 100_000;
const root = fileURLToPath(new URL('../../../../', import.meta.url));

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const probe = createServer().listen(0, () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
  });
}

/** Streamed POST. `end: false` leaves the body open. */
function post(port: number, body: string, { session = '', end = true } = {}) {
  return new Promise<{ status: number; session: string; text: string }>((resolve, reject) => {
    const req = request({ port, method: 'POST', path: '/mcp', agent: false, timeout: 4000, headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(session ? { 'mcp-session-id': session } : {}),
    } }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c));
      res.on('end', () => {
        resolve({ status: res.statusCode!, session: String(res.headers['mcp-session-id'] ?? ''), text });
        req.destroy();
      });
    });
    req.on('timeout', () => req.destroy(new Error('no response')));
    req.on('error', reject);
    req.write(body.slice(0, 10));
    req.write(body.slice(10));
    if (end) req.end();
  });
}

const rpc = (id: number, method: string, params: object = {}) =>
  JSON.stringify({ jsonrpc: '2.0', id, method, params });
const init = rpc(1, 'initialize', {
  protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' },
});

describe.each(SERVERS)('%s HTTP body limit', (_name, pkg, tool, args, env) => {
  let child: ChildProcess;
  let port: number;
  let dir: string;
  let log = '';

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mcp-body-'));
    port = await freePort();
    child = spawn(process.execPath, ['--import', 'tsx', `packages/${pkg}/src/http.ts`], {
      cwd: root,
      env: {
        PATH: process.env.PATH, PORT: String(port), TOKEN_DB: join(dir, 'tokens.db'),
        SANCTIONS_DB: join(dir, 'sanctions.db'), REALESTATE_DB_PATH: join(dir, 'reality.db'),
        SANDBOX_HMAC_SECRET: 'test-only', ...env,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr!.on('data', (c) => (log += c));
    for (let i = 0; i < 100; i++) {
      if (await fetch(`http://127.0.0.1:${port}/health`).then((r) => r.ok, () => false)) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`server did not start: ${log}`);
  }, 20_000);

  afterAll(() => {
    child?.kill();
    rmSync(dir, { recursive: true, force: true });
  });

  it('enforces the actual body size and keeps serving', async () => {
    const oversized = rpc(1, 'tools/list', { pad: 'x'.repeat(LIMIT) });
    expect((await post(port, oversized)).status).toBe(413);
    // The limit applies while streaming: no need for the body to ever finish.
    expect((await post(port, oversized, { end: false })).status).toBe(413);

    const first = await post(port, init);
    expect(first.status).toBe(200);
    const list = await post(port, rpc(2, 'tools/list'), { session: first.session });
    expect(JSON.parse(list.text).result.tools.map((t: { name: string }) => t.name)).toContain(tool);
    const call = await post(port, rpc(3, 'tools/call', { name: tool, arguments: args }), { session: first.session });
    expect(call.status).toBe(200);
    expect(JSON.parse(call.text).result.content.length).toBeGreaterThan(0);

    const many = await post(port, rpc(4, 'tools/call', {
      name: tool, arguments: { ...args, extra: Array(10_001).fill(0) },
    }), { session: first.session });
    expect(many.text).toContain('maximum of 10000 elements');
  }, 20_000);
});
