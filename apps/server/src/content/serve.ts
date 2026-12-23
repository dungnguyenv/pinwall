import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { Context } from 'hono';
import type { AppEnv } from '../app.ts';
import type { Config } from '../config/types.ts';
import type { VersionFileRow, VersionRow } from '../db/schema.ts';
import type { AppDeps } from '../deps.ts';
import { loggablePath } from '../http/logging.ts';
import { AppError } from '../lib/errors.ts';
import { RESERVED_DIR } from '../publish/paths.ts';
import { type ContentErrorKind, renderContentErrorPage } from './error-page.ts';
import { contentBaseUrl, contentUrl, type ResolvedGrant, resolveGrant } from './grants.ts';
import type { ContentHooks, HtmlTransform, ReservedAsset } from './hooks.ts';
import {
  MARKDOWN_RENDER_MAX_BYTES,
  renderMarkdownPage,
  renderMarkdownTooLargePage,
} from './markdown.ts';
import { SCAN_MAX_BYTES } from './metadata.ts';
import { isHtmlType, isMarkdownType, isPdfType } from './mime.ts';
import { renderPdfViewerPage } from './pdf-page.ts';
import { renderStorageSdkScript, storageHandshakeProof } from './storage-sdk.ts';

/** Single-domain mode: content runs in an opaque origin, never the app's (no allow-same-origin). */
export const CONTENT_SANDBOX_CSP =
  'sandbox allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads allow-pointer-lock allow-presentation';

const HTML = 'text/html; charset=utf-8';

/** Invalid UTF-8 becomes U+FFFD and a BOM is dropped, so a stored Markdown file always renders. */
const utf8 = new TextDecoder('utf-8');

const ERROR_STATUS: Record<ContentErrorKind, number> = {
  not_found: 404,
  gone: 410,
  expired: 410,
  error: 500,
  framed_only: 403,
};

/**
 * A review grant's HTML file larger than this is served as stored, without the annotator, since
 * annotating it reads it whole: the same bound as the scan of HTML at publish. The viewer then
 * pins point comments on the page.
 */
export const REVIEW_HTML_MAX_BYTES = SCAN_MAX_BYTES;

/**
 * Bytes of review HTML held in memory at once, every request's together, from the moment the
 * file is read to annotate it until its response has been sent or abandoned. A page that does
 * not fit is served as stored, without the annotator, and not cached, so a later load annotates
 * it again.
 */
export const REVIEW_HTML_HELD_BYTES = 50_000_000;

const REVIEW_HTML_HELD = [{ key: 'review-html:bytes', limit: REVIEW_HTML_HELD_BYTES }];

/** A body held in memory goes out in slices of this many bytes. */
const SLICE_BYTES = 65_536;

/** Directory requests try these, in order. */
const INDEX_NAMES = ['index.html', 'index.md'] as const;

/**
 * Every answer for a PDF varies on `Sec-Fetch-Dest`: its URL is Pinwall's viewer page in a frame
 * and the stored file for anything else, so a cache must not give one as the other.
 */
const VARY_DEST: Readonly<Record<string, string>> = { Vary: 'Sec-Fetch-Dest' };

/** What a content URL answers to; `OPTIONS` only as a CORS preflight. */
const ALLOW = 'GET, HEAD, OPTIONS';

