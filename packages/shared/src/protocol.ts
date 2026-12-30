/**
 * The messages the review viewer (the Pinwall app) and the annotator (a script Pinwall adds to
 * each HTML page of a review grant) exchange with `postMessage`, and the anchor that ties a
 * comment thread to a spot of one page.
 *
 * Contract:
 * - The annotator is served at `<grant base>/__pinwall/annotator.js` and defines exactly one
 *   global, `window.__pinwallAnnotator`. It acts only on messages whose `event.source` is
 *   `window.top` and that pass `ViewerToPageMessage`.
 * - The viewer accepts a message only when `event.source` is its review frame's window or a frame
 *   inside it, and only when it passes `PageToViewerMessage`. Every message carries `pinwall: 1`.
 * - Each frame of a review grant posts `ready` once its DOM is loaded (DOMContentLoaded). The
 *   viewer binds that `frameId` to the message's `event.source`, and sends `set-mode`,
 *   `show-anchors` and `focus-anchor` only to frame windows that posted a valid `ready`; each
 *   frame gets only the anchors of the page it named in `ready` or its latest `navigated`. Frames
 *   that never post `ready` (third-party embeds, CSP-blocked frames) receive nothing. Any frame
 *   under the review frame can still post a `ready` naming a page and so learn that page's quotes.
 * - An annotator ignores viewer messages that arrive before it has posted `ready`, and draws only
 *   the anchors of its own page.
 * - Each annotator keeps the anchors whose `page` is its own page and always answers with
 *   `anchors-placed`, listing every anchor it kept and `via`, how it placed it: by its quote, its
 *   DOM path, or its stored position. `found` is true for a point anchor, for a text anchor placed
 *   by its quote, for an element anchor placed by its DOM path, and for a text anchor placed by
 *   its DOM path only while that element's text still holds the quote (whitespace and Unicode
 *   normalized); otherwise the pin sits at the element or the position, and `found` is false.
 * - A frame that has not posted `ready` within 3 seconds of its `load` event has no annotator
 *   (its own Content-Security-Policy may block the script). For the top content frame the viewer
 *   places point comments on its own overlay; a nested frame without an annotator cannot be
 *   commented on in v1.
 * - The viewer sends anchors, pin numbers and resolved flags to pages, never comment bodies.
 * - Only the top content frame (whose `window.parent` is `window.top`) posts `scrolled` and obeys
 *   `scroll-to`; frames inside it do neither.
 * - A page whose root element carries `data-pinwall-read-only` (`READ_ONLY_ATTRIBUTE`: Pinwall's
 *   PDF viewer sets it) takes no comments, since every comment needs an anchor and such a page
 *   has nothing stable to anchor to. Its annotator posts `ready` and `navigated` with
 *   `readOnly: true`, never enters comment mode, never posts `anchor-picked`, draws no pins and
 *   answers `show-anchors` with every anchor of its page unfound. The viewer offers no comment
 *   mode while its top content frame shows such a page. A page without the flag takes comments
 *   as before; the flag is read when the annotator names its page, so it holds until the next
 *   `ready` or `navigated`.
 * - MCP tools (design 2026-12-29, §9). When its script tag carries `data-pinwall-mcp`
 *   (`MCP_ATTRIBUTE`), the annotator of the top content frame defines `window.cowork.callMcpTool`
 *   (unless the page has a `window.cowork`) and `window.pinwall.mcp.callTool` before the page's
 *   scripts run. Each document makes one `MessageChannel` and posts `mcp-port` to the viewer with
 *   one end and the attribute's value, its key, at once, before `ready`. The viewer takes a port
 *   only from its top content frame's window and only with the key of its own grant
 *   (`ContentGrant.mcp_key`), so another document that ends up in the frame (a share link's page,
 *   another artifact's) cannot hand it one. The viewer answers a port it takes with `mcp-ready`;
 *   without that within `MCP_READY_TIMEOUT_MS`, the page's calls fail rather than wait. Calls (`McpPortRequest`) and their
 *   answers (`McpPortReply`) travel only on that port, so an answer reaches only the document
 *   that asked, and is lost if that document is gone. The viewer closes the ports it holds when
 *   it shows another version.
 *
 * The schemas use only the functional API that `zod` and `zod/mini` share (`z.optional(s)`,
 * `s.check(z.maxLength(n))`, no chained `.max()` or `.optional()`): the annotator bundle builds
 * these same schemas with `zod/mini` to stay small, while the server and the app use `zod`.
 */
