/**
 * The annotator of one frame: it tells the viewer which page the frame shows, turns clicks and
 * selections into anchors in comment mode, and draws the pins the viewer sends. Every frame of a
 * review grant runs its own annotator and talks to `window.top` (the viewer) directly. It hears
 * the viewer only once it has posted `ready`, and draws only the anchors of its own page. The top
 * content frame (the one the viewer embeds) also reports and follows the viewer's scrolling. A
 * page marked read-only (`READ_ONLY_ATTRIBUTE`, Pinwall's PDF viewer) takes no comments.
 */
import {
  ANNOTATOR_GLOBAL,
  type Anchor,
  ClientPoint,
  type PageToViewerMessage,
  PROTOCOL_VERSION,
  READ_ONLY_ATTRIBUTE,
  RETURN_TO_REVIEW_KEYS,
  type ViewerToPageMessage,
} from '@pinwall/shared/protocol';
import { elementAnchor, pointAnchor, textAnchor } from './anchors.ts';
import { pathTarget } from './css-path.ts';
import { viewportSize } from './geometry.ts';
import { guard } from './guard.ts';
import { installMcp } from './mcp.ts';
import { onViewerMessage, postToViewer } from './messaging.ts';
import { createOverlay, type Overlay, type PinSpec } from './overlay.ts';
import { grantBase, pageOf } from './page.ts';
import {
  addListener,
  createRange,
  eventTarget,
  getRangeAt,
  getSelection,
  isCollapsed,
  isTrusted,
  preventDefault,
  querySelector,
  rangeCount,
  removeListener,
  stopImmediatePropagation,
  windowListeners,
} from './pristine.ts';
import { type Placement, placeAnchor } from './reattach.ts';
import { scrollFraction, scrollToFraction } from './scroll.ts';
import { buildTextIndex, type TextIndex } from './text-index.ts';

export interface BootOptions {
  /** The URL the annotator script was loaded from; it names the grant base. */
  scriptSrc: string | null;
  /** The viewer's window; `win.top` when left out. */
  top?: Window | null;
  /**
   * The frame's parent window; `win.parent` when left out. When it is `top`, this is the top
   * content frame, the only one that posts `scrolled` and obeys `scroll-to`.
   */
  parent?: Window | null;
  /**
   * The script tag's `data-pinwall-mcp`, the key the viewer takes this document's MCP port with:
   * the top content frame gives its page the MCP tool functions (`installMcp`). Other frames
   * never do.
   */
  mcpKey?: string | null;
}

export interface Annotator {
  readonly page: string;
  readonly frameId: string;
  /** Removes the global, every listener and timer, and the overlay. */
  destroy(): void;
}

type ShowAnchors = Extract<ViewerToPageMessage, { type: 'show-anchors' }>['anchors'];
/** How an anchor was placed; a read-only page places none, so it names no way. */
type Result = { id: string; found: boolean; via?: Placement['via'] };
type Win = Window & typeof globalThis;

/** Unfound anchors are placed again this long after `show-anchors` (pages that render late). */
const RETRY_MS = 2000;
/** How often the frame's URL is checked for `pushState` navigations, which fire no event. */
const NAVIGATION_CHECK_MS = 1000;
/** Fallback layout and scroll throttle where there is no `requestAnimationFrame`. */
const FRAME_DELAY_MS = 50;
/** A clicked box covering this much of the viewport is "the page": the click becomes a point. */
const PAGE_SIZED = 0.8;

