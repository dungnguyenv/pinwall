import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { sendWebhook } from '../../src/webhooks/send.ts';

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: string;
}

let server: Server;
let seen: Seen[];
let handler: (req: IncomingMessage, res: ServerResponse) => void;
let base: string;
const open = new Set<ServerResponse>();

beforeEach(async () => {
  seen = [];
  handler = (_req, res) => res.end('ok');
  server = createServer((req, res) => {
    open.add(res);
    res.on('close', () => open.delete(res));
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks).toString(),
      });
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const res of open) res.destroy();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const KEY = '3f0c1f0e-7c1e-4b46-9a53-3a3f1f8f2a10';

describe('sendWebhook', () => {
  test('a header value fetch cannot send is unreachable, not a throw', async () => {
    const result = await sendWebhook(
      { method: 'POST', url: `${base}/hook`, headers: { authorization: 'Bearer abc\u2026' } },
      KEY,
    );
    expect(result).toEqual({ outcome: 'unreachable' });
    expect(seen).toEqual([]);
  });

  test('sends method, headers, idempotency key and body', async () => {
    const result = await sendWebhook(
      {
        method: 'POST',
        url: `${base}/hook?x=1`,
        headers: { authorization: 'Bearer abc', 'content-type': 'application/json' },
        body: '{"a":"b"}',
      },
      KEY,
    );
    expect(result).toEqual({ outcome: 'sent', status: 200 });
    expect(seen).toHaveLength(1);
    const [request] = seen;
    expect(request?.method).toBe('POST');
    expect(request?.url).toBe('/hook?x=1');
    expect(request?.headers.authorization).toBe('Bearer abc');
    expect(request?.headers['idempotency-key']).toBe(KEY);
    expect(request?.headers['user-agent']).toMatch(/^Pinwall\//);
    expect(request?.headers['content-type']).toBe('application/json');
    expect(request?.body).toBe('{"a":"b"}');
  });

  test('a configured user-agent or idempotency-key header cannot replace the real ones', async () => {
    await sendWebhook(
      {
        method: 'POST',
        url: `${base}/`,
        headers: { 'User-Agent': 'curl', 'Idempotency-Key': 'fixed' },
      },
      KEY,
    );
    expect(seen[0]?.headers['user-agent']).toMatch(/^Pinwall\//);
    expect(seen[0]?.headers['idempotency-key']).toBe(KEY);
  });

  test('a 3xx is refused and not followed', async () => {
    handler = (_req, res) => {
      res.writeHead(302, { location: `${base}/elsewhere` });
      res.end();
    };
    const result = await sendWebhook({ method: 'POST', url: `${base}/hook`, headers: {} }, KEY);
    expect(result).toEqual({ outcome: 'refused', status: 302 });
    expect(seen.map((s) => s.url)).toEqual(['/hook']);
  });

  test('a 500 is refused with its status', async () => {
    handler = (_req, res) => {
      res.writeHead(500);
      res.end('boom');
    };
    expect(await sendWebhook({ method: 'POST', url: `${base}/hook`, headers: {} }, KEY)).toEqual({
      outcome: 'refused',
      status: 500,
    });
  });

  test('a receiver that never answers times out', async () => {
    handler = () => {};
    const started = Date.now();
    const result = await sendWebhook({ method: 'POST', url: `${base}/`, headers: {} }, KEY, {
      timeoutMs: 200,
    });
    expect(result).toEqual({ outcome: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('a receiver that streams forever is cut after 64 KiB, long before the timeout', async () => {
    let timer: NodeJS.Timeout | undefined;
    handler = (_req, res) => {
      res.writeHead(200);
      timer = setInterval(() => res.write(Buffer.alloc(16 * 1024, 'x')), 5);
      res.on('close', () => clearInterval(timer));
    };
    const started = Date.now();
    const result = await sendWebhook({ method: 'POST', url: `${base}/`, headers: {} }, KEY, {
      timeoutMs: 5_000,
    });
    clearInterval(timer);
    // Reading stops and the body is cancelled after 64 KiB: the receiver's status counts, and
    // the timeout is nowhere near.
    expect(result).toEqual({ outcome: 'sent', status: 200 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test('a body that trickles in slowly is cut at the timeout', async () => {
    let timer: NodeJS.Timeout | undefined;
    handler = (_req, res) => {
      res.writeHead(200);
      timer = setInterval(() => res.write('x'), 20);
      res.on('close', () => clearInterval(timer));
    };
    const started = Date.now();
    const result = await sendWebhook({ method: 'POST', url: `${base}/`, headers: {} }, KEY, {
      timeoutMs: 300,
    });
    clearInterval(timer);
    expect(result).toEqual({ outcome: 'timeout' });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test('a closed port is unreachable', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));
    expect(
      await sendWebhook({ method: 'POST', url: `http://127.0.0.1:${port}/`, headers: {} }, KEY),
    ).toEqual({ outcome: 'unreachable' });
  });
});
