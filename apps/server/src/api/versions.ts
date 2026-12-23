import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import {
  ErrorBody,
  PublishWarning,
  RestoreRequest,
  VersionCleanupExecuteRequest,
  VersionCleanupExecuteResult,
  VersionCleanupPreview,
  VersionCleanupPreviewRequest,
  type VersionFile,
  VersionFileList,
  VersionList,
  type VersionPublisher,
  VersionSummary,
} from '@pinwall/shared';
import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.ts';
import { authOf, requireAuth } from '../auth/guards.ts';
import { perUser, RATE_RULES } from '../auth/rate-limits.ts';
import type { VersionFileRow, VersionRow } from '../db/schema.ts';
import { getArtifact } from '../domain/artifacts.ts';
import { deleteVersion } from '../domain/deletion.ts';
import { scopeOf } from '../domain/spaces.ts';
import {
  executeVersionCleanup,
  type PreviewCleanupInput,
  previewVersionCleanup,
} from '../domain/version-cleanup.ts';
import {
  getPublishers,
  getVersionByNumber,
  listVersionFiles,
  listVersions,
  publisherOf,
  restoreVersion,
} from '../domain/versions.ts';
import { badRequest } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { jsonBodyLimit } from './body-limit.ts';
import { IdParam, ListQuery, VersionNumber } from './pagination.ts';

const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorBody } },
});

const security: Record<string, string[]>[] = [{ session: [] }, { bearer: [] }];
const authErrors = {
  401: error('Not signed in'),
  403: error('A cross-site request with the session cookie (`forbidden`)'),
};
const missing = {
  404: error('The artifact or the version does not exist (`not_found`)'),
  410: error('The artifact or the version was deleted (`gone`)'),
};

const VersionParams = IdParam.extend({ n: VersionNumber });

