import { type McpConnect, McpOffer } from '@pinwall/shared';
import { type McpErrorCode, McpPortRequest, PROTOCOL_VERSION } from '@pinwall/shared/protocol';
import { type ApiError, isApiError } from '../../api/client.ts';
import type { McpCallResult } from '../../api/dto.ts';

/** Ports kept at once: one per document the frame showed of this version. */
export const MAX_PORTS = 8;
/** Calls that wait while the bar or the dialog is open; more are refused as not approved. */
export const MAX_WAITING = 8;
/** Calls sent to Pinwall at once, as the server lets one person hold no more. */
export const MAX_IN_FLIGHT = 4;
/**
 * Calls queued behind those, across every port. A page that writes to its port directly, past
 * the annotator's own limit, gets `rate_limited` beyond this rather than filling the viewer's memory.
 */
export const MAX_QUEUED = 32;
/** Largest arguments a call may carry, as UTF-8 JSON bytes: the server takes no larger body. */
export const MAX_ARGUMENTS_BYTES = 60_000;
/** Most values (objects, arrays and leaves) the arguments may hold. */
const MAX_ARGUMENT_VALUES = 10_000;

/** What the viewer shows about the page's tool calls. */
export interface McpView {
  /** The page asked for tools the viewer has not allowed: the bar, and the dialog's content. */
  approval: McpOffer | null;
  /** The approval dialog is open (only ever from the bar's button). */
  dialogOpen: boolean;
  /** A tool needs the viewer to connect an account first. */
  connect: (McpConnect & { opened: boolean }) | null;
}

export interface McpBackend {
  call(
    body: { version_id: string; tool: string; arguments?: Record<string, unknown> },
    signal: AbortSignal,
  ): Promise<McpCallResult>;
  allow(body: { version_id: string; offer: string }): Promise<void>;
}

interface Call {
  port: MessagePort;
  id: string;
  tool: string;
  arguments: Record<string, unknown> | undefined;
}

/** Deepest nesting of objects and arrays the arguments may have. */
const MAX_ARGUMENT_DEPTH = 32;

/**
 * Whether `value` is plain JSON data: no `ArrayBuffer`, `Map`, `Date`, `Blob` or other clone,
 * and no array holes (`every` would skip them; JSON writes each as `null`). Every value counts
 * against `budget`, and an array longer than what is left is refused before it is walked.
 */
function isJson(value: unknown, budget: { left: number }, depth = 0): boolean {
  budget.left -= 1;
  if (budget.left < 0) return false;
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || depth >= MAX_ARGUMENT_DEPTH) return false;
  if (Array.isArray(value)) {
    if (value.length > budget.left) return false;
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value) || !isJson(value[i], budget, depth + 1)) return false;
    }
    return true;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return false;
  const keys = Object.keys(value);
  if (keys.length > budget.left) return false;
  return keys.every((key) => isJson((value as Record<string, unknown>)[key], budget, depth + 1));
}

/**
 * The arguments as the JSON copy that will be sent, or null when they are not plain JSON or are
 * over `MAX_ARGUMENTS_BYTES` in UTF-8. A page writing to its port directly can send any value
 * a `MessagePort` copies; only the JSON copy is kept.
 */
function jsonArguments(args: Record<string, unknown>): Record<string, unknown> | null {
  try {
    if (!isJson(args, { left: MAX_ARGUMENT_VALUES })) return null;
    const text = JSON.stringify(args);
    if (new TextEncoder().encode(text).length > MAX_ARGUMENTS_BYTES) return null;
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    // A getter cannot be cloned onto a port, but whatever throws here is refused, not a crash.
    return null;
  }
}

const EMPTY: McpView = { approval: null, dialogOpen: false, connect: null };

function reasonOf(error: ApiError): unknown {
  return error.details?.reason;
}

/**
 * The viewer's end of a page's MCP channels (design 2026-12-29, §9), for one version: it takes
 * each document's port, sends its calls to Pinwall, and posts every answer back on the port the
 * call came on, so it reaches only the document that asked. A call the viewer has not approved
 * waits (at most `MAX_WAITING`) while the bar and dialog are up, and goes again once allowed.
 */
export class McpChannel {
  private readonly ports: MessagePort[] = [];
  private readonly queue: Call[] = [];
  private waiting: Call[] = [];
  private inFlight = 0;
  private closed = false;
  /** The viewer chose Not now: calls not approved fail at once, until the version changes. */
  private declined = false;
  private readonly abort = new AbortController();
  private view: McpView = EMPTY;
  private readonly subscribers = new Set<() => void>();

  /** The keys of the grants the viewer loaded for this version (`ContentGrant.mcp_key`). */
  private readonly keys = new Set<string>();

  constructor(
    private readonly versionId: string,
    key: string,
    private readonly backend: McpBackend,
  ) {
    this.keys.add(key);
  }

  /**
   * Takes ports with the key of a newer grant for the same version too (a renewal), since the
   * frame shows a document of the grant it loaded until it reloads.
   */
  readonly allowKey = (key: string) => {
    this.keys.add(key);
  };

  readonly subscribe = (fn: () => void) => {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  };

  readonly getSnapshot = () => this.view;

