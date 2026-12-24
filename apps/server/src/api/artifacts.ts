import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import {
  ArtifactList,
  ArtifactSummary,
  ErrorBody,
  type ExternalActionView,
  isWebhookAction,
  UpdateArtifactRequest,
} from '@pinwall/shared';
import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.ts';
import { authOf, requireAuth } from '../auth/guards.ts';
import type { ArtifactRow } from '../db/schema.ts';
import type { AppDeps } from '../deps.ts';
import { updateArtifact } from '../domain/artifact-edit.ts';
import {
  getArtifact,
  getTagsByArtifact,
  listArtifacts,
  listRecent,
  RECENT_MAX,
  SEARCH_MAX_CHARS,
} from '../domain/artifacts.ts';
import { countOpenThreads } from '../domain/comments.ts';
import { deleteArtifact } from '../domain/deletion.ts';
import { parseExternalAction, parseExternalLinks } from '../domain/external-action.ts';
import { getFolderNames } from '../domain/folders.ts';
import { countActiveShareLinks } from '../domain/shares.ts';
import { can, type ProjectRole, rolesIn, type Scope, scopeOf, seesAll } from '../domain/spaces.ts';
import { getPublishers, getVersionsById } from '../domain/versions.ts';
import { publicUrl } from '../http/public-url.ts';
import { webhooksInScope } from '../webhooks/scope.ts';
import { jsonBodyLimit } from './body-limit.ts';
import { IdParam, ListQuery } from './pagination.ts';
import { toVersionSummary } from './versions.ts';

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
  404: error('The artifact does not exist (`not_found`)'),
  410: error('The artifact was deleted (`gone`)'),
};

const ArtifactListQuery = ListQuery.extend({
  project_id: z.string().min(1).max(100).optional(),
  folder_id: z.string().min(1).max(100).optional(),
  tag: z.string().min(1).max(200).optional(),
  q: z.string().max(SEARCH_MAX_CHARS).optional(),
});

const RecentQuery = z.object({
  limit: z.coerce.number().int().min(1).max(RECENT_MAX).default(RECENT_MAX),
});