const listRoute = createRoute({
  method: 'get',
  path: '/artifacts/{id}/versions',
  tags: ['versions'],
  summary: 'List the versions of an artifact',
  description: 'Newest first. Numbers deleted versions used are not reused, so gaps are possible.',
  middleware: [requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { params: IdParam, query: ListQuery },
  responses: {
    200: {
      description: 'A page of versions',
      content: { 'application/json': { schema: VersionList } },
    },
    400: error('A bad `limit` or `cursor`'),
    ...authErrors,
    ...missing,
  },
});

const getRoute = createRoute({
  method: 'get',
  path: '/artifacts/{id}/versions/{n}',
  tags: ['versions'],
  summary: 'Read one version',
  middleware: [requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { params: VersionParams },
  responses: {
    200: {
      description: 'The version',
      content: { 'application/json': { schema: VersionSummary } },
    },
    400: error('`n` is not a positive integer'),
    ...authErrors,
    ...missing,
  },
});

const filesRoute = createRoute({
  method: 'get',
  path: '/artifacts/{id}/versions/{n}/files',
  tags: ['versions'],
  summary: 'List the files of a version',
  description: 'In path order. `content_type` is what the file is served as.',
  middleware: [requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { params: VersionParams, query: ListQuery },
  responses: {
    200: {
      description: 'A page of files',
      content: { 'application/json': { schema: VersionFileList } },
    },
    400: error('A bad `n`, `limit` or `cursor`'),
    ...authErrors,
    ...missing,
  },
});

const restoreRoute = createRoute({
  method: 'post',
  path: '/artifacts/{id}/versions/{n}/restore',
  tags: ['versions'],
  summary: 'Restore an older version',
  description:
    'Copies version `n` into a new version on top of the current one, so history is kept. `expected_version_id` names the current version the caller saw; if a newer one exists the request fails with `version_conflict`. Counts toward the limit of 60 publishes per user per 10 minutes, shared by every way to publish.',
  middleware: [
    requireAuth,
    perUser(RATE_RULES.publish),
    jsonBodyLimit,
  ] as MiddlewareHandler<AppEnv>[],
  security,
  request: {
    params: VersionParams,
    body: { required: true, content: { 'application/json': { schema: RestoreRequest } } },
  },
  responses: {
    201: {
      description: 'The new version',
      content: { 'application/json': { schema: VersionSummary } },
    },
    400: error('Invalid fields'),
    ...authErrors,
    ...missing,
    409: error('The artifact has a newer version than `expected_version_id` (`version_conflict`)'),
    408: error('The restore ran past the deadline of a publish (`request_timeout`)'),
    413: error('The copy, counted in full, does not fit in the space it fills (`quota_exceeded`)'),
    429: error(
      'Over the limit shared by every way to publish, or with 2 of your publishes, or 4 on the server, already in progress (`rate_limited`, with `Retry-After`). An admin is held to their own 2 only.',
    ),
  },
});

const deleteRoute = createRoute({
  method: 'delete',
  path: '/artifacts/{id}/versions/{n}',
  tags: ['versions'],
  summary: 'Delete a version',
  description:
    "Deletes version `n` for good, with the comment threads written on it and its share links. Its links answer 410 from then on, and its number is never given again. If it was the current version, the newest remaining one becomes current; deleting the only version deletes the artifact. Files no remaining version uses are removed from storage at once, or shortly after a backup that is running ends; backups made before still hold them. Only an admin or the artifact's publisher can delete it; in personal mode, the project's owner or the editor who published the version (and, for the only version, the artifact).",
  middleware: [requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { params: VersionParams },
  responses: {
    204: { description: 'Deleted' },
    400: error('`n` is not a positive integer'),
    401: error('Not signed in'),
    403: error(
      "Neither an admin nor the artifact's publisher (in personal mode, neither the project's owner nor the editor who published the version, and for the only version the artifact, with `details.reason` `role`), or a cross-site request with the session cookie (`forbidden`)",
    ),
    ...missing,
  },
});

const cleanupPreviewRoute = createRoute({
  method: 'post',
  path: '/artifacts/{id}/versions/cleanup-preview',
  tags: ['versions'],
  summary: 'Preview deleting historical versions',
  description:
    'Read-only preview of deleting explicit historical version numbers or keeping the newest `keep_recent` surviving versions. Returns the exact targets, protected versions and reasons, quota and unique blob sizes, comment and pinned share-link counts, and a `confirmation_token` bound to this state.',
  middleware: [requireAuth, jsonBodyLimit] as MiddlewareHandler<AppEnv>[],
  security,
  request: {
    params: IdParam,
    body: {
      required: true,
      content: { 'application/json': { schema: VersionCleanupPreviewRequest } },
    },
  },
  responses: {
    200: {
      description: 'The read-only cleanup preview',
      content: { 'application/json': { schema: VersionCleanupPreview } },
    },
    400: error('Invalid preview parameters'),
    ...authErrors,
    ...missing,
  },
});

const bulkDeleteRoute = createRoute({
  method: 'post',
  path: '/artifacts/{id}/versions/bulk-delete',
  tags: ['versions'],
  summary: 'Delete a previewed batch of historical versions',
  description:
    'Atomically deletes historical versions previously returned by `cleanup-preview`. Never deletes the current or last remaining version, checks per-version permissions across the entire batch before deleting anything, and fails with `conflict` if versions, comments, share links or flags changed since the preview.',
  middleware: [requireAuth, jsonBodyLimit] as MiddlewareHandler<AppEnv>[],
  security,
  request: {
    params: IdParam,
    body: {
      required: true,
      content: { 'application/json': { schema: VersionCleanupExecuteRequest } },
    },
  },
  responses: {
    200: {
      description: 'What was deleted',
      content: { 'application/json': { schema: VersionCleanupExecuteResult } },
    },
    400: error('Invalid batch parameters'),
    401: error('Not signed in'),
    403: error('Not allowed to delete one or more targeted versions (`forbidden`)'),
    409: error('The preview is stale or a protected version would be deleted (`conflict`)'),
    ...missing,
  },
});

const WarningsMeta = z.object({ warnings: z.array(PublishWarning) });

/** The publish warnings kept in a version's `meta`; none when it has none or is unreadable. */
function warningsOf(meta: string): VersionSummary['warnings'] {
  try {
    const parsed = WarningsMeta.safeParse(JSON.parse(meta));
    return parsed.success ? parsed.data.warnings : [];
  } catch {
    return [];
  }
}

/**
 * A version as the API shows it; `currentVersionId` is the artifact's current version, and
 * `publishers` holds who published it (`getPublishers`).
 */
export function toVersionSummary(
  row: VersionRow,
  currentVersionId: string | null,
  publishers: ReadonlyMap<string, VersionPublisher>,
): VersionSummary {
  return {
    id: row.id,
    number: row.number,
    title: row.title,
    entry_path: row.entry_path,
    theme_color: row.theme_color,
    has_thumbnail: row.thumbnail_path !== null,
    file_count: row.file_count,
    total_bytes: row.total_bytes,
    message: row.message,
    source: row.source,
    restored_from_version_id: row.restored_from_version_id,
    warnings: warningsOf(row.meta),
    created_by: row.created_by,
    publisher: publisherOf(publishers, row),
    created_at: row.created_at,
    is_current: row.id === currentVersionId,
  };
}

function toVersionFile(row: VersionFileRow): VersionFile {
  return {
    path: row.path,
    size: row.size,
    content_type: row.content_type,
    sha256: row.sha256,
  };
}

const noStore = { 'Cache-Control': 'no-store' };

export function registerVersionRoutes(api: OpenAPIHono<AppEnv>): void {
  api.openapi(listRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { limit, cursor } = c.req.valid('query');
    const { items, nextCursor, currentVersionId } = await listVersions(c.var.deps, scopeOf(c), id, {
      limit,
      cursor: cursor ?? null,
    });
    const publishers = await getPublishers(c.var.deps.db.db, items);
    return c.json(
      {
        items: items.map((row) => toVersionSummary(row, currentVersionId, publishers)),
        next_cursor: nextCursor,
      },
      200,
      noStore,
    );
  });

  api.openapi(getRoute, async (c) => {
    const { deps } = c.var;
    const { id, n } = c.req.valid('param');
    const artifact = await getArtifact(deps.db.db, scopeOf(c), id, deps.clock.now());
    const version = await getVersionByNumber(deps.db.db, artifact, n);
    const publishers = await getPublishers(deps.db.db, [version]);
    return c.json(toVersionSummary(version, artifact.current_version_id, publishers), 200, noStore);
  });

  api.openapi(filesRoute, async (c) => {
    const { deps } = c.var;
    const { id, n } = c.req.valid('param');
    const { limit, cursor } = c.req.valid('query');
    const artifact = await getArtifact(deps.db.db, scopeOf(c), id, deps.clock.now());
    const version = await getVersionByNumber(deps.db.db, artifact, n);
    const { items, nextCursor } = await listVersionFiles(deps, version.id, {
      limit,
      cursor: cursor ?? null,
    });
    return c.json({ items: items.map(toVersionFile), next_cursor: nextCursor }, 200, noStore);
  });

  api.openapi(restoreRoute, async (c) => {
    const { id, n } = c.req.valid('param');
    const { expected_version_id } = c.req.valid('json');
    const { version } = await restoreVersion(
      c.var.deps,
      authOf(c).user,
      id,
      n,
      expected_version_id,
    );
    const publishers = await getPublishers(c.var.deps.db.db, [version]);
    return c.json(toVersionSummary(version, version.id, publishers), 201, noStore);
  });

  api.openapi(deleteRoute, async (c) => {
    const { id, n } = c.req.valid('param');
    await deleteVersion(c.var.deps, authOf(c), id, n);
    return c.body(null, 204);
  });

  api.openapi(cleanupPreviewRoute, async (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    let input: PreviewCleanupInput;
    if (body.numbers !== undefined) {
      input = {
        mode: 'versions',
        numbers: body.numbers,
        allowOpenComments: body.allow_open_comments,
        allowPinnedShares: body.allow_pinned_shares,
      };
    } else if (body.keep_recent !== undefined) {
      input = {
        mode: 'keep_recent',
        keepRecent: body.keep_recent,
        allowOpenComments: body.allow_open_comments,
        allowPinnedShares: body.allow_pinned_shares,
        limit: body.limit,
        cursor: body.cursor ?? null,
      };
    } else {
      // Unreachable after `VersionCleanupPreviewRequest.superRefine`; reject explicitly instead of
      // falling back to a default `keep_recent` that could target unintended versions.
      throw badRequest(t('version.cleanup.badNumbers'), { field: 'numbers' });
    }
    const preview = await previewVersionCleanup(c.var.deps, authOf(c), id, input);
    return c.json(preview, 200, noStore);
  });

  api.openapi(bulkDeleteRoute, async (c) => {
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const result = await executeVersionCleanup(c.var.deps, authOf(c), id, {
      numbers: body.numbers,
      allowOpenComments: body.allow_open_comments,
      allowPinnedShares: body.allow_pinned_shares,
      confirmationToken: body.confirmation_token,
    });
    return c.json(result, 200, noStore);
  });
}
