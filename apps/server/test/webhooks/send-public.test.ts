import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { type PublicNet, sendPublicWebhook } from '../../src/webhooks/send-public.ts';

const KEY = '3f0c1f0e-7c1e-4b46-9a53-3a3f1f8f2a10';

let server: Server;
let seen: { method: string; url: string; headers: IncomingMessage['headers']; body: string }[];
let handler: (req: IncomingMessage, res: ServerResponse) => void;
let port: number;
let connections: number;

beforeEach(async () => {
  seen = [];
  connections = 0;
  handler = (_req, res) => res.end('ok');
  server = createServer((req, res) => {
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
  server.on('connection', () => {
    connections += 1;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const loopback = { address: '127.0.0.1', family: 4 };
/** `hook.test` is this machine, and every address may be reached. */
const open: PublicNet = { resolve: async () => [loopback], isAllowed: () => true };
const post = (path = '/hook') => ({
  method: 'POST' as const,
  url: `http://hook.test:${port}${path}`,
  headers: {},
});

describe('sendPublicWebhook, where it may connect', () => {
  const blocked = { outcome: 'unreachable', blocked: true };

  test('a name that resolves to this machine is never connected to', async () => {
    const req = { ...post(), url: `http://localhost:${port}/hook` };
    expect(await sendPublicWebhook(req, KEY)).toEqual(blocked);
    expect(connections).toBe(0);
  });

  test.each([
    'http://127.0.0.1',
    'http://2130706433',
    'http://0x7f.1',
    'http://[::1]',
    'http://[::ffff:127.0.0.1]',
  ])('the address %s is never connected to', async (origin) => {
    const req = { ...post(), url: `${origin}:${port}/hook` };
    expect(await sendPublicWebhook(req, KEY)).toEqual(blocked);
    expect(connections).toBe(0);
  });

  test('one address that is not public refuses the host', async () => {
    const net = {
      resolve: async () => [{ address: '8.8.8.8', family: 4 }, loopback],
      isAllowed: (address: string) => address === '8.8.8.8',
    };
    expect(await sendPublicWebhook(post(), KEY, { net })).toEqual(blocked);
    expect(connections).toBe(0);
  });

  test('the name is resolved once, so a changed answer cannot follow the check', async () => {
    let calls = 0;
    const net: PublicNet = {
      ...open,
      resolve: async () => {
        calls += 1;
        return [loopback];
      },
    };
    expect(await sendPublicWebhook(post(), KEY, { net })).toEqual({ outcome: 'sent', status: 200 });
    expect(calls).toBe(1);
  });

  test('a name that does not resolve is unreachable, not blocked', async () => {
    const failing = { ...open, resolve: async () => Promise.reject(new Error('ENOTFOUND')) };
    expect(await sendPublicWebhook(post(), KEY, { net: failing })).toEqual({
      outcome: 'unreachable',
    });
    const empty = { ...open, resolve: async () => [] };
    expect(await sendPublicWebhook(post(), KEY, { net: empty })).toEqual({
      outcome: 'unreachable',
    });
  });
});

describe('sendPublicWebhook, what it sends', () => {
  test('method, headers, idempotency key and body, with the name as host', async () => {
    const result = await sendPublicWebhook(
      {
        ...post('/hook?x=1'),
        headers: { Authorization: 'Bearer abc', 'User-Agent': 'curl', 'Idempotency-Key': 'fixed' },
        body: '{"a":"é"}',
      },
      KEY,
      { net: open },
    );
    expect(result).toEqual({ outcome: 'sent', status: 200 });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/hook?x=1', body: '{"a":"é"}' });
    expect(seen[0]?.headers).toMatchObject({
      host: `hook.test:${port}`,
      authorization: 'Bearer abc',
      'idempotency-key': KEY,
      'content-length': '10',
    });
    expect(seen[0]?.headers['user-agent']).toMatch(/^Pinwall\//);
  });

  test('a GET has no body', async () => {
    await sendPublicWebhook({ ...post(), method: 'GET' }, KEY, { net: open });
    expect(seen[0]).toMatchObject({ method: 'GET', body: '' });
  });

  test('a header value that cannot be sent is unreachable, not a throw', async () => {
    const req = { ...post(), headers: { authorization: 'Bearer abc…' } };
    expect(await sendPublicWebhook(req, KEY, { net: open })).toEqual({ outcome: 'unreachable' });
    expect(seen).toEqual([]);
  });

  test('a redirect is refused and not followed', async () => {
    handler = (_req, res) => {
      res.writeHead(302, { location: `http://hook.test:${port}/elsewhere` });
      res.end();
    };
    expect(await sendPublicWebhook(post(), KEY, { net: open })).toEqual({
      outcome: 'refused',
      status: 302,
    });
    expect(seen.map((s) => s.url)).toEqual(['/hook']);
  });

  test('no answer, or a name that never resolves, is a timeout', async () => {
    handler = () => {};
    expect(await sendPublicWebhook(post(), KEY, { net: open, timeoutMs: 200 })).toEqual({
      outcome: 'timeout',
    });
    const hanging = { ...open, resolve: () => new Promise<never>(() => {}) };
    expect(await sendPublicWebhook(post(), KEY, { net: hanging, timeoutMs: 200 })).toEqual({
      outcome: 'timeout',
    });
  });

  test('an answer of 101 ends at once as unreachable, and does not hang', async () => {
    server.on('upgrade', (_req, socket) => socket.end());
    handler = (_req, res) => {
      res.socket?.end(
        'HTTP/1.1 101 Switching Protocols\r\nConnection: upgrade\r\nUpgrade: x\r\n\r\n',
      );
    };
    expect(await sendPublicWebhook(post(), KEY, { net: open, timeoutMs: 2_000 })).toEqual({
      outcome: 'unreachable',
    });
  });

  test('a connection closed without an answer is unreachable', async () => {
    handler = (_req, res) => res.socket?.destroy();
    expect(await sendPublicWebhook(post(), KEY, { net: open })).toEqual({
      outcome: 'unreachable',
    });
  });

  test('interim answers without end stop at the timeout', async () => {
    let timer: NodeJS.Timeout | undefined;
    handler = (_req, res) => {
      timer = setInterval(() => res.writeContinue(), 10);
      res.on('close', () => clearInterval(timer));
    };
    expect(await sendPublicWebhook(post(), KEY, { net: open, timeoutMs: 200 })).toEqual({
      outcome: 'timeout',
    });
    clearInterval(timer);
  });

  test('an answer without end is cut after 64 KiB, long before the timeout', async () => {
    let timer: NodeJS.Timeout | undefined;
    handler = (_req, res) => {
      res.writeHead(200);
      timer = setInterval(() => res.write(Buffer.alloc(16 * 1024, 'x')), 5);
      res.on('close', () => clearInterval(timer));
    };
    const started = Date.now();
    const result = await sendPublicWebhook(post(), KEY, { net: open, timeoutMs: 5_000 });
    clearInterval(timer);
    expect(result).toEqual({ outcome: 'sent', status: 200 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test('a connection that dies after the status still counts by its status', async () => {
    handler = (_req, res) => {
      res.writeHead(500, { 'content-length': '100' });
      res.write('x');
      setTimeout(() => res.destroy(), 20);
    };
    expect(await sendPublicWebhook(post(), KEY, { net: open })).toEqual({
      outcome: 'refused',
      status: 500,
    });
  });
});
