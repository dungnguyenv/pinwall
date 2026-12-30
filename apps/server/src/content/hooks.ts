import type { ContentGrantRow, VersionRow } from '../db/schema.ts';
import { annotatorAsset } from './annotator-asset.ts';
import { injectAnnotator } from './annotator-inject.ts';
import { markdownCss } from './markdown-css.ts';
import { pdfViewerAsset } from './pdf-assets.ts';

const markdownCssBytes = Buffer.from(markdownCss);

/**
 * Rewrites an HTML file of a review grant before it is served. `path` is the stored path of the
 * file and `baseUrl` the grant's base URL in the current isolation mode. `mcpKey` is the page's
 * MCP port key (`mcpKeyFor`) when it may call MCP tools: the feature is on, the grant is a
 * signed-in person's (not a share link's) and the version declares tools; else null. Raw grants
 * never pass through it.
 */
export type HtmlTransform = (
  html: Buffer,
  ctx: {
    grant: ContentGrantRow;
    version: VersionRow;
    path: string;
    baseUrl: string;
    mcpKey: string | null;
  },
) => Buffer | Promise<Buffer>;

/** A file Pinwall serves inside every grant, under `__pinwall/`. */
export interface ReservedAsset {
  contentType: string;
  body(): Buffer;
}

/** The seams of the content router that later work fills. */
export interface ContentHooks {
  transformReviewHtml?: HtmlTransform;
  /** Keyed by the path under `__pinwall/`, e.g. `markdown.css`. */
  reservedAssets?: Record<string, ReservedAsset>;
  /**
   * Folders of files under `__pinwall/`, keyed by the folder's name: each finds the file at a
   * path inside it, or nothing. `pdf` answers `__pinwall/pdf/viewer.mjs` for `viewer.mjs`.
   */
  reservedFolders?: Record<string, (path: string) => ReservedAsset | undefined>;
}

/**
 * The hooks `buildApp` mounts: the stylesheet of rendered Markdown pages, the annotator script and
 * the PDF viewer's folder under `__pinwall/`, and the annotator tag spliced into review grants'
 * HTML pages.
 */
export const contentHooks: ContentHooks = {
  transformReviewHtml: injectAnnotator,
  reservedAssets: {
    'markdown.css': { contentType: 'text/css; charset=utf-8', body: () => markdownCssBytes },
    'annotator.js': annotatorAsset,
  },
  reservedFolders: { pdf: pdfViewerAsset },
};
