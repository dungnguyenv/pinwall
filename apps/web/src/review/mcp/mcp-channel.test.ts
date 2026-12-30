import { afterEach, describe, expect, test, vi } from 'vitest';
import { ApiError } from '../../api/client.ts';
import { MAX_ARGUMENTS_BYTES, MAX_QUEUED, MAX_WAITING, McpChannel } from './mcp-channel.ts';

const OFFER = {
  artifact_name: 'Sprint board',
  publisher_name: 'Bình',
  servers: [{ name: 'Linear', title: 'Linear', tools: ['list_issues'] }],
  offer: 'abc',
};

function notApproved() {
  return new ApiError(403, 'forbidden', 'Not approved', { reason: 'not_approved', ...OFFER });
}

const open: McpChannel[] = [];
afterEach(() => {
  for (const c of open.splice(0)) c.close();
});

/** A channel with one page port; `ask` sends a call from the page and resolves with the answer. */
function setUp(backend: Partial<ConstructorParameters<typeof McpChannel>[2]> = {}) {
  const call = vi.fn(backend.call ?? (async () => ({ content: [] })));
  const allow = vi.fn(backend.allow ?? (async () => {}));
  const channel = new McpChannel('v1', 'k3y', { call, allow });
  open.push(channel);
  const { port1: page, port2 } = new MessageChannel();
  channel.addPort(port2, 'k3y');
  const answers = new Map<string, (reply: unknown) => void>();
  page.onmessage = (event) => answers.get((event.data as { id: string }).id)?.(event.data);
  let n = 0;
  const ask = (tool: string, args?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      n += 1;
      const id = `c${n}`;
      answers.set(id, resolve as (reply: unknown) => void);
      page.postMessage({ pinwall: 1, type: 'mcp-call', id, tool, arguments: args });
    });
  return { channel, call, allow, ask, page };
}

