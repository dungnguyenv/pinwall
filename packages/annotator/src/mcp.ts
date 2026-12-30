/**
 * The page's MCP tool functions (design 2026-12-29, §9): `window.cowork.callMcpTool`, as Claude
 * Desktop gives pages, and `window.pinwall.mcp.callTool`, for pages written for Pinwall. Each
 * resolves to the tool's `CallToolResult` and rejects with an `Error` whose `code` says why there
 * is none: `not_approved`, `auth_required`, `tool_unavailable`, `rate_limited` or `failed`.
 *
 * Calls and answers travel on a `MessageChannel` this document makes and hands to the viewer
 * once, so an answer can reach only the document that asked. The viewer does every check: this
 * side only carries the call.
 */
import {
  MCP_READY_TIMEOUT_MS,
  MCP_TOOL_MAX_CHARS,
  type McpErrorCode,
  McpPortReply,
  PROTOCOL_VERSION,
} from '@pinwall/shared/protocol';
import { guard } from './guard.ts';
import { ErrorClass, MessageChannelClass, PromiseClass } from './pristine.ts';

type Win = Window & typeof globalThis;
type CallToolResult = Record<string, unknown>;
type CallTool = (name: unknown, args?: unknown) => Promise<CallToolResult>;

/** Calls waiting for an answer at once; more are refused at once. */
const MAX_PENDING = 64;

/** An `Error` with `code`, as the page's promise rejects with. */
function failure(code: McpErrorCode, message: string): Error {
  const error = new ErrorClass(message);
  Object.defineProperty(error, 'code', { value: code, enumerable: true });
  return error;
}

/** Defines `name` on `target` once: never replacing what the page has. */
function defineOnce(target: object, name: string, value: unknown): void {
  if (Object.hasOwn(target, name)) return;
  Object.defineProperty(target, name, {
    value,
    configurable: true,
    enumerable: false,
    writable: false,
  });
}

/**
 * Gives `win` its MCP functions and posts its port to `top`. Does nothing without
 * `MessageChannel`. Returns what closes the channel.
 */
export function installMcp(win: Window, top: Window, key: string): () => void {
  const w = win as Win;
  if (MessageChannelClass === undefined) return () => {};
  const channel = new MessageChannelClass();
  const port = channel.port1;
  // The port is this script's alone, and its methods are taken now, before any page script runs.
  const send = port.postMessage.bind(port);
  const close = port.close.bind(port);
  const pending = new Map<string, { resolve(r: CallToolResult): void; reject(e: Error): void }>();
  let next = 0;
  /** `waiting` until the viewer says `mcp-ready`, `gone` when it never does. */
  let state: 'waiting' | 'ready' | 'gone' = 'waiting';
  const unavailable = () => failure('failed', 'MCP tools are not available on this page');
  const readyTimer = w.setTimeout(
    guard(() => {
      if (state !== 'waiting') return;
      // The viewer refused the port, or is not there: fail what waits, and every later call.
      state = 'gone';
      for (const waiting of pending.values()) waiting.reject(unavailable());
      pending.clear();
      close();
    }),
    MCP_READY_TIMEOUT_MS,
  );

  port.onmessage = guard((event: MessageEvent) => {
    const parsed = McpPortReply.safeParse(event.data);
    if (!parsed.success) return;
    const reply = parsed.data;
    if (reply.type === 'mcp-ready') {
      if (state === 'waiting') state = 'ready';
      return;
    }
    const waiting = pending.get(reply.id);
    if (waiting === undefined) return;
    pending.delete(reply.id);
    if (reply.type === 'mcp-result') waiting.resolve(reply.result);
    else waiting.reject(failure(reply.code, reply.message));
  });
  top.postMessage({ pinwall: PROTOCOL_VERSION, type: 'mcp-port', key }, '*', [channel.port2]);

  const callTool: CallTool = (name, args) =>
    new PromiseClass<CallToolResult>((resolve, reject) => {
      if (typeof name !== 'string' || name === '' || name.length > MCP_TOOL_MAX_CHARS) {
        reject(
          failure('tool_unavailable', 'The tool name must be a string like mcp__Server__tool'),
        );
        return;
      }
      if (
        args !== undefined &&
        (args === null || typeof args !== 'object' || Array.isArray(args))
      ) {
        reject(failure('failed', 'The arguments must be an object'));
        return;
      }
      if (state === 'gone') {
        reject(unavailable());
        return;
      }
      if (pending.size >= MAX_PENDING) {
        reject(failure('rate_limited', 'Too many tool calls are waiting'));
        return;
      }
      next += 1;
      const id = `c${next}`;
      pending.set(id, { resolve, reject });
      try {
        send({
          pinwall: PROTOCOL_VERSION,
          type: 'mcp-call',
          id,
          tool: name,
          ...(args === undefined ? {} : { arguments: args }),
        });
      } catch {
        // The arguments could not be copied (a function, a DOM node).
        pending.delete(id);
        reject(failure('failed', 'The arguments could not be sent'));
      }
    });

  const cowork = Object.freeze({ callMcpTool: callTool });
  defineOnce(w, 'cowork', cowork);
  defineOnce(w, 'pinwall', Object.freeze({ mcp: Object.freeze({ callTool }) }));
  return () => {
    w.clearTimeout(readyTimer);
    for (const waiting of pending.values())
      waiting.reject(failure('failed', 'The page was closed'));
    pending.clear();
    close();
  };
}