import * as z from 'zod';

export const PROTOCOL_VERSION = 1;
export const RETURN_TO_REVIEW_KEYS = ['alt', 'shift', 'r'];
/** The annotator script, relative to a grant's base URL. */
export const ANNOTATOR_PATH = '__pinwall/annotator.js';
/** The one property the annotator defines on `window`. */
export const ANNOTATOR_GLOBAL = '__pinwallAnnotator';
/** The attribute of a page's root element that makes the page read-only (see the contract). */
export const READ_ONLY_ATTRIBUTE = 'data-pinwall-read-only';
/** The attribute of the annotator's script tag that gives the page its MCP tool functions. */
export const MCP_ATTRIBUTE = 'data-pinwall-mcp';
/** How long the annotator waits for `mcp-ready` before the page's calls fail. */
export const MCP_READY_TIMEOUT_MS = 10_000;
/** Longest MCP port key (a base64url HMAC-SHA256 is 43). */
export const MCP_KEY_MAX_CHARS = 64;
/** Longest tool name a call carries. */
export const MCP_TOOL_MAX_CHARS = 200;

/** Characters of context kept on each side of a quoted text. */
export const QUOTE_CONTEXT_CHARS = 32;
/** Longest quoted text. */
export const QUOTE_MAX_CHARS = 2000;
/** Longest CSS selector path of an element anchor. */
export const DOM_PATH_MAX_CHARS = 2000;
/** Most anchors one message carries. */
export const MAX_ANCHORS = 1000;

/** Longest page path of an anchor or message. */
export const PAGE_MAX_CHARS = 1024;
/** Widest frame an anchor records, in CSS pixels. */
const VIEWPORT_MAX_WIDTH = 100_000;
/** Farthest a pick point may lie from its viewport's top-left corner, in CSS pixels, either way. */
const CLIENT_MAX = 100_000;

/** A comment or frame id inside a message. */
const MessageId = z.string().check(z.minLength(1), z.maxLength(64));

/** A `.` or `..` path segment. */
const DOT_SEGMENT = /(?:^|\/)\.{1,2}(?:\/|$)/;

/**
 * The frame's path under the grant base, decoded and NFC, with a final `index.html` dropped:
 * `""` is the entry page, `"docs/"` is `docs/index.html`. It never has a `.` or `..` segment:
 * a browser never names a page so, and the viewer turns a page into the frame's address, which
 * must stay among the version's own files.
 */
const PagePath = z.string().check(
  z.maxLength(PAGE_MAX_CHARS),
  z.refine((page) => !DOT_SEGMENT.test(page), { message: 'A page has no . or .. segment' }),
);

/** The text a comment points at, with a little of the text before and after it. */
export const Quote = z.object({
  exact: z.string().check(z.minLength(1), z.maxLength(QUOTE_MAX_CHARS)),
  prefix: z.string().check(z.maxLength(QUOTE_CONTEXT_CHARS)),
  suffix: z.string().check(z.maxLength(QUOTE_CONTEXT_CHARS)),
});
export type Quote = z.infer<typeof Quote>;

/** A fraction of a length on the page, 0 at the top or left edge and 1 at the other. */
const Fraction = z.number().check(z.gte(0), z.lte(1));