describe('McpChannel', () => {
  test('a call goes to Pinwall for this version and its result goes back on its port', async () => {
    const { ask, call } = setUp({ call: async () => ({ content: [], isError: false }) });
    await expect(ask('mcp__Linear__list_issues', { a: 1 })).resolves.toEqual({
      pinwall: 1,
      type: 'mcp-result',
      id: 'c1',
      result: { content: [], isError: false },
    });
    expect(call.mock.calls[0]?.[0]).toEqual({
      version_id: 'v1',
      tool: 'mcp__Linear__list_issues',
      arguments: { a: 1 },
    });
  });

  test('a call not approved waits for the bar, then goes again once allowed', async () => {
    let approved = false;
    const { channel, ask, allow } = setUp({
      call: async () => {
        if (!approved) throw notApproved();
        return { content: [{ type: 'text', text: 'ok' }] };
      },
      allow: async () => {
        approved = true;
      },
    });
    const answer = ask('mcp__Linear__list_issues');
    await vi.waitFor(() => expect(channel.getSnapshot().approval).toEqual(OFFER));
    expect(channel.getSnapshot().dialogOpen).toBe(false);
    channel.review();
    expect(channel.getSnapshot().dialogOpen).toBe(true);
    await channel.allow();
    expect(allow).toHaveBeenCalledWith({ version_id: 'v1', offer: 'abc' });
    expect(channel.getSnapshot()).toMatchObject({ approval: null, dialogOpen: false });
    await expect(answer).resolves.toMatchObject({ type: 'mcp-result' });
  });

  test('Not now fails the waiting calls as not approved', async () => {
    const { channel, ask } = setUp({ call: async () => Promise.reject(notApproved()) });
    const answer = ask('mcp__Linear__list_issues');
    await vi.waitFor(() => expect(channel.getSnapshot().approval).not.toBeNull());
    channel.decline();
    await expect(answer).resolves.toMatchObject({ type: 'mcp-error', code: 'not_approved' });
    expect(channel.getSnapshot().approval).toBeNull();
  });

  test(`at most ${MAX_WAITING} calls wait; the rest fail at once`, async () => {
    const { channel, ask } = setUp({ call: async () => Promise.reject(notApproved()) });
    const answers = Array.from({ length: MAX_WAITING + 1 }, () => ask('mcp__Linear__list_issues'));
    await expect(Promise.race(answers)).resolves.toMatchObject({ code: 'not_approved' });
    channel.decline();
    await Promise.all(answers);
  });

  test('a changed offer replaces what the dialog shows, and Allow throws', async () => {
    const next = { ...OFFER, offer: 'def' };
    const { channel, ask } = setUp({
      call: async () => Promise.reject(notApproved()),
      allow: async () => {
        throw new ApiError(409, 'conflict', 'Changed', { reason: 'offer_changed', ...next });
      },
    });
    void ask('mcp__Linear__list_issues');
    await vi.waitFor(() => expect(channel.getSnapshot().approval).not.toBeNull());
    await expect(channel.allow()).rejects.toThrow('Changed');
    expect(channel.getSnapshot().approval?.offer).toBe('def');
  });

  test('auth_required fails the call and shows the connect bar', async () => {
    const { channel, ask } = setUp({
      call: async () => {
        throw new ApiError(403, 'forbidden', 'Connect', {
          reason: 'auth_required',
          server: 'Linear',
          title: 'Linear',
          connect_url: 'https://runtime.example/connect',
        });
      },
    });
    await expect(ask('mcp__Linear__list_issues')).resolves.toMatchObject({
      code: 'auth_required',
    });
    expect(channel.getSnapshot().connect).toEqual({
      server: 'Linear',
      title: 'Linear',
      connect_url: 'https://runtime.example/connect',
      opened: false,
    });
    channel.connectOpened();
    expect(channel.getSnapshot().connect?.opened).toBe(true);
  });

  test('other failures map to the page codes', async () => {
    const errors = [
      new ApiError(409, 'conflict', 'x', { reason: 'tool_unavailable' }),
      new ApiError(429, 'rate_limited', 'x'),
      new ApiError(502, 'bad_gateway', 'x', { outcome: 'unreachable' }),
      new Error('boom'),
    ];
    const { ask } = setUp({
      call: async () => {
        throw errors.shift();
      },
    });
    const codes = [];
    for (let i = 0; i < 4; i += 1) codes.push((await ask('mcp__a__b')).code);
    expect(codes).toEqual(['tool_unavailable', 'rate_limited', 'failed', 'failed']);
  });

  test("a port it takes is told so; a renewed grant's key is taken too", async () => {
    const { channel } = setUp();
    const { port1: page, port2 } = new MessageChannel();
    const told = new Promise((resolve) => {
      page.onmessage = (event) => resolve(event.data);
    });
    channel.allowKey('renewed');
    channel.addPort(port2, 'renewed');
    await expect(told).resolves.toEqual({ pinwall: 1, type: 'mcp-ready' });
  });

  test('a port with another key is not taken, and its calls go nowhere', async () => {
    const { channel, call } = setUp();
    const { port1: page, port2 } = new MessageChannel();
    expect(channel.addPort(port2, 'not-the-key')).toBe(false);
    const answers: unknown[] = [];
    page.onmessage = (event) => answers.push(event.data);
    page.postMessage({ pinwall: 1, type: 'mcp-call', id: 'c1', tool: 'mcp__a__b' });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(call).not.toHaveBeenCalled();
    expect(answers).toEqual([]);
  });

  test('after Not now, later calls fail at once without asking again', async () => {
    const { channel, ask } = setUp({ call: async () => Promise.reject(notApproved()) });
    const first = ask('mcp__Linear__list_issues');
    await vi.waitFor(() => expect(channel.getSnapshot().approval).not.toBeNull());
    channel.decline();
    await first;
    await expect(ask('mcp__Linear__list_issues')).resolves.toMatchObject({
      code: 'not_approved',
    });
    expect(channel.getSnapshot().approval).toBeNull();
  });

  test('a page writing to its port past the shim is held to the queue and size limits', async () => {
    // Calls that never answer, so the queue fills behind the ones in flight.
    const { channel, ask, call } = setUp({ call: () => new Promise(() => {}) });
    const big = { x: 'y'.repeat(MAX_ARGUMENTS_BYTES) };
    await expect(ask('mcp__a__b', big)).resolves.toMatchObject({ code: 'failed' });
    // Under the limit in UTF-16 code units, over it in UTF-8 bytes.
    const wide = { x: 'é'.repeat(MAX_ARGUMENTS_BYTES / 2 + 10) };
    await expect(ask('mcp__a__b', wide)).resolves.toMatchObject({ code: 'failed' });
    // Values a port copies but JSON cannot hold: a 16 MB buffer writes as `{}`.
    // A sparse array: `every` skips its holes, JSON writes 500 KB of nulls.
    const sparse = new Array(100_000);
    // One hole among values: `[1, <empty>, 3]`.
    const holed = [1, 2, 3];
    delete holed[1];
    let deep: Record<string, unknown> = {};
    for (let i = 0; i < 200; i += 1) deep = { d: deep };
    for (const odd of [
      new ArrayBuffer(16 * 1024 * 1024),
      new Map([[1, 2]]),
      new Date(0),
      sparse,
      holed,
      deep,
    ]) {
      await expect(ask('mcp__a__b', { odd })).resolves.toMatchObject({ code: 'failed' });
    }
    expect(call).not.toHaveBeenCalled();
    const flood = Array.from({ length: 4 + MAX_QUEUED + 1 }, () => ask('mcp__a__b'));
    await expect(Promise.race(flood)).resolves.toMatchObject({ code: 'rate_limited' });
    expect(call).toHaveBeenCalledTimes(4);
    channel.close();
  });

  test('a message that is not a call is ignored', async () => {
    const { page, call, ask } = setUp();
    page.postMessage({ pinwall: 1, type: 'mcp-call', id: 'x' });
    page.postMessage('hello');
    await ask('mcp__a__b');
    expect(call).toHaveBeenCalledTimes(1);
  });
});