/** A comma-separated list of header names, as `Access-Control-Request-Headers` carries it. */
const HEADER_NAMES = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+(?:[ \t]*,[ \t]*[!#$%&'*+.^_`|~0-9A-Za-z-]+)*$/;

/**
 * The headers of every content response, errors and redirects included: nothing of the app's
 * (no `X-Frame-Options`, no cookie). The sandbox policy is added in single-domain mode, where
 * content shares the app's origin. A response for a `framedOnly` grant also carries
 * `frame-ancestors 'self' <app origin>`, so only Pinwall's own pages, and the artifact's own
 * nested frames, can frame it; in single-domain mode it joins the sandbox policy. It also varies
 * on `Sec-Fetch-Dest`, since the same URL answers a frame and refuses a top-level load: a browser
 * must not reuse what it cached for one as the answer to the other. An error
 * response (`status` 400 or more) is never cached: the file, the grant or the blob it lacks may
 * be back a moment later.
 *
 * Every response allows any origin to read it (CORS). A document sandboxed without
 * `allow-same-origin` has an opaque origin, so its requests for its own files (module scripts,
 * fonts, `fetch`) are cross-origin with `Origin: null`, and the browser would block them. The URL
 * is the capability and content never reads cookies, so `*` lets nobody read more than what the
 * URL already gives; credentials are never allowed.
 */
export function contentHeaders(
  config: Config,
  status = 200,
  framedOnly = false,
): Record<string, string> {
  const policies = [
    ...(config.isolation.mode === 'single-domain' ? [CONTENT_SANDBOX_CSP] : []),
    ...(framedOnly ? [`frame-ancestors 'self' ${config.publicOrigin}`] : []),
  ];
  return {
    'Cache-Control':
      status >= 400 ? 'no-store, no-transform' : 'private, max-age=300, no-transform',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Range, ETag',
    ...(policies.length === 0 ? {} : { 'Content-Security-Policy': policies.join('; ') }),
    ...(framedOnly ? { Vary: 'Sec-Fetch-Dest' } : {}),
  };
}

/**
 * Answers a request for `rawPath` (the request path after the grant's base, still
 * percent-encoded) inside the grant `token`. Only the token authorizes it: cookies and
 * `Authorization` are never read, and nothing sets a cookie. Every error is answered here with a
 * content error page, so the app's error pages and headers never appear on content. Every answer
 * for a framed-only grant carries its `frame-ancestors` policy.
 */
export function serveContent(
  c: Context<AppEnv>,
  token: string,
  rawPath: string,
  hooks: ContentHooks,
): Promise<Response> {
  return guarded(c, async () => {
    const resolved = await grantOrErrorPage(c, token);
    if (resolved instanceof Response) return resolved;
    const framed = resolved.framedOnly === true;

    const segments = decodePath(rawPath);
    if (segments === null) return contentErrorResponse(c, 'not_found', framed);
    if (segments[0] === RESERVED_DIR) {
      return reservedAsset(c, hooks, segments.slice(1).join('/'), resolved);
    }

    const path = segments.join('/');
    const found = await findFile(c.var.deps, resolved.version, path);
    if (found === 'missing') return contentErrorResponse(c, 'not_found', framed);
    if (found === 'directory') {
      // Relative, so it works under `/c/<token>/` and on a content host alike. Encoding the
      // segment again keeps a name like `x:y` from reading as a scheme.
      const location = `${encodeURIComponent(segments.at(-1) ?? '')}/${new URL(c.req.url).search}`;
      return reply(c, 308, { Location: location }, null, framed);
    }
    return serveFile(c, resolved, found, path, hooks);
  });
}

/** `/c/<token>` without its slash, in single-domain mode: 308 to the grant's root once it is good. */
export function redirectToGrantRoot(c: Context<AppEnv>, token: string): Promise<Response> {
  return guarded(c, async () => {
    const resolved = await grantOrErrorPage(c, token);
    if (resolved instanceof Response) return resolved;
    const location = `${token}/${new URL(c.req.url).search}`;
    return reply(c, 308, { Location: location }, null, resolved.framedOnly === true);
  });
}

/**
 * A content error page with the content headers, and the `frame-ancestors` policy when it answers
 * for a `framedOnly` grant; HEAD gets the headers alone.
 */
export function contentErrorResponse(
  c: Context<AppEnv>,
  kind: ContentErrorKind,
  framedOnly = false,
): Response {
  const page = renderContentErrorPage(kind, c.var.deps.config.abuseContact);
  return reply(c, ERROR_STATUS[kind], { 'Content-Type': HTML }, page, framedOnly);
}

/** What an app page may open content as in single-domain mode: a page or a frame. */
const APP_DESTINATIONS = new Set(['document', 'iframe', 'frame']);

/**
 * Whether an app page is loading content as a subresource of its own, in single-domain mode.
 *
 * There, content shares the app's origin, so the app's `script-src 'self'` would also let
 * `<script src="/c/<token>/x.js">`, injected into any app page, run an artifact's JavaScript with
 * the app's session; any member can host such a file. App pages must never load artifact code as
 * a script, a stylesheet, a worker or through `fetch`. Fetch metadata tells these apart: the
 * content's own loads come from its sandboxed, opaque origin and are `cross-site`; the review
 * frame and a raw link opened from the app are `same-origin` with destination `iframe` or
 * `document`; a typed URL is `none`. Any other `same-origin` request can only be an app page
 * using artifact files as its own, and is refused. A request without these headers (an older
 * browser, curl) is served: this is defense in depth behind the app's CSP.
 */
function isAppSubresource(c: Context<AppEnv>): boolean {
  if (c.var.deps.config.isolation.mode !== 'single-domain') return false;
  if (c.req.header('sec-fetch-site') !== 'same-origin') return false;
  const destination = c.req.header('sec-fetch-dest');
  return destination === undefined || !APP_DESTINATIONS.has(destination);
}

/**
 * Refuses an app page's subresource load (403), serves GET and HEAD, answers a CORS preflight
 * (`OPTIONS`), refuses other methods, and turns anything `serve` throws into the content 500
 * page.
 */
async function guarded(c: Context<AppEnv>, serve: () => Promise<Response>): Promise<Response> {
  if (isAppSubresource(c)) return reply(c, 403, {}, null);
  if (c.req.method === 'OPTIONS') return preflight(c);
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    return reply(c, 405, { Allow: ALLOW }, null);
  }
  try {
    return await serve();
  } catch (err) {
    c.var.deps.logger.error(
      {
        err,
        request_id: c.var.requestId,
        method: c.req.method,
        path: loggablePath(c.req.path),
      },
      'A content request failed',
    );
    return contentErrorResponse(c, 'error');
  }
}

/**
 * The answer to a CORS preflight: reading is allowed, with whatever request headers the page
 * asks for (content ignores all but `Range` and the conditional ones, so allowing more grants
 * nothing). It never looks the grant up: the request that follows does, and answers for it.
 */
function preflight(c: Context<AppEnv>): Response {
  const headers: Record<string, string> = {
    Allow: ALLOW,
    'Access-Control-Allow-Methods': 'GET, HEAD',
    Vary: 'Access-Control-Request-Headers',
  };
  const requested = c.req.header('access-control-request-headers')?.trim();
  if (requested !== undefined && HEADER_NAMES.test(requested)) {
    headers['Access-Control-Allow-Headers'] = requested;
  }
  return reply(c, 204, headers, null);
}

/**
 * The grant, or the page that says why it does not answer this request: there is none (404, 410
 * gone, 410 expired), or it is `framedOnly` and this is a top-level load (403), refused before
 * any file is looked up.
 */
async function grantOrErrorPage(
  c: Context<AppEnv>,
  token: string,
): Promise<ResolvedGrant | Response> {
  let resolved: ResolvedGrant;
  try {
    resolved = await resolveGrant(c.var.deps, token);
  } catch (err) {
    if (!(err instanceof AppError)) throw err;
    if (err.status === 404) return contentErrorResponse(c, 'not_found');
    if (err.status === 410) {
      return contentErrorResponse(c, err.details?.expired === true ? 'expired' : 'gone');
    }
    throw err;
  }
  if (resolved.framedOnly === true && isTopLevel(c)) {
    return contentErrorResponse(c, 'framed_only', true);
  }
  return resolved;
}

/**
 * Whether the request loads content as a page of its own rather than inside a frame:
 * `Sec-Fetch-Dest: document`, or no fetch metadata at all (an older browser, curl), which cannot
 * be told apart from one. The content's own loads (images, scripts, `fetch`) and the frames that
 * show it name their destination.
 */
function isTopLevel(c: Context<AppEnv>): boolean {
  const destination = c.req.header('sec-fetch-dest');
  return destination === undefined || destination === 'document';
}

/** Whether the request loads a document into a frame: `Sec-Fetch-Dest: iframe` or `frame`. */
function isFrameLoad(c: Context<AppEnv>): boolean {
  const destination = c.req.header('sec-fetch-dest');
  return destination === 'iframe' || destination === 'frame';
}

/**
 * The segments of the stored path a request path names: each segment percent-decoded, then NFC
 * (stored paths are NFC; macOS sends NFD). Null when no stored path can match: a malformed
 * escape, a `.` or `..` segment, or a segment that decodes to `/`, `\` or NUL, so an encoded
 * slash never joins segments into another path.
 */
function decodePath(rawPath: string): string[] | null {
  const segments: string[] = [];
  for (const raw of rawPath.split('/')) {
    let segment: string;
    try {
      segment = decodeURIComponent(raw).normalize('NFC');
    } catch (error) {
      if (error instanceof URIError) return null;
      throw error;
    }
    if (segment === '.' || segment === '..' || /[/\\\0]/.test(segment)) return null;
    segments.push(segment);
  }
  return segments;
}

/**
 * The file `name` names under `__pinwall/`: one of `hooks.reservedAssets`, else a file of one of
 * `hooks.reservedFolders`, by the folder its first segment names.
 */
function findReservedAsset(hooks: ContentHooks, name: string): ReservedAsset | undefined {
  const assets = hooks.reservedAssets ?? {};
  if (Object.hasOwn(assets, name)) return assets[name];
  const slash = name.indexOf('/');
  if (slash <= 0) return undefined;
  const folders = hooks.reservedFolders ?? {};
  const folder = name.slice(0, slash);
  return Object.hasOwn(folders, folder) ? folders[folder]?.(name.slice(slash + 1)) : undefined;
}

async function reservedAsset(
  c: Context<AppEnv>,
  hooks: ContentHooks,
  name: string,
  resolved: ResolvedGrant,
): Promise<Response> {
  const framedOnly = resolved.framedOnly === true;
  if (name === 'storage.js') {
    const proof = await storageProofForGrant(c.var.deps, resolved);
    const body = renderStorageSdkScript(proof);
    return reply(
      c,
      200,
      {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Content-Length': String(body.length),
        // Never cache a grant-specific handshake proof across grants or reloads.
        'Cache-Control': 'no-store, no-transform',
      },
      body,
      framedOnly,
    );
  }
  const asset = findReservedAsset(hooks, name);
  if (asset === undefined) return contentErrorResponse(c, 'not_found', framedOnly);
  const body = asset.body();
  return reply(
    c,
    200,
    { 'Content-Type': asset.contentType, 'Content-Length': String(body.length) },
    body,
    framedOnly,
  );
}

/**
 * Returns the grant-bound handshake proof only when `resolved` is an authenticated review grant
 * for the current version of an HTML artifact; null for raw, share links, non-HTML or old versions.
 */
async function storageProofForGrant(
  deps: AppDeps,
  resolved: ResolvedGrant,
): Promise<string | null> {
  const { grant, version } = resolved;
  const { secretKey } = deps.config;
  if (
    secretKey === null ||
    grant.mode !== 'review' ||
    grant.user_id === null ||
    grant.share_link_id !== null
  ) {
    return null;
  }
  const artifact = await deps.db.db
    .selectFrom('artifacts')
    .select(['kind', 'current_version_id'])
    .where('id', '=', version.artifact_id)
    .executeTakeFirst();
  if (
    artifact === undefined ||
    artifact.kind !== 'html' ||
    artifact.current_version_id !== version.id
  ) {
    return null;
  }
  return storageHandshakeProof(secretKey, grant.token);
}

/**
 * The file `path` names: `''` is the entry, a path ending in `/` the directory's index. A path
 * that is no file but a directory with an index is `'directory'`, for a redirect. `pageFilePath`
 * in `domain/version-files.ts` finds the file of a comment's page by the same rule, and the two
 * must keep to it together.
 */
async function findFile(
  deps: AppDeps,
  version: VersionRow,
  path: string,
): Promise<VersionFileRow | 'directory' | 'missing'> {
  const filesAt = (paths: string[]) =>
    deps.db.db
      .selectFrom('version_files')
      .selectAll()
      .where('version_id', '=', version.id)
      .where('path', 'in', paths)
      .execute();
  if (path === '') return (await filesAt([version.entry_path]))[0] ?? 'missing';

  const isDirectory = path.endsWith('/');
  const indexes = INDEX_NAMES.map((name) => (isDirectory ? path : `${path}/`) + name);
  const byPath = new Map(
    (await filesAt(isDirectory ? indexes : [path, ...indexes])).map((row) => [row.path, row]),
  );
  const exact = isDirectory ? undefined : byPath.get(path);
  if (exact !== undefined) return exact;
  const index = indexes.map((p) => byPath.get(p)).find((row) => row !== undefined);
  if (index === undefined) return 'missing';
  return isDirectory ? index : 'directory';
}

/**
 * Serves one stored file. Three kinds of response are not the stored bytes, so they take no range
 * and carry an ETag of their own (SHA-256 of the body): a Markdown file as a rendered page (the
 * stored file itself is `?source`); a PDF loaded into a frame, as Pinwall's PDF viewer page (any
 * other load of it, the viewer's own included, gets the stored file); and, in a review grant, an
 * HTML page after `transformReviewHtml`. Only an HTML page of up to `REVIEW_HTML_MAX_BYTES` that
 * fits in `REVIEW_HTML_HELD_BYTES` is transformed; any other file streams from the blob store as
 * stored. `requestPath` is the path the request named; `''` is the grant's root.
 */
async function serveFile(
  c: Context<AppEnv>,
  resolved: ResolvedGrant,
  file: VersionFileRow,
  requestPath: string,
  hooks: ContentHooks,
): Promise<Response> {
  const transform = resolved.grant.mode === 'review' ? hooks.transformReviewHtml : undefined;
  if (isMarkdownType(file.content_type) && !new URL(c.req.url).searchParams.has('source')) {
    return servePage(c, resolved, file, requestPath, { page: 'markdown', transform, held: null });
  }
  if (isPdfType(file.content_type)) {
    // The browser's own PDF viewer never opens in the sandbox content runs in, so a frame gets
    // Pinwall's, in a review grant with the annotator, as a Markdown page. A top-level load (Open
    // raw page), the viewer's own requests for the file, an <embed> and a download get the file.
    if (!isFrameLoad(c)) return serveStored(c, resolved, file, false, VARY_DEST);
    return servePage(c, resolved, file, requestPath, {
      page: 'pdf',
      transform,
      held: null,
      headers: VARY_DEST,
    });
  }
  if (transform !== undefined && isHtmlType(file.content_type)) {
    if (file.size > REVIEW_HTML_MAX_BYTES) return serveStored(c, resolved, file, false);
    const held = c.var.deps.inFlight.take(REVIEW_HTML_HELD, file.size);
    if (held === null) return serveStored(c, resolved, file, true);
    return servePage(c, resolved, file, requestPath, { page: 'html', transform, held });
  }
  return serveStored(c, resolved, file, false);
}

/**
 * A page built in memory: a Markdown file rendered (`markdown`), the viewer page of a PDF (`pdf`,
 * made without reading the file), or an HTML file as stored (`html`), then passed through
 * `transform` when there is one. `held` gives back what the body takes of
 * `REVIEW_HTML_HELD_BYTES` once the response is sent or abandoned, or at once when there is no
 * body to send (HEAD, 304) or the page cannot be built. `headers` go on every answer.
 */
async function servePage(
  c: Context<AppEnv>,
  { grant, version, framedOnly }: ResolvedGrant,
  file: VersionFileRow,
  requestPath: string,
  o: {
    page: 'markdown' | 'pdf' | 'html';
    transform: HtmlTransform | undefined;
    held: (() => void) | null;
    headers?: Readonly<Record<string, string>>;
  },
): Promise<Response> {
  const { deps } = c.var;
  const framed = framedOnly === true;
  const giveBack = o.held ?? (() => {});
  const baseUrl = contentBaseUrl(deps.config, grant.token);
  let body: Buffer;
  try {
    // The page's stylesheet link is relative to the URL it is requested at: the root of the
    // grant for an entry in a folder, the file's own path otherwise.
    const pagePath = requestPath === '' ? (file.path.split('/').at(-1) ?? file.path) : file.path;
    if (o.page === 'pdf') {
      body = Buffer.from(
        renderPdfViewerPage({
          title: file.path.split('/').at(-1) ?? file.path,
          fileUrl: contentUrl(deps.config, grant.token, file.path),
          baseUrl,
        }),
      );
    } else if (o.page === 'markdown' && file.size > MARKDOWN_RENDER_MAX_BYTES) {
      // Never read: a file of up to `PINWALL_MAX_FILE_BYTES`, escaped into a page, would cost
      // several times its size in memory and block the event loop for every request.
      body = Buffer.from(renderMarkdownTooLargePage(pagePath));
    } else {
      const stored = Buffer.concat(await (await deps.blobs.get(file.sha256)).toArray());
      body =
        o.page === 'markdown'
          ? Buffer.from(renderMarkdownPage(utf8.decode(stored), pagePath))
          : stored;
    }
    if (o.transform !== undefined) {
      body = await o.transform(body, { grant, version, path: file.path, baseUrl });
    }
  } catch (error) {
    giveBack();
    throw error;
  }
  const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
  if (noneMatch(c.req.header('if-none-match'), etag)) {
    giveBack();
    return reply(c, 304, { ETag: etag, ...o.headers }, null, framed);
  }
  const headers = {
    'Content-Type': o.page === 'html' ? file.content_type : HTML,
    'Content-Length': String(body.length),
    ETag: etag,
    ...o.headers,
  };
  if (o.held === null || c.req.method === 'HEAD') {
    giveBack();
    return reply(c, 200, headers, body, framed);
  }
  return reply(c, 200, headers, heldBody(body, o.held, c.req.raw.signal), framed);
}

/**
 * `body` as a stream of slices, which calls `giveBack` once it has been read to its end or
 * cancelled, or once `aborted` fires (the client went away, perhaps before the server began to
 * send it, when nothing reads or cancels the stream), so the memory it holds is counted until
 * then. `giveBack` must be safe to call more than once.
 */
function heldBody(
  body: Buffer,
  giveBack: () => void,
  aborted: AbortSignal,
): ReadableStream<Uint8Array> {
  if (aborted.aborted) giveBack();
  else aborted.addEventListener('abort', giveBack, { once: true });
  let at = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (at >= body.length) {
        controller.close();
        giveBack();
        return;
      }
      controller.enqueue(body.subarray(at, at + SLICE_BYTES));
      at += SLICE_BYTES;
    },
    cancel() {
      giveBack();
    },
  });
}

