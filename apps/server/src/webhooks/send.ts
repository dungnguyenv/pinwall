import { PINWALL_VERSION } from '../version.ts';
import type { renderRequest } from './template.ts';

/** The whole exchange, response body included, may take this long. */
export const WEBHOOK_TIMEOUT_MS = 10_000;

/** How much of the receiver's answer is read before the rest is dropped. */
export const MAX_READ_BYTES = 64 * 1024;

export type SendResult =
  | { outcome: 'sent' | 'refused'; status: number }
  | { outcome: 'timeout' }
  /** `blocked`: the host has an address that `sendPublicWebhook` may not reach. */
  | { outcome: 'unreachable'; blocked?: true };

/**
 * The configured headers with the two Pinwall sets itself, which they cannot replace. Throws on a
 * value that cannot be sent.
 */
export function ownHeaders(configured: Record<string, string>, idempotencyKey: string): Headers {
  const headers = new Headers(configured);
  headers.set('idempotency-key', idempotencyKey);
  headers.set('user-agent', `Pinwall/${PINWALL_VERSION}`);
  return headers;
}

/** Reads and drops `body`, at most `MAX_READ_BYTES` of it, then cancels the rest. */
async function drain(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (body === null) return;
  const reader = body.getReader();
  let read = 0;
  try {
    while (read < MAX_READ_BYTES) {
      const chunk = await reader.read();
      if (chunk.done) return;
      read += chunk.value.byteLength;
    }
  } finally {
    // The receiver may keep sending: stop it, without waiting on it.
    reader.cancel().catch(() => {});
  }
}

/**
 * Sends one webhook request, once, with `Idempotency-Key` and a `Pinwall/<version>` user agent
 * that the configured headers cannot replace. Redirects are not followed, so a 3xx is `refused`.
 * `timeoutMs` bounds the exchange up to the last byte read of the answer. Nothing of the request
 * or the answer is returned beyond the status: both may hold secrets.
 */
export async function sendWebhook(
  req: ReturnType<typeof renderRequest>,
  idempotencyKey: string,
  o: { timeoutMs?: number } = {},
): Promise<SendResult> {
  const signal = AbortSignal.timeout(o.timeoutMs ?? WEBHOOK_TIMEOUT_MS);
  let status: number | undefined;
  try {
    // Inside the try: `Headers` throws on a value fetch cannot send, which is `unreachable`, and
    // the error is dropped because it may quote the value.
    const headers = ownHeaders(req.headers, idempotencyKey);
    const res = await fetch(req.url, {
      method: req.method,
      headers,
      ...(req.body === undefined ? {} : { body: req.body }),
      redirect: 'manual',
      signal,
    });
    status = res.status;
    await drain(res.body);
  } catch {
    if (signal.aborted) return { outcome: 'timeout' };
    // Failing to connect is `unreachable`; a connection that dies after the status arrived is
    // still the receiver's answer.
    if (status === undefined) return { outcome: 'unreachable' };
  }
  if (status === undefined) return { outcome: 'unreachable' };
  return { outcome: status >= 200 && status < 300 ? 'sent' : 'refused', status };
}