/** A finite coordinate of a pick point, in CSS pixels. */
const ClientCoordinate = z.number().check(z.gte(-CLIENT_MAX), z.lte(CLIENT_MAX));

/**
 * Where the pointer was when the reviewer picked a spot: CSS pixels in the viewport of the frame
 * that posts it (its `clientX`/`clientY`), so the viewer can open the composer next to it.
 */
export const ClientPoint = z.object({ x: ClientCoordinate, y: ClientCoordinate });
export type ClientPoint = z.infer<typeof ClientPoint>;

const scrollFields = { x: Fraction, y: Fraction };
/** How far a frame is scrolled, as fractions of its scroll range (0 = start, 1 = end). */
export const ScrollFraction = z.object(scrollFields);
export type ScrollFraction = z.infer<typeof ScrollFraction>;

/**
 * Where on a page a comment thread sits. A `text` anchor needs `quote`, an `element` anchor needs
 * `dom`; `position` is the fallback every kind has, and a `point` anchor has nothing else.
 */
export const Anchor = z
  .object({
    page: PagePath,
    kind: z.enum(['text', 'element', 'point']),
    quote: z.optional(Quote),
    /** A CSS selector path from `<body>`. */
    dom: z.optional(
      z.object({ path: z.string().check(z.minLength(1), z.maxLength(DOM_PATH_MAX_CHARS)) }),
    ),
    /** Fractions of the document's scroll size. */
    position: z.object({ x: Fraction, y: Fraction }),
    /** The frame's width when the anchor was made. */
    viewport: z.object({
      width: z.number().check(z.int(), z.gte(0), z.lte(VIEWPORT_MAX_WIDTH)),
    }),
  })
  .check(
    z.superRefine((anchor, ctx) => {
      if (anchor.kind === 'text' && anchor.quote === undefined) {
        ctx.addIssue({ code: 'custom', path: ['quote'], message: 'A text anchor needs a quote' });
      }
      if (anchor.kind === 'element' && anchor.dom === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['dom'],
          message: 'An element anchor needs a DOM path',
        });
      }
    }),
  );
export type Anchor = z.infer<typeof Anchor>;

/** How an annotator placed an anchor: by its quote, its DOM path, or its stored position. */
const PlacedVia = z.enum(['quote', 'dom', 'position']);

/** Fields of every message, in either direction. */
const envelope = { pinwall: z.literal(PROTOCOL_VERSION) };

/** True when the page named takes no comments (see the contract); absent for every other page. */
const readOnly = z.optional(z.boolean());

/** What an annotator tells the viewer. */
export const PageToViewerMessage = z.discriminatedUnion('type', [
  /** The annotator of this frame is running. */
  z.object({
    ...envelope,
    type: z.literal('ready'),
    page: PagePath,
    frameId: MessageId,
    readOnly,
  }),
  /** In comment mode, the reviewer chose a spot for a new thread, with the pointer at `client`. */
  z.object({
    ...envelope,
    type: z.literal('anchor-picked'),
    anchor: Anchor,
    frameId: MessageId,
    client: z.optional(ClientPoint),
  }),
  /** The answer to `show-anchors`: which of this page's anchors re-attached. */
  z.object({
    ...envelope,
    type: z.literal('anchors-placed'),
    results: z
      .array(z.object({ id: MessageId, found: z.boolean(), via: z.optional(PlacedVia) }))
      .check(z.maxLength(MAX_ANCHORS)),
    frameId: MessageId,
  }),
  /** The reviewer clicked the pin of thread `id`. */
  z.object({ ...envelope, type: z.literal('pin-clicked'), id: MessageId }),
  /** The frame now shows another page of the grant without a reload. */
  z.object({
    ...envelope,
    type: z.literal('navigated'),
    page: PagePath,
    frameId: MessageId,
    readOnly,
  }),
  /** The top content frame scrolled to fractions `x`, `y` of its scroll range. */
  z.object({ ...envelope, type: z.literal('scrolled'), frameId: MessageId, ...scrollFields }),
  /** The reviewer asked to move keyboard focus back to the review controls. */
  z.object({ ...envelope, type: z.literal('return-focus'), frameId: MessageId }),
  /**
   * This document's end of its MCP channel is the message's one transferred port. `key` is the
   * value of the script tag's `data-pinwall-mcp`, which the viewer checks against its grant.
   */
  z.object({
    ...envelope,
    type: z.literal('mcp-port'),
    key: z.string().check(z.minLength(1), z.maxLength(MCP_KEY_MAX_CHARS)),
  }),
]);
export type PageToViewerMessage = z.infer<typeof PageToViewerMessage>;