  /**
   * Takes a document's port when it comes with this grant's key; the oldest is closed once there
   * are more than `MAX_PORTS`.
   */
  readonly addPort = (port: MessagePort, key: string): boolean => {
    // Not ours: left open for the channel of the grant it belongs to, which may come next.
    if (this.closed || !this.keys.has(key)) return false;
    this.ports.push(port);
    if (this.ports.length > MAX_PORTS) this.dropPort(this.ports.shift() as MessagePort);
    port.postMessage({ pinwall: PROTOCOL_VERSION, type: 'mcp-ready' });
    port.onmessage = (event: MessageEvent) => {
      const parsed = McpPortRequest.safeParse(event.data);
      if (!parsed.success || this.closed) return;
      const call: Call = { port, id: parsed.data.id, tool: parsed.data.tool, arguments: undefined };
      if (this.queue.length >= MAX_QUEUED) {
        this.fail(call, 'rate_limited', 'Too many tool calls are waiting');
        return;
      }
      if (parsed.data.arguments !== undefined) {
        const args = jsonArguments(parsed.data.arguments);
        if (args === null) {
          this.fail(call, 'failed', 'The arguments must be JSON of at most 60 KB');
          return;
        }
        call.arguments = args;
      }
      this.queue.push(call);
      this.pump();
    };
    return true;
  };

  /** The bar's button: opens the dialog. */
  readonly review = () => {
    if (this.view.approval !== null) this.publish({ dialogOpen: true });
  };

  /**
   * The dialog's Allow: allows what it showed, then sends the waiting calls again. When what the
   * dialog would show has changed, it shows the new offer instead and throws.
   */
  readonly allow = async () => {
    const offer = this.view.approval;
    if (offer === null) return;
    try {
      await this.backend.allow({ version_id: this.versionId, offer: offer.offer });
    } catch (error) {
      if (isApiError(error) && reasonOf(error) === 'offer_changed') {
        const next = McpOffer.safeParse(error.details);
        if (next.success) this.publish({ approval: next.data });
      }
      throw error;
    }
    const again = this.waiting;
    this.waiting = [];
    this.publish({ approval: null, dialogOpen: false });
    this.queue.unshift(...again);
    this.pump();
  };

  /**
   * The bar's or the dialog's Not now: the waiting calls fail as not approved, and so does every
   * later one until the viewer shows another version or reloads, without asking again.
   */
  readonly decline = () => {
    this.declined = true;
    for (const call of this.waiting) this.fail(call, 'not_approved', 'Not allowed');
    this.waiting = [];
    this.publish({ approval: null, dialogOpen: false });
  };

  /** The dialog closed without a choice: the bar stays. */
  readonly closeDialog = () => {
    this.publish({ dialogOpen: false });
  };

  /** The Connect button was pressed: the bar now offers to reload the page. */
  readonly connectOpened = () => {
    if (this.view.connect !== null)
      this.publish({ connect: { ...this.view.connect, opened: true } });
  };

  readonly dismissConnect = () => {
    this.publish({ connect: null });
  };

  /** Closes every port and drops every call: the viewer shows another version, or left. */
  close(): void {
    this.closed = true;
    this.abort.abort();
    for (const port of this.ports) port.close();
    this.ports.length = 0;
    this.queue.length = 0;
    this.waiting = [];
  }

  /** Closes a port pushed out by newer ones, and drops the calls it still has waiting. */
  private dropPort(port: MessagePort): void {
    port.close();
    const queued = this.queue.filter((call) => call.port !== port);
    this.queue.length = 0;
    this.queue.push(...queued);
    this.waiting = this.waiting.filter((call) => call.port !== port);
  }

  private pump(): void {
    while (!this.closed && this.inFlight < MAX_IN_FLIGHT && this.queue.length > 0) {
      const call = this.queue.shift() as Call;
      this.inFlight += 1;
      void this.run(call).finally(() => {
        this.inFlight -= 1;
        this.pump();
      });
    }
  }

  private async run(call: Call): Promise<void> {
    try {
      const result = await this.backend.call(
        {
          version_id: this.versionId,
          tool: call.tool,
          ...(call.arguments === undefined ? {} : { arguments: call.arguments }),
        },
        this.abort.signal,
      );
      this.post(call, { pinwall: PROTOCOL_VERSION, type: 'mcp-result', id: call.id, result });
    } catch (error) {
      if (this.closed) return;
      if (!isApiError(error)) {
        this.fail(call, 'failed', 'The call failed');
        return;
      }
      const reason = reasonOf(error);
      if (error.status === 403 && reason === 'not_approved') {
        const offer = McpOffer.safeParse(error.details);
        if (!offer.success || this.declined || this.waiting.length >= MAX_WAITING) {
          this.fail(call, 'not_approved', error.message);
          return;
        }
        this.waiting.push(call);
        this.publish({ approval: offer.data });
        return;
      }
      if (error.status === 403 && reason === 'auth_required') {
        const details = error.details ?? {};
        this.publish({
          connect: {
            server: String(details.server ?? ''),
            title: String(details.title ?? ''),
            connect_url: typeof details.connect_url === 'string' ? details.connect_url : null,
            opened: false,
          },
        });
        this.fail(call, 'auth_required', error.message);
        return;
      }
      if (reason === 'tool_unavailable') this.fail(call, 'tool_unavailable', error.message);
      else if (error.status === 429) this.fail(call, 'rate_limited', error.message);
      else this.fail(call, 'failed', error.message || 'The call failed');
    }
  }

  private fail(call: Call, code: McpErrorCode, message: string): void {
    this.post(call, {
      pinwall: PROTOCOL_VERSION,
      type: 'mcp-error',
      id: call.id,
      code,
      message: message.slice(0, 500),
    });
  }

  /** Posts on the call's own port; a port whose document is gone drops it. */
  private post(call: Call, message: unknown): void {
    if (this.closed) return;
    try {
      call.port.postMessage(message);
    } catch {
      // A result that cannot be copied is lost, as one for a closed page is.
    }
  }

  private publish(patch: Partial<McpView>): void {
    this.view = { ...this.view, ...patch };
    for (const fn of this.subscribers) fn();
  }
}