/**
 * Serves a file's bytes as stored, streamed from the blob store: whole, or the one range asked
 * for, with the blob's SHA-256 as its ETag. `noStore` keeps a browser from caching a review page
 * served without the annotator only because the memory for it was taken (`REVIEW_HTML_HELD_BYTES`).
 * `extra` headers go on every answer.
 */
async function serveStored(
  c: Context<AppEnv>,
  { framedOnly }: ResolvedGrant,
  file: VersionFileRow,
  noStore: boolean,
  extra: Readonly<Record<string, string>> = {},
): Promise<Response> {
  const { deps } = c.var;
  const framed = framedOnly === true;
  const etag = `"${file.sha256}"`;
  const cache: Record<string, string> = {
    ...extra,
    ...(noStore ? { 'Cache-Control': 'no-store, no-transform' } : {}),
  };
  if (noneMatch(c.req.header('if-none-match'), etag)) {
    return reply(c, 304, { ETag: etag, ...cache }, null, framed);
  }
  const ifRange = c.req.header('if-range');
  const range =
    ifRange === undefined || ifRange.trim() === etag
      ? parseRange(c.req.header('range'), file.size)
      : null;
  if (range === 'unsatisfiable') {
    return reply(c, 416, { 'Content-Range': `bytes */${file.size}`, ...extra }, null, framed);
  }

  const headers: Record<string, string> = {
    'Content-Type': file.content_type,
    ETag: etag,
    'Accept-Ranges': 'bytes',
    ...cache,
  };
  if (range !== null) {
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${file.size}`;
    headers['Content-Length'] = String(range.end - range.start + 1);
  } else {
    headers['Content-Length'] = String(file.size);
  }
  const status = range === null ? 200 : 206;
  // HEAD never opens the blob: an unread stream would hold its file or connection.
  if (c.req.method === 'HEAD') return reply(c, status, headers, null, framed);
  const stream = await deps.blobs.get(file.sha256, range ?? undefined);
  const body = Readable.toWeb(stream) as ReadableStream<Uint8Array>;
  return reply(c, status, headers, body, framed);
}

/**
 * The one byte range `header` asks for within `size` bytes (RFC 9110 §14): `a-b`, `a-` or `-n`.
 * Null serves the whole file: no header, another unit, a malformed or invalid range, several
 * ranges, or an empty file. `'unsatisfiable'` when the range starts at or past the end.
 */
function parseRange(
  header: string | undefined,
  size: number,
): { start: number; end: number } | 'unsatisfiable' | null {
  if (header === undefined || size === 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (match === null) return null;
  const [, first = '', last = ''] = match;
  if (first === '') {
    if (last === '') return null;
    const suffix = Number(last);
    if (suffix === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (last !== '' && Number(last) < start) return null;
  if (start >= size) return 'unsatisfiable';
  return { start, end: last === '' ? size - 1 : Math.min(Number(last), size - 1) };
}

/** Whether `If-None-Match` names `etag`, compared weakly (RFC 9110 §13.1.2), or is `*`. */
export function noneMatch(header: string | undefined, etag: string): boolean {
  if (header === undefined) return false;
  if (header.trim() === '*') return true;
  return header.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
}

/**
 * A response with the content headers (`framedOnly` for an answer about a framed-only grant), plus
 * `headers`. A HEAD request gets no body.
 */
function reply(
  c: Context<AppEnv>,
  status: number,
  headers: Record<string, string>,
  body: string | Uint8Array | ReadableStream<Uint8Array> | null,
  framedOnly = false,
): Response {
  return new Response(c.req.method === 'HEAD' ? null : body, {
    status,
    headers: { ...contentHeaders(c.var.deps.config, status, framedOnly), ...headers },
  });
}