/** A page's tool call, on its MCP port. `id` is the page's own, to match the answer. */
export const McpPortRequest = z.object({
  ...envelope,
  type: z.literal('mcp-call'),
  id: MessageId,
  tool: z.string().check(z.minLength(1), z.maxLength(MCP_TOOL_MAX_CHARS)),
  arguments: z.optional(z.record(z.string(), z.unknown())),
});
export type McpPortRequest = z.infer<typeof McpPortRequest>;

/** Why a call failed, as the page's promise rejects with it (`error.code`). */
export const McpErrorCode = z.enum([
  'not_approved',
  'auth_required',
  'tool_unavailable',
  'rate_limited',
  'failed',
]);
export type McpErrorCode = z.infer<typeof McpErrorCode>;

/** The answer to a call, on the same port: the tool's `CallToolResult`, or why there is none. */
export const McpPortReply = z.discriminatedUnion('type', [
  /** The viewer took the port: calls on it will be answered. Sent once, first. */
  z.object({ ...envelope, type: z.literal('mcp-ready') }),
  z.object({
    ...envelope,
    type: z.literal('mcp-result'),
    id: MessageId,
    result: z.record(z.string(), z.unknown()),
  }),
  z.object({
    ...envelope,
    type: z.literal('mcp-error'),
    id: MessageId,
    code: McpErrorCode,
    message: z.string().check(z.maxLength(500)),
  }),
]);
export type McpPortReply = z.infer<typeof McpPortReply>;

/** What the viewer tells the annotators. */
export const ViewerToPageMessage = z.discriminatedUnion('type', [
  /** `comment` turns clicks into `anchor-picked`; `browse` leaves the page alone. */
  z.object({
    ...envelope,
    type: z.literal('set-mode'),
    mode: z.enum(['browse', 'comment']),
    returnFocus: z.optional(z.boolean()),
  }),
  /** Every thread's anchor, for each annotator to keep those of its own page. */
  z.object({
    ...envelope,
    type: z.literal('show-anchors'),
    anchors: z
      .array(
        z.object({
          id: MessageId,
          number: z.number().check(z.int(), z.gte(1)),
          resolved: z.boolean(),
          anchor: Anchor,
        }),
      )
      .check(z.maxLength(MAX_ANCHORS)),
  }),
  /** Scroll to the pin of thread `id` and highlight it. */
  z.object({ ...envelope, type: z.literal('focus-anchor'), id: MessageId }),
  /** The top content frame scrolls to fractions `x`, `y` of its scroll range; others ignore it. */
  z.object({ ...envelope, type: z.literal('scroll-to'), ...scrollFields }),
]);
export type ViewerToPageMessage = z.infer<typeof ViewerToPageMessage>;

/** `data` as a page-to-viewer message, or null when it is not one. */
export function parsePageMessage(data: unknown): PageToViewerMessage | null {
  const parsed = PageToViewerMessage.safeParse(data);
  return parsed.success ? parsed.data : null;
}

/** `data` as a viewer-to-page message, or null when it is not one. */
export function parseViewerMessage(data: unknown): ViewerToPageMessage | null {
  const parsed = ViewerToPageMessage.safeParse(data);
  return parsed.success ? parsed.data : null;
}
