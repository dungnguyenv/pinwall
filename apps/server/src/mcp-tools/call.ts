import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { type CallToolResult, ErrorCode, McpError } from '@modelcontextprotocol/sdk/types.js';
import { PINWALL_VERSION } from '../version.ts';

/** A whole call, every request and answer of it, may take this long. */
export const MCP_CALL_TIMEOUT_MS = 30_000;
/** Bytes the runtime may send back over a whole call. */
export const MCP_CALL_MAX_BYTES = 1024 * 1024;

export type CallOutcome =
  | { outcome: 'ok'; result: CallToolResult }
  /** The runtime wants the viewer to connect their account first (MCP -32042). */
  | { outcome: 'auth_required'; url: string | null }
  /** The runtime refused: the token, the policy, the protocol or anything else it said no to. */
  | { outcome: 'refused' }
  | { outcome: 'unreachable' }
  | { outcome: 'timeout' }
  | { outcome: 'too_large' };

export interface CallInput {
  /** The runtime's MCP endpoint. */
  url: string;
  /** The runtime's name of the tool. */
  tool: string;
  arguments: Record<string, unknown>;
  /** The viewer token, sent on every request of the call and nowhere else. */
  token: string;
  /** Aborts the call: the viewer's request went away. */
  signal: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
}

/** Why the guarded fetch stopped a call, which the SDK's own error would not say. */
type Stop = 'too_large' | 'unreachable' | null;

/**
 * Wraps `body` so that it errors once `budget.left` bytes have been read across every response
 * of the call.
 */
function counted(
  body: ReadableStream<Uint8Array>,
  budget: { left: number },
  onExceeded: () => void,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const chunk = await reader.read();
      if (chunk.done) {
        controller.close();
        return;
      }
      budget.left -= chunk.value.byteLength;
      if (budget.left < 0) {
        onExceeded();
        reader.cancel().catch(() => {});
        controller.error(new Error('The MCP runtime sent too much'));
        return;
      }
      controller.enqueue(chunk.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/**
 * Calls one tool of an MCP runtime as the viewer whose token it carries: one session
 * (`initialize`, `tools/call`, close) at protocol `2025-11-25`, no retry. Requests go only to the
 * origin of `url`, redirects are refused, and the answers' bytes are counted before the SDK
 * parses them. The client offers URL elicitation only, and answers any request of the runtime
 * with "method not found". Nothing the runtime says about an error is passed on: it may quote
 * the request.
 */
export async function callRuntimeTool(input: CallInput): Promise<CallOutcome> {
  const timeout = AbortSignal.timeout(input.timeoutMs ?? MCP_CALL_TIMEOUT_MS);
  const signal = AbortSignal.any([input.signal, timeout]);
  const origin = new URL(input.url).origin;
  const budget = { left: input.maxBytes ?? MCP_CALL_MAX_BYTES };
  let stop: Stop = null;

  const guardedFetch = async (url: string | URL, init?: RequestInit): Promise<Response> => {
    if (new URL(url).origin !== origin) throw new Error('A request to another origin');
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${input.token}`);
    headers.set('user-agent', `Pinwall/${PINWALL_VERSION}`);
    let res: Response;
    try {
      res = await fetch(url, { ...init, headers, redirect: 'manual', signal });
    } catch (error) {
      if (!signal.aborted) stop ??= 'unreachable';
      throw error;
    }
    if (res.body === null) return res;
    return new Response(
      counted(res.body, budget, () => {
        stop = 'too_large';
      }),
      { status: res.status, statusText: res.statusText, headers: res.headers },
    );
  };

  const client = new Client(
    { name: 'pinwall', version: PINWALL_VERSION },
    { capabilities: { elicitation: { url: {} } } },
  );
  const transport = new StreamableHTTPClientTransport(new URL(input.url), {
    fetch: guardedFetch,
    redirectPolicy: 'same-origin',
    requestInit: { redirect: 'manual' },
    // One session per call: a dropped stream is not resumed.
    reconnectionOptions: {
      initialReconnectionDelay: 1000,
      maxReconnectionDelay: 1000,
      reconnectionDelayGrowFactor: 1,
      maxRetries: 0,
    },
  });
  const options = { signal, timeout: input.timeoutMs ?? MCP_CALL_TIMEOUT_MS };

  try {
    await client.connect(transport, options);
    const result = (await client.callTool(
      { name: input.tool, arguments: input.arguments },
      undefined,
      options,
    )) as CallToolResult;
    return { outcome: 'ok', result };
  } catch (error) {
    if (stop === 'too_large') return { outcome: 'too_large' };
    if (timeout.aborted) return { outcome: 'timeout' };
    if (stop === 'unreachable') return { outcome: 'unreachable' };
    if (error instanceof McpError && error.code === ErrorCode.UrlElicitationRequired) {
      return { outcome: 'auth_required', url: elicitationUrl(error.data) };
    }
    return { outcome: 'refused' };
  } finally {
    // A runtime that keeps sessions is told this one is over (HTTP DELETE), best effort and
    // briefly: one that does not support it, or does not answer, changes nothing for the caller.
    if (transport.sessionId !== undefined) {
      await Promise.race([
        transport.terminateSession().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, SESSION_END_WAIT_MS).unref()),
      ]);
    }
    await client.close().catch(() => {});
  }
}

/** How long a call waits for the runtime to end its session. */
const SESSION_END_WAIT_MS = 2_000;

/** The URL of the first URL elicitation in a -32042 error's data, if it has one. */
function elicitationUrl(data: unknown): string | null {
  const list = (data as { elicitations?: unknown } | null)?.elicitations;
  if (!Array.isArray(list)) return null;
  for (const item of list) {
    const url = (item as { mode?: unknown; url?: unknown } | null)?.url;
    if ((item as { mode?: unknown }).mode === 'url' && typeof url === 'string') return url;
  }
  return null;
}
