import { createHash } from 'node:crypto';
import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import {
  ErrorBody,
  PublishResult,
  SaveDocumentRequest,
  VersionDocument,
  VersionDocumentQuery,
} from '@pinwall/shared';
import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from '../app.ts';
import { authOf, requireAuth } from '../auth/guards.ts';
import { perUser, RATE_RULES } from '../auth/rate-limits.ts';
import { scopeOf } from '../domain/spaces.ts';
import { markdownFileOf, notText, readText, versionFor } from '../domain/version-files.ts';
import { checkTarget, versionConflict } from '../domain/versions.ts';
import { badRequest } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { ingestEdit } from '../publish/ingest.ts';
import { limitExceeded } from '../publish/limits.ts';
import { inReadSlot } from '../publish/read-slots.ts';
import { toPublishResult } from '../publish/sessions.ts';
import { IdParam, VersionNumber } from './pagination.ts';
import { inlineBodyLimit, messageOf } from './publish.ts';

const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorBody } },
});

const security: Record<string, string[]>[] = [{ session: [] }, { bearer: [] }];

const readRoute = createRoute({
  method: 'get',
  path: '/artifacts/{id}/versions/{n}/document',
  tags: ['versions'],
  summary: 'Read a Markdown file of a version as text',
  description:
    '`path` defaults to the entry page. `content` is the file as stored, with its line endings and a leading byte order mark, so it can be saved back byte for byte. It comes from the artifact and is untrusted.',
  middleware: [requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { params: IdParam.extend({ n: VersionNumber }), query: VersionDocumentQuery },
  responses: {
    200: {
      description: 'The document',
      content: { 'application/json': { schema: VersionDocument } },
    },
    400: error(
      'A bad `n` or `path`, or a file that cannot be edited as text (`details.reason`): `not_markdown`, `not_text` when it is not valid UTF-8 text or holds a NUL, or `too_large` over 5,000,000 bytes',
    ),
    401: error('Not signed in'),
    404: error(
      'The artifact or the version does not exist, or the version has no such file (`not_found`, for the file with `details.reason` `no_file`)',
    ),
    410: error('The artifact or the version was deleted (`gone`)'),
    429: error(
      'With 2 of your reads of whole files, or 4 on the server, already in progress (`rate_limited`, with `Retry-After`). An admin is held to their own 2 only.',
    ),
  },
});

const saveRoute = createRoute({
  method: 'post',
  path: '/artifacts/{id}/document',
  tags: ['publishing'],
  summary: 'Save a Markdown file as a new version',
  description:
    'Replaces one Markdown file of the current version, the entry page unless `path` names another, and keeps every other file. `expected_version_id` names the current version the caller saw; if a newer one exists the request fails with `version_conflict`. `content` is stored as sent, up to `PINWALL_MAX_INLINE_BYTES` of UTF-8. The version records the file as edited on the server, so an agent is not let publish an older copy over it unawares. Counts toward the limit of 60 publishes per user per 10 minutes, shared by every way to publish.',
  middleware: [
    requireAuth,
    perUser(RATE_RULES.publish),
    inlineBodyLimit,
  ] as MiddlewareHandler<AppEnv>[],
  security,
  request: {
    params: IdParam,
    body: { required: true, content: { 'application/json': { schema: SaveDocumentRequest } } },
  },
  responses: {
    201: {
      description: 'The new version',
      content: { 'application/json': { schema: PublishResult } },
    },
    400: error(
      'Invalid fields, a file that is not Markdown (`details.reason` `not_markdown`), or the content the file already has (`unchanged`)',
    ),
    401: error('Not signed in'),
    403: error(
      'In personal mode, a viewer of the project (`forbidden`, with `details.reason` `role`), or a cross-site request with the session cookie (`forbidden`)',
    ),
    404: error(
      'The artifact does not exist, or its current version has no such file (`not_found`, for the file with `details.reason` `no_file`)',
    ),
    408: error('The save ran past the deadline of a publish (`request_timeout`)'),
    409: error('The artifact has a newer version than `expected_version_id` (`version_conflict`)'),
    410: error('The artifact was deleted (`gone`)'),
    413: error(
      'Over the inline limit or another publishing limit (`payload_too_large`), or the version, counted in full, does not fit in the space it fills (`quota_exceeded`)',
    ),
    429: error(
      'Over the limit shared by every way to publish, or with 2 of your publishes, or 4 on the server, already in progress (`rate_limited`, with `Retry-After`). An admin is held to their own 2 only.',
    ),
  },
});

const noStore = { 'Cache-Control': 'no-store' };

export function registerDocumentRoutes(api: OpenAPIHono<AppEnv>): void {
  api.openapi(readRoute, async (c) => {
    const { deps } = c.var;
    const { id, n } = c.req.valid('param');
    const { version } = await versionFor(deps, scopeOf(c), id, n);
    const file = await markdownFileOf(deps, version, c.req.valid('query').path);
    // The whole file is read, so how many reads hold one at once is bounded.
    const content = await inReadSlot(deps, authOf(c).user, () => readText(deps, file));
    // A save refuses a NUL, so a file that holds one is not handed out to be edited.
    if (content.includes('\0')) throw notText(file);
    return c.json(
      { version_id: version.id, version_number: version.number, path: file.path, content },
      200,
      noStore,
    );
  });

  api.openapi(saveRoute, async (c) => {
    const { deps } = c.var;
    const { id } = c.req.valid('param');
    const { expected_version_id: expectedVersionId, path, ...body } = c.req.valid('json');
    const scope = scopeOf(c);
    const data = Buffer.from(body.content, 'utf8');
    const max = deps.config.limits.maxInlineBytes;
    if (data.length > max) throw limitExceeded('max_inline_bytes', max);

    // A caller who may not publish here, or a stale version, is refused before the file is looked up.
    await checkTarget(deps, scope, { kind: 'new_version', artifactId: id, expectedVersionId });
    const { version } = await versionFor(deps, scope, id);
    if (version.id !== expectedVersionId) throw versionConflict(version);
    const file = await markdownFileOf(deps, version, path);
    if (createHash('sha256').update(data).digest('hex') === file.sha256) {
      throw badRequest(t('publish.unchanged'), { reason: 'unchanged' });
    }

    const outcome = await ingestEdit(
      deps,
      {
        artifactId: id,
        expectedVersionId,
        prepare: async () => new Map([[file.path, data]]),
      },
      { actor: authOf(c).user, source: 'edit', message: messageOf(body.message) },
    );
    return c.json(toPublishResult(deps.config, outcome), 201, noStore);
  });
}