/** 16 hex characters from the platform's random source. */
function newFrameId(win: Win): string {
  const bytes = new Uint8Array(8);
  try {
    win.crypto.getRandomValues(bytes);
  } catch {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let id = '';
  for (const byte of bytes) id += byte.toString(16).padStart(2, '0');
  return id;
}

function sameResults(a: readonly Result[], b: readonly Result[]): boolean {
  return (
    a.length === b.length &&
    a.every((r, i) => r.id === b[i]?.id && r.found === b[i]?.found && r.via === b[i]?.via)
  );
}

/** Whether the root element of `doc` marks the page read-only, as Pinwall's PDF viewer does. */
function markedReadOnly(doc: Document): boolean {
  return querySelector(doc, `:root[${READ_ONLY_ATTRIBUTE}]`) !== null;
}

/** An index with no text: for anchors without a quote, and pages whose text cannot be read. */
function emptyIndex(doc: Document): TextIndex {
  return { text: '', complete: false, toOffset: () => 0, toRange: () => createRange(doc) };
}

/**
 * Starts the annotator in `win`, synchronously, so its listeners come before any page script's.
 * Null when one already runs there, when `opts.scriptSrc` is not an annotator URL of a grant,
 * when the frame's URL is not a page of that grant, or when there is no viewer window.
 */
export function boot(win: Window, opts: BootOptions): Annotator | null {
  const w = win as Win;
  if (ANNOTATOR_GLOBAL in w) return null;
  const base = opts.scriptSrc === null ? null : grantBase(opts.scriptSrc);
  if (base === null) return null;
  let href = w.location.href;
  let page = pageOf(href, base);
  if (page === null) return null;
  const top = opts.top === undefined ? w.top : opts.top;
  if (!top) return null;
  const isTopContent = (opts.parent === undefined ? w.parent : opts.parent) === top;

  const doc = w.document;
  const events = windowListeners(w);
  const frameId = newFrameId(w);
  Object.defineProperty(w, ANNOTATOR_GLOBAL, {
    value: Object.freeze({ protocol: PROTOCOL_VERSION, frameId }),
    configurable: true,
    enumerable: false,
    writable: false,
  });

  /** The mode the viewer asked for; a read-only page stays in browse mode whatever it is. */
  let mode: 'browse' | 'comment' = 'browse';
  let returnFocus = false;
  /**
   * The page takes no comments: read from its root element whenever `ready` or `navigated` names
   * the page, so it holds as the viewer was told until the next of them.
   */
  let readOnly = false;
  let overlay: Overlay | null = null;
  /** The DOM is loaded: the overlay exists and `ready` went out if there was a page to name. */
  let domReady = false;
  /**
   * `ready` was posted. Viewer messages before it are dropped: the viewer answers `ready`, so an
   * earlier one was meant for the document this window showed before, or for another frame.
   */
  let announced = false;
  let anchors: ShowAnchors = [];
  let results: Result[] = [];
  let unfound = false;
  let swallowClick = false;
  let swallowTimer: number | undefined;
  let retryTimer: number | undefined;
  let layoutPending = false;
  let scrollPending = false;
  let destroyed = false;
  let resizeObserver: ResizeObserver | null = null;
  const removers: (() => void)[] = [];
  // Before anything else the page could see: its scripts may call a tool as soon as they run.
  if (opts.mcpKey && isTopContent) removers.push(installMcp(w, top, opts.mcpKey));

  const post = (msg: PageToViewerMessage) => postToViewer(top, msg);

  /** Whether clicks and selections make anchors now. */
  const commenting = () => mode === 'comment' && !readOnly;

  /** Posts `ready` or `navigated` for `named`, with the read-only flag as the page sets it now. */
  const announce = (type: 'ready' | 'navigated', named: string) => {
    readOnly = markedReadOnly(doc);
    if (readOnly) {
      swallowClick = false;
      overlay?.hover(null);
    }
    post({ pinwall: 1, type, page: named, frameId, ...(readOnly ? { readOnly: true } : {}) });
    announced = true;
  };

  /** Adds a guarded listener to the window. */
  const listen = (
    type: string,
    fn: (event: never) => unknown,
    options: AddEventListenerOptions,
  ) => {
    const listener = guard(fn);
    events.add(type, listener, options);
    removers.push(() => events.remove(type, listener, options));
  };

  /** Runs `fn` before the next repaint. */
  const onNextFrame = (fn: () => void) => {
    if (typeof w.requestAnimationFrame === 'function') w.requestAnimationFrame(fn);
    else w.setTimeout(fn, FRAME_DELAY_MS);
  };

  const runLayout = guard(() => {
    layoutPending = false;
    overlay?.layout();
  });
  const scheduleLayout = () => {
    if (layoutPending || overlay === null) return;
    layoutPending = true;
    onNextFrame(runLayout);
  };

  const reportScroll = guard(() => {
    scrollPending = false;
    if (destroyed) return;
    post({ pinwall: 1, type: 'scrolled', frameId, ...scrollFraction(w) });
  });
  /** The viewport scrolled (not an element inside the page): report it once this frame. */
  const onScroll = (event: Event) => {
    const target = eventTarget(event);
    if ((target !== doc && target !== w) || scrollPending) return;
    scrollPending = true;
    onNextFrame(reportScroll);
  };

  /**
   * Places the remembered anchors of the current page against one text index, draws their pins
   * and posts `anchors-placed`: always when `always`, else only when a result changed.
   */
  const placeAll = (always: boolean) => {
    const mine = page === null ? [] : anchors.filter((a) => a.anchor.page === page);
    const none = emptyIndex(doc);
    let index: TextIndex | null = null;
    const textIndex = (): TextIndex => {
      if (index === null) {
        try {
          index = buildTextIndex(doc);
        } catch {
          index = none;
        }
      }
      return index;
    };
    // A read-only page draws no pins: each of its anchors is unfound, and none is tried again.
    const pins: PinSpec[] = readOnly
      ? []
      : mine.map(({ id, number, resolved, anchor }) => ({
          id,
          number,
          resolved,
          anchor,
          placement: placeAnchor(doc, anchor.kind === 'text' ? textIndex() : none, anchor),
        }));
    const next: Result[] = readOnly
      ? mine.map(({ id }) => ({ id, found: false }))
      : pins.map(({ id, placement }) => ({ id, found: placement.found, via: placement.via }));
    unfound = !readOnly && next.some((r) => !r.found);
    const changed = !sameResults(next, results);
    results = next;
    if (always || changed) post({ pinwall: 1, type: 'anchors-placed', results: next, frameId });
    overlay?.setPins(pins);
  };

  /** Places the remembered anchors now, and the unfound ones again a little later. */
  const applyAnchors = () => {
    if (retryTimer !== undefined) w.clearTimeout(retryTimer);
    retryTimer = undefined;
    placeAll(true);
    if (unfound) {
      retryTimer = w.setTimeout(
        guard(() => {
          retryTimer = undefined;
          if (unfound) placeAll(false);
        }),
        RETRY_MS,
      );
    }
  };

  const handle = (msg: ViewerToPageMessage) => {
    switch (msg.type) {
      case 'set-mode':
        mode = msg.mode;
        returnFocus = msg.returnFocus === true;
        if (!commenting()) {
          swallowClick = false;
          overlay?.hover(null);
        }
        break;
      case 'show-anchors':
        anchors = msg.anchors;
        applyAnchors();
        break;
      case 'focus-anchor':
        overlay?.focus(msg.id);
        break;
      case 'scroll-to':
        if (isTopContent) scrollToFraction(w, msg);
        break;
    }
  };

  const checkNavigation = () => {
    const now = w.location.href;
    if (now === href) return;
    href = now;
    const next = pageOf(now, base);
    if (next === page) return;
    page = next;
    if (!domReady) return; // `ready` will name the page.
    if (next !== null) announce(announced ? 'navigated' : 'ready', next);
    applyAnchors();
  };

  const isOverlay = (target: EventTarget | null) => overlay !== null && target === overlay.host;

  /** Posts `anchor`, with the pointer position of `event` when the protocol can carry it. */
  const pick = (anchor: Anchor | null, event: MouseEvent) => {
    if (anchor === null) return;
    const client = ClientPoint.safeParse({ x: event.clientX, y: event.clientY });
    post({
      pinwall: 1,
      type: 'anchor-picked',
      anchor,
      frameId,
      ...(client.success ? { client: client.data } : {}),
    });
  };

  /** Whether `el`'s box covers most of the viewport, as page wrappers do. */
  const coversViewport = (el: Element): boolean => {
    if (typeof el.getBoundingClientRect !== 'function') return false;
    const rect = el.getBoundingClientRect();
    const { width, height } = viewportSize(doc);
    if (!(width > 0 && height > 0)) return false;
    const seen =
      Math.max(0, Math.min(rect.right, width) - Math.max(rect.left, 0)) *
      Math.max(0, Math.min(rect.bottom, height) - Math.max(rect.top, 0));
    return seen >= PAGE_SIZED * width * height;
  };

  /** The anchor a comment-mode click makes: an element, or a point for "the page itself". */
  const clickAnchor = (event: MouseEvent, target: EventTarget | null): Anchor | null => {
    if (page === null) return null;
    const ctx = { doc, page };
    const el = target !== null && (target as Node).nodeType === 1 ? (target as Element) : null;
    const isPage = el === null || el === doc.documentElement || el === doc.body;
    if (!event.altKey && !isPage && !coversViewport(pathTarget(el))) {
      const anchor = elementAnchor(ctx, el);
      if (anchor !== null) return anchor;
    }
    return pointAnchor(ctx, event.clientX, event.clientY);
  };

  /**
   * In comment mode every click is kept from the page, but only the user's own make an anchor:
   * pages click themselves (carousels, `el.click()` to open a file input), and such a click must
   * not replace the spot the reviewer is commenting on.
   */
  const onClick = (event: MouseEvent) => {
    if (!commenting()) return;
    const target = eventTarget(event);
    if (isOverlay(target)) return;
    preventDefault(event);
    stopImmediatePropagation(event);
    if (!swallowClick && isTrusted(event)) pick(clickAnchor(event, target), event);
  };

  /** Middle clicks would open links in a new tab: comment mode keeps them from the page too. */
  const onAuxClick = (event: MouseEvent) => {
    if (!commenting() || isOverlay(eventTarget(event))) return;
    preventDefault(event);
    stopImmediatePropagation(event);
  };

  const onMouseUp = (event: MouseEvent) => {
    if (!commenting() || page === null || isOverlay(eventTarget(event))) return;
    if (!isTrusted(event)) return;
    const selection = getSelection(doc);
    if (selection === null || isCollapsed(selection) || rangeCount(selection) === 0) return;
    const anchor = textAnchor({ doc, page }, getRangeAt(selection, 0));
    if (anchor === null) return;
    pick(anchor, event);
    // The click that ends this selection belongs to it, not to the element under the pointer.
    swallowClick = true;
    if (swallowTimer !== undefined) w.clearTimeout(swallowTimer);
    swallowTimer = w.setTimeout(
      guard(() => {
        swallowClick = false;
        swallowTimer = undefined;
      }),
      0,
    );
  };

  const onMouseMove = (event: MouseEvent) => {
    if (!commenting() || overlay === null) return;
    const target = eventTarget(event);
    const el = target !== null && (target as Node).nodeType === 1 ? (target as Element) : null;
    const isPage = el === null || el === doc.documentElement || el === doc.body || isOverlay(el);
    overlay.hover(isPage ? null : pathTarget(el));
  };

  const onLoad = () => {
    if (unfound) placeAll(false);
    scheduleLayout();
  };

  const onReady = () => {
    if (domReady) return;
    domReady = true;
    overlay = createOverlay(doc, (id) => post({ pinwall: 1, type: 'pin-clicked', id }));
    overlay.layout();
    if (typeof w.ResizeObserver === 'function' && doc.documentElement) {
      resizeObserver = new w.ResizeObserver(guard(scheduleLayout));
      resizeObserver.observe(doc.documentElement);
    }
    if (page !== null) announce('ready', page);
  };

  // Messages before `ready` still stop at the annotator: the page never sees viewer messages.
  removers.push(
    onViewerMessage(
      w,
      top,
      (msg) => {
        if (announced) handle(msg);
      },
      events,
    ),
  );
  const capture = { capture: true };
  const passive = { capture: true, passive: true };
  listen(
    'keydown',
    (event: KeyboardEvent) => {
      // Option can change the character on macOS, so also recognize the physical key.
      const letter = RETURN_TO_REVIEW_KEYS[2];
      if (
        !returnFocus ||
        !announced ||
        !isTrusted(event) ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        !event.altKey ||
        !event.shiftKey ||
        event.metaKey ||
        event.ctrlKey ||
        (event.key.toLowerCase() !== letter && event.code !== 'KeyR')
      )
        return;
      preventDefault(event);
      post({ pinwall: 1, type: 'return-focus', frameId });
    },
    {},
  );
  listen('click', onClick, capture);
  listen('auxclick', onAuxClick, capture);
  listen('mouseup', onMouseUp, capture);
  listen('mousemove', onMouseMove, passive);
  listen('popstate', checkNavigation, {});
  listen('load', onLoad, {});
  listen('resize', scheduleLayout, { passive: true });
  listen('scroll', scheduleLayout, passive);
  if (isTopContent) listen('scroll', onScroll, passive);
  const navigationTimer = w.setInterval(guard(checkNavigation), NAVIGATION_CHECK_MS);

  if (doc.readyState === 'loading') {
    const ready = guard(onReady);
    addListener(doc, 'DOMContentLoaded', ready);
    removers.push(() => removeListener(doc, 'DOMContentLoaded', ready));
  } else guard(onReady)();

  return {
    get page() {
      return page ?? '';
    },
    frameId,
    destroy() {
      if (destroyed) return;
      destroyed = true;
      for (const remove of removers) guard(remove)();
      w.clearInterval(navigationTimer);
      if (retryTimer !== undefined) w.clearTimeout(retryTimer);
      if (swallowTimer !== undefined) w.clearTimeout(swallowTimer);
      resizeObserver?.disconnect();
      overlay?.destroy();
      overlay = null;
      // Nothing is set up or heard after this, even if a listener could not be removed.
      domReady = true;
      announced = false;
      Reflect.deleteProperty(w, ANNOTATOR_GLOBAL);
    },
  };
}
