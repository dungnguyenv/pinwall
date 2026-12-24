import type { LookupAddress } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, type LookupFunction } from 'node:net';
import { isPublicAddress } from './public-address.ts';
import { MAX_READ_BYTES, ownHeaders, type SendResult, WEBHOOK_TIMEOUT_MS } from './send.ts';
import type { renderRequest } from './template.ts';

/** How names resolve and which addresses may be reached; only tests replace it. */
export interface PublicNet {
  resolve(host: string): Promise<LookupAddress[]>;
  isAllowed(address: string): boolean;
}

const INTERNET: PublicNet = {
  resolve: (host) => dnsLookup(host, { all: true, verbatim: true }),
  isAllowed: isPublicAddress,
};

/** The host has an address Pinwall must not reach. */
class BlockedAddressError extends Error {
  override readonly name = 'BlockedAddressError';
}

/**
 * The `lookup` of one connection. The socket connects to the very addresses checked here, so a
 * name that resolves differently a moment later changes nothing. One address that is not allowed
 * refuses the host as a whole: a public service has no private address beside its public one.
 */
function checkedLookup(net: PublicNet): LookupFunction {
  return (host, options, callback) => {
    net.resolve(host).then(
      (addresses) => {
        const [first] = addresses;
        if (first === undefined) {
          callback(new Error('The host has no address'), '');
        } else if (!addresses.every(({ address }) => net.isAllowed(address))) {
          callback(new BlockedAddressError('The host has an address that is not public'), '');
        } else if (options.all) {
          callback(null, addresses);
        } else {
          callback(null, first.address, first.family);
        }
      },
      (error: NodeJS.ErrnoException) => callback(error, ''),
    );
  };
}

/** Reads and drops the answer, at most `MAX_READ_BYTES` of it. */
async function drain(res: IncomingMessage): Promise<void> {
  let read = 0;
  for await (const chunk of res) {
    read += (chunk as Buffer).length;
    // Leaving the loop destroys the stream, and the connection with it.
    if (read >= MAX_READ_BYTES) return;
  }
}

/**
 * `sendWebhook` for a webhook a project's owner added: the same request, limits and results, but
 * it reaches public addresses only. It uses `node:https` because `fetch` takes no `lookup`, with an
 * agent of its own so that neither a pooled connection nor a proxy variable skips the check.
 */
export async function sendPublicWebhook(
  req: ReturnType<typeof renderRequest>,
  idempotencyKey: string,
  o: { timeoutMs?: number; net?: PublicNet } = {},
): Promise<SendResult> {
  const net = o.net ?? INTERNET;
  const signal = AbortSignal.timeout(o.timeoutMs ?? WEBHOOK_TIMEOUT_MS);
  let status: number | undefined;
  try {
    const url = new URL(req.url);
    // A literal address is never looked up, so `checkedLookup` would not see it.
    const literal = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(literal) !== 0 && !net.isAllowed(literal)) {
      return { outcome: 'unreachable', blocked: true };
    }
    const headers = ownHeaders(req.headers, idempotencyKey);
    if (req.body !== undefined) headers.set('content-length', String(Buffer.byteLength(req.body)));
    const send = url.protocol === 'http:' ? httpRequest : httpsRequest;
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const outgoing = send(url, {
        method: req.method,
        headers: Object.fromEntries(headers),
        agent: false,
        lookup: checkedLookup(net),
        signal,
      });
      // Stays for the whole exchange: an error after the answer began must not be unhandled.
      outgoing.on('error', reject);
      outgoing.on('response', resolve);
      // Not every end is an error: an answer of 101 closes the connection with neither of the
      // above. The timeout, too, must not hang on what the request still emits.
      outgoing.on('close', () => reject(new Error('The connection closed without an answer')));
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      outgoing.end(req.body);
    });
    status = res.statusCode;
    await drain(res);
  } catch (error) {
    if (signal.aborted) return { outcome: 'timeout' };
    if (error instanceof BlockedAddressError) return { outcome: 'unreachable', blocked: true };
    if (status === undefined) return { outcome: 'unreachable' };
  }
  if (status === undefined) return { outcome: 'unreachable' };
  return { outcome: status >= 200 && status < 300 ? 'sent' : 'refused', status };
}