const listRoute = createRoute({
  method: 'get',
  path: '/artifacts',
  tags: ['artifacts'],
  summary: 'List or search artifacts',
  description: `Without \`q\`, the latest updated first. With \`q\`, the best match first: the words of \`q\` (at most 32; letters and digits, accents and case ignored) must each start a word in the name, the tags or the current version's text. Only the best 1,000 matches can be paged. \`tag\` keeps the artifacts with that tag. \`folder_id\` keeps those in that folder, and \`folder_id=none\` those in no folder, at the top of their projects; a folder that does not exist or that you cannot see lists nothing. Artifacts of archived projects are left out unless \`project_id\` names that project.`,
  middleware: [requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { query: ArtifactListQuery },
  responses: {
    200: {
      description: 'A page of artifacts',
      content: { 'application/json': { schema: ArtifactList } },
    },
    400: error(
      `A bad \`limit\`, \`cursor\` or \`tag\`, or a \`q\` over ${SEARCH_MAX_CHARS} characters`,
    ),
    ...authErrors,
    404: error('`project_id` names no project (`not_found`)'),
  },
});

const recentRoute = createRoute({
  method: 'get',
  path: '/artifacts/recent',
  tags: ['artifacts'],
  summary: 'The artifacts you opened last',
  description: `Your own views, the latest first, at most ${RECENT_MAX}. There is no next page.`,
  middleware: [requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { query: RecentQuery },
  responses: {
    200: {
      description: 'The recent artifacts',
      content: { 'application/json': { schema: ArtifactList } },
    },
    400: error('A bad `limit`'),
    ...authErrors,
  },
});

const getRoute = createRoute({
  method: 'get',
  path: '/artifacts/{id}',
  tags: ['artifacts'],
  summary: 'Read an artifact',
  middleware: [requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { params: IdParam },
  responses: {
    200: {
      description: 'The artifact and its current version',
      content: { 'application/json': { schema: ArtifactSummary } },
    },
    ...authErrors,
    ...missing,
  },
});

const patchRoute = createRoute({
  method: 'patch',
  path: '/artifacts/{id}',
  tags: ['artifacts'],
  summary: 'Update artifact details',
  description:
    "Only the fields given change, together or not at all. `tags` replaces the whole set; tags are lowercased and trimmed, with at most 20 of 1 to 40 characters. `project_id` moves the artifact to another project, which must not be archived; without `folder_id` it lands at the top of that project. `folder_id` puts the artifact in a folder of its project (of the new one, with `project_id`), and `null` takes it out, to the top of the project. `external_action` sets the review button: a label with either an HTTP(S) `url` or the `webhook` name of a webhook this Pinwall is configured with, which in personal mode must also be one the project owner may use (400 otherwise); `null` removes it; the `available` of a webhook action, as an artifact lists it, is read-only: it may be sent back and is ignored. `external_links` replaces the whole list of links shown beside that button, at most 10, each a label with an HTTP(S) `url`; `[]` removes them all. Neither of the two changes the other. These fields are editable by anyone signed in in team mode; in personal mode, by the project's owner or the editor who published the artifact.",
  middleware: [requireAuth, jsonBodyLimit] as MiddlewareHandler<AppEnv>[],
  security,
  request: {
    params: IdParam,
    body: { required: true, content: { 'application/json': { schema: UpdateArtifactRequest } } },
  },
  responses: {
    200: {
      description: 'The artifact',
      content: { 'application/json': { schema: ArtifactSummary } },
    },
    400: error(
      'Invalid fields or tags, or an `external_action` webhook that is not configured or not available for the project (`bad_request`, `details.field` `external_action`)',
    ),
    ...authErrors,
    403: error(
      'In personal mode, a role that may not change the artifact or publish into the project (`forbidden`, `details.reason` `role`), a project with another owner (`details.reason` `other_space`), or a cross-site request with the session cookie (`forbidden`)',
    ),
    404: error(
      'The artifact or the project does not exist (`not_found`), or `folder_id` names no folder of the project (`not_found`, `details.field` `folder_id`)',
    ),
    409: error('The project is archived (`conflict`)'),
    410: error('The artifact was deleted (`gone`)'),
  },
});

const deleteRoute = createRoute({
  method: 'delete',
  path: '/artifacts/{id}',
  tags: ['artifacts'],
  summary: 'Delete an artifact',
  description:
    "Deletes the artifact for good, with every version, comment thread and share link. Its links answer 410 from then on. Files no other artifact uses are removed from storage at once, or shortly after a backup that is running ends; backups made before still hold them. Only an admin or the artifact's publisher can delete it; in personal mode, the project's owner or the editor who published it.",
  middleware: [requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { params: IdParam },
  responses: {
    204: { description: 'Deleted' },
    401: error('Not signed in'),
    403: error(
      "Neither an admin nor the artifact's publisher (in personal mode, neither the project's owner nor the editor who published it, with `details.reason` `role`), or a cross-site request with the session cookie (`forbidden`)",
    ),
    ...missing,
  },
});

/**
 * Artifacts as the API shows them, with their tags, current versions, open thread counts and
 * active share link counts and folders loaded for all rows at once, so a page costs the same few queries
 * whatever its size. The rows come from lookups in the viewer's scope, so the counts, which count
 * inside each artifact, need no scope of their own. In personal mode each also says whether the
 * viewer may change it (`can_manage`), from their roles in the rows' projects, read in one query.
 */
export async function toArtifactSummary(
  deps: AppDeps,
  scope: Scope,
  rows: readonly ArtifactRow[],
): Promise<ArtifactSummary[]> {
  const { db } = deps.db;
  const ids = rows.map((row) => row.id);
  const personalViewer = !seesAll(scope) && scope.kind === 'viewer' ? scope.user.id : null;
  const [tags, versions, openThreads, shareLinks, roles, folders, webhooks] = await Promise.all([
    getTagsByArtifact(db, ids),
    getVersionsById(
      db,
      rows.flatMap((row) => row.current_version_id ?? []),
    ),
    countOpenThreads(db, ids),
    countActiveShareLinks(db, ids, deps.clock.now()),
    personalViewer === null
      ? new Map<string, ProjectRole>()
      : rolesIn(db, scope, [...new Set(rows.map((row) => row.project_id))]),
    getFolderNames(
      db,
      rows.flatMap((row) => row.folder_id ?? []),
    ),
    webhookNamesByProject(deps, rows),
  ]);
  const publishers = await getPublishers(db, versions.values());
  /** Personal mode only: whether the viewer may rename, retag or delete the artifact. */
  const manage = (row: ArtifactRow) => {
    if (personalViewer === null) return {};
    const role = roles.get(row.project_id);
    const allowed =
      role !== undefined &&
      can(role, 'editArtifact', { publishedBy: row.created_by, userId: personalViewer });
    return { can_manage: allowed };
  };
  return rows.map((row) => {
    const current =
      row.current_version_id === null ? undefined : versions.get(row.current_version_id);
    const externalAction = readExternalAction(row.external_action, webhooks.get(row.project_id));
    const externalLinks = parseExternalLinks(row.external_links);
    return {
      id: row.id,
      project_id: row.project_id,
      name: row.name,
      kind: row.kind,
      tags: tags.get(row.id) ?? [],
      current_version:
        current === undefined
          ? null
          : toVersionSummary(current, row.current_version_id, publishers),
      latest_number: row.latest_number,
      open_thread_count: openThreads.get(row.id) ?? 0,
      share_link_count: shareLinks.get(row.id) ?? 0,
      created_by: row.created_by,
      created_at: row.created_at,
      updated_at: row.updated_at,
      folder: row.folder_id === null ? null : (folders.get(row.folder_id) ?? null),
      ...(externalAction === undefined ? {} : { external_action: externalAction }),
      ...(externalLinks.length === 0 ? {} : { external_links: externalLinks }),
      links: {
        review: publicUrl(deps.config, `/a/${row.id}`),
        raw: publicUrl(deps.config, `/a/${row.id}/raw`),
      },
      ...manage(row),
    };
  });
}

/**
 * The names of the webhooks usable now on each project that has a webhook action in `rows`, one
 * lookup per project however many artifacts it holds. Projects without a webhook action are left
 * out, and when there can be no webhook nothing is read.
 */
async function webhookNamesByProject(
  deps: AppDeps,
  rows: readonly ArtifactRow[],
): Promise<Map<string, ReadonlySet<string>>> {
  const names = new Map<string, ReadonlySet<string>>();
  const { webhooks, projectWebhookHosts } = deps.config;
  if (webhooks.length === 0 && projectWebhookHosts.length === 0) return names;
  const projects = new Set(
    rows.flatMap((row) => {
      const action = parseExternalAction(row.external_action);
      return action !== undefined && isWebhookAction(action) ? row.project_id : [];
    }),
  );
  await Promise.all(
    [...projects].map(async (projectId) => {
      const inScope = await webhooksInScope(deps, deps.db.db, projectId);
      names.set(projectId, new Set(inScope.map((webhook) => webhook.name)));
    }),
  );
  return names;
}

/** The stored action as the summary shows it; a webhook is `available` when `usable` has it. */
function readExternalAction(
  value: string | null,
  usable: ReadonlySet<string> | undefined,
): ExternalActionView | undefined {
  const action = parseExternalAction(value);
  if (action === undefined) return undefined;
  return isWebhookAction(action)
    ? { ...action, available: usable?.has(action.webhook) ?? false }
    : action;
}

async function summarize(deps: AppDeps, scope: Scope, row: ArtifactRow): Promise<ArtifactSummary> {
  const [summary] = await toArtifactSummary(deps, scope, [row]);
  if (summary === undefined) throw new Error(`no summary for artifact ${row.id}`);
  return summary;
}

const noStore = { 'Cache-Control': 'no-store' };

export function registerArtifactRoutes(api: OpenAPIHono<AppEnv>): void {
  api.openapi(listRoute, async (c) => {
    const { deps } = c.var;
    const scope = scopeOf(c);
    const { project_id, folder_id, tag, q, limit, cursor } = c.req.valid('query');
    const { items, nextCursor } = await listArtifacts(deps, scope, {
      ...(project_id === undefined ? {} : { projectId: project_id }),
      ...(folder_id === undefined ? {} : { folderId: folder_id }),
      ...(tag === undefined ? {} : { tag }),
      ...(q === undefined ? {} : { q }),
      limit,
      cursor: cursor ?? null,
    });
    return c.json(
      { items: await toArtifactSummary(deps, scope, items), next_cursor: nextCursor },
      200,
      noStore,
    );
  });

  // Registered before `/artifacts/{id}`, which would take "recent" for an id.
  api.openapi(recentRoute, async (c) => {
    const { deps } = c.var;
    const scope = scopeOf(c);
    const { limit } = c.req.valid('query');
    const rows = await listRecent(deps, scope, limit);
    const items = await toArtifactSummary(deps, scope, rows);
    return c.json({ items, next_cursor: null }, 200, noStore);
  });

  api.openapi(getRoute, async (c) => {
    const { deps } = c.var;
    const scope = scopeOf(c);
    const { id } = c.req.valid('param');
    const row = await getArtifact(deps.db.db, scope, id, deps.clock.now());
    return c.json(await summarize(deps, scope, row), 200, noStore);
  });

  api.openapi(patchRoute, async (c) => {
    const { deps } = c.var;
    const scope = scopeOf(c);
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');
    const row = await updateArtifact(deps, scope, id, {
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.project_id === undefined ? {} : { projectId: body.project_id }),
      ...(body.tags === undefined ? {} : { tags: body.tags }),
      ...(body.folder_id === undefined ? {} : { folderId: body.folder_id }),
      ...(body.external_action === undefined ? {} : { externalAction: body.external_action }),
      ...(body.external_links === undefined ? {} : { externalLinks: body.external_links }),
    });
    return c.json(await summarize(deps, scope, row), 200, noStore);
  });

  api.openapi(deleteRoute, async (c) => {
    await deleteArtifact(c.var.deps, authOf(c), c.req.valid('param').id);
    return c.body(null, 204);
  });
}
