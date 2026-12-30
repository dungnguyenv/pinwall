import { MCP_READY_TIMEOUT_MS } from '@pinwall/shared/protocol';
import { expect, test, vi } from 'vitest';
import { bootOptions, start, useRuntime } from './helpers/runtime.ts';

useRuntime();

type McpWindow = Window & {
  cowork?: { callMcpTool(name: unknown, args?: unknown): Promise<unknown> };
  pinwall?: { mcp: { callTool(name: unknown, args?: unknown): Promise<unknown> } };
};
const w = window as McpWindow;

/** Boots with MCP on and returns the viewer's end of the port it was handed. */
function bootWithMcp(o: { parent?: Window | null } = {}): MessagePort | null {
  let port: MessagePort | null = null;
  vi.mocked(window.postMessage).mockImplementation(((
    message: unknown,
    _origin: string,
    transfer?: Transferable[],
  ) => {
    if ((message as { type?: string }).type === 'mcp-port') port = transfer?.[0] as MessagePort;
  }) as typeof window.postMessage);
  start({ ...bootOptions, mcpKey: 'k3y', ...o });
  return port;
}

/** The viewer: answers each call on `port` with `answer(call)`. */
function serve(port: MessagePort, answer: (call: Record<string, unknown>) => unknown): unknown[] {
  const calls: unknown[] = [];
  port.addEventListener('message', (event: MessageEvent) => {
    calls.push(event.data);
    const reply = answer(event.data as Record<string, unknown>);
    if (reply !== undefined) port.postMessage(reply);
  });
  port.start();
  port.postMessage({ pinwall: 1, type: 'mcp-ready' });
  return calls;
}

function cleanUp(): void {
  Reflect.deleteProperty(window, 'cowork');
  Reflect.deleteProperty(window, 'pinwall');
}

test('without data-pinwall-mcp the page gets nothing', () => {
  cleanUp();
  start();
  expect(w.cowork).toBeUndefined();
  expect(w.pinwall).toBeUndefined();
});

test('the page calls through its port and gets the result or a coded error', async () => {
  cleanUp();
  const port = bootWithMcp();
  expect(port).not.toBeNull();
  expect(vi.mocked(window.postMessage).mock.calls[0]?.[0]).toEqual({
    pinwall: 1,
    type: 'mcp-port',
    key: 'k3y',
  });
  const calls = serve(port as MessagePort, (call) =>
    call.tool === 'mcp__Linear__list_issues'
      ? { pinwall: 1, type: 'mcp-result', id: call.id, result: { content: [], isError: false } }
      : {
          pinwall: 1,
          type: 'mcp-error',
          id: call.id,
          code: 'not_approved',
          message: 'Not allowed',
        },
  );

  await expect(
    w.cowork?.callMcpTool('mcp__Linear__list_issues', { assignee: 'me' }),
  ).resolves.toEqual({ content: [], isError: false });
  await expect(w.pinwall?.mcp.callTool('mcp__Linear__get_issue')).rejects.toMatchObject({
    code: 'not_approved',
    message: 'Not allowed',
  });
  expect(calls).toEqual([
    {
      pinwall: 1,
      type: 'mcp-call',
      id: 'c1',
      tool: 'mcp__Linear__list_issues',
      arguments: { assignee: 'me' },
    },
    { pinwall: 1, type: 'mcp-call', id: 'c2', tool: 'mcp__Linear__get_issue' },
  ]);
  (port as MessagePort).close();
  cleanUp();
});

test('bad input is refused in the page, before anything is sent', async () => {
  cleanUp();
  const port = bootWithMcp() as MessagePort;
  const calls = serve(port, () => undefined);
  await expect(w.cowork?.callMcpTool(42)).rejects.toMatchObject({ code: 'tool_unavailable' });
  await expect(w.cowork?.callMcpTool('mcp__a__b', [1])).rejects.toMatchObject({ code: 'failed' });
  await expect(w.cowork?.callMcpTool('mcp__a__b', { f: () => 1 })).rejects.toMatchObject({
    code: 'failed',
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(calls).toEqual([]);
  port.close();
  cleanUp();
});

test('an existing window.cowork is left alone', () => {
  cleanUp();
  const own = { callMcpTool: () => Promise.resolve('page') };
  Object.assign(window, { cowork: own });
  bootWithMcp()?.close();
  expect(w.cowork).toBe(own);
  expect(typeof w.pinwall?.mcp.callTool).toBe('function');
  cleanUp();
});

test('when the viewer never takes the port, calls fail instead of waiting', async () => {
  cleanUp();
  vi.useFakeTimers();
  try {
    const port = bootWithMcp() as MessagePort;
    const first = w.cowork?.callMcpTool('mcp__a__b');
    const caught = first?.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(MCP_READY_TIMEOUT_MS);
    expect(await caught).toMatchObject({ code: 'failed' });
    await expect(w.cowork?.callMcpTool('mcp__a__b')).rejects.toMatchObject({ code: 'failed' });
    port.close();
  } finally {
    vi.useRealTimers();
    cleanUp();
  }
});

test('nested frames get nothing', () => {
  cleanUp();
  const port = bootWithMcp({ parent: {} as Window });
  expect(port).toBeNull();
  expect(w.cowork).toBeUndefined();
  cleanUp();
});
