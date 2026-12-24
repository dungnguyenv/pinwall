import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import {
  ErrorBody,
  isWebhookAction,
  RunArtifactActionRequest,
  RunArtifactActionResult,
  WebhookList,
} from '@pinwall/shared';
import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.ts';
import { authOf, requireAuth } from '../auth/guards.ts';
import { getArtifact } from '../domain/artifacts.ts';
import { parseExternalAction } from '../domain/external-action.ts';
import { DEFAULT_PROJECT_ID, ensureDefaultProject, getProject } from '../domain/projects.ts';
import { ownerKnowsEmail, scopeOf, seesAll } from '../domain/spaces.ts';
import { findVersionOf, getPublishers, publisherOf } from '../domain/versions.ts';
import { publicUrl } from '../http/public-url.ts';
import { badGateway, conflict, gatewayTimeout, notFound, rateLimited } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { findWebhookInScope, webhooksInScope } from '../webhooks/scope.ts';
import { sendWebhook } from '../webhooks/send.ts';
import { sendPublicWebhook } from '../webhooks/send-public.ts';
import { renderRequest } from '../webhooks/template.ts';
import { jsonBodyLimit } from './body-limit.ts';
import { IdParam } from './pagination.ts';

const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorBody } },
});

const security: Record<string, string[]>[] = [{ session: [] }, { bearer: [] }];

const WebhookListQuery = z.object({ project_id: z.string().min(1).max(100) });

const listWebhooksRoute = createRoute({
  method: 'get',
  path: '/webhooks',
  tags: ['webhooks'],
  summary: 'List the webhooks an artifact of a project may use',
  description:
    "The webhooks that artifacts of the project may use as an external action, by `name` and `title` only: never a URL, method, header, body or owner. In team mode that is every webhook the server's admin configured. In personal mode it is those of the admin's whose owners include the project's owner, by verified email (case ignored), so none when the owner has no verified email; then those the project's owner added (`/projects/{id}/webhooks`) that can be used now. Everyone who sees the project may list them.",
  middleware: [requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { query: WebhookListQuery },
  responses: {
    200: {
      description:
        "The admin's webhooks in the order of the configuration, then the project's own, oldest first",
      content: { 'application/json': { schema: WebhookList } },
    },
    400: error('`project_id` is missing'),
    401: error('Not signed in'),
    403: error('A cross-site request with the session cookie (`forbidden`)'),
    404: error('No such project, or one you cannot see (`not_found`)'),
  },
});

/** What one person may send from one artifact: the webhook's receiver should not be hammered. */
const RUN_LIMIT = 10;
const RUN_WINDOW_MS = 60_000;

const runActionRoute = createRoute({
  method: 'post',
  path: '/artifacts/{id}/action',
  tags: ['webhooks'],
  summary: "Run an artifact's webhook action",
  description: `Makes Pinwall send the webhook the artifact's \`external_action\` names, as the signed-in person who calls: this is the review button's Run. The person must be allowed to see the artifact (a session or a person's API token; share links cannot). \`version_id\` is the version the person was looking at and \`idempotency_key\` a UUID made once per press: it goes to the receiver as \`Idempotency-Key\`, so sending it again for a retry runs a receiver that honours it once. The request is sent once, with no redirect followed, and gives up after 10 seconds. At most ${RUN_LIMIT} runs per person per artifact per minute. The answer never carries the receiver's body, nor the webhook's URL, headers or body. Statuses: 200 the receiver answered 2xx (\`result\` \`sent\`, its \`status\`); 502 \`bad_gateway\` with \`details.outcome\` \`refused\` (the receiver answered anything but 2xx, a redirect included; \`details.status\` is its status) or \`unreachable\` (no connection); 504 \`gateway_timeout\` (\`details.outcome\` \`timeout\`); 409 \`conflict\` with \`details.reason\` \`not_a_webhook\` (the action is a link or there is none) or \`webhook_missing\` (the webhook is not configured, or not available for the artifact's project: one answer for both).`,
  middleware: [requireAuth, jsonBodyLimit] as MiddlewareHandler<AppEnv>[],
  security,
  request: {
    params: IdParam,
    body: {
      required: true,
      content: { 'application/json': { schema: RunArtifactActionRequest } },
    },
  },
  responses: {
    200: {
      description: 'The receiver answered 2xx',
      content: { 'application/json': { schema: RunArtifactActionResult } },
    },
    400: error('`version_id` or `idempotency_key` is missing or malformed'),
    401: error('Not signed in (a share link is not a sign-in)'),
    403: error('A cross-site request with the session cookie (`forbidden`)'),
    404: error(
      'The artifact does not exist or is not yours to see (`not_found`), or `version_id` is not a version of it (`details.field` `version_id`)',
    ),
    409: error(
      'The action is not a webhook (`conflict`, `details.reason` `not_a_webhook`), or its webhook is not configured or not available for the project (`details.reason` `webhook_missing`)',
    ),
    410: error('The artifact was deleted (`gone`)'),
    429: error('More than 10 runs of this artifact in a minute (`rate_limited`, `Retry-After`)'),
    502: error(
      'The receiver refused (`bad_gateway`, `details.outcome` `refused` with `details.status`) or could not be reached (`details.outcome` `unreachable`)',
    ),
    504: error(
      'The receiver did not answer in 10 seconds (`gateway_timeout`, `details.outcome` `timeout`)',
    ),
  },
});

const noStore = { 'Cache-Control': 'no-store' };

export function registerWebhookRoutes(api: OpenAPIHono<AppEnv>): void {
  api.openapi(listWebhooksRoute, async (c) => {
    const { deps } = c.var;
    const { project_id } = c.req.valid('query');
    const db = deps.db.db;
    const scope = scopeOf(c);
    // Only where the shared default is everyone's: in personal mode it is nobody's to make.
    if (project_id === DEFAULT_PROJECT_ID && seesAll(scope)) await ensureDefaultProject(deps);
    await getProject(db, scope, project_id);
    const items = (await webhooksInScope(deps, db, project_id)).map(({ name, title }) => ({
      name,
      title,
    }));
    return c.json({ items }, 200, noStore);
  });

  api.openapi(runActionRoute, async (c) => {
    const { deps } = c.var;
    const { user } = authOf(c);
    const { id } = c.req.valid('param');
    const { version_id, idempotency_key } = c.req.valid('json');
    const db = deps.db.db;

    const artifact = await getArtifact(db, scopeOf(c), id, deps.clock.now());
    const action = parseExternalAction(artifact.external_action);
    if (action === undefined || !isWebhookAction(action)) {
      throw conflict(t('webhook.notAWebhook'), { reason: 'not_a_webhook' });
    }
    // One answer for "not configured" and "not yours to use": it must not tell which.
    const webhook = await findWebhookInScope(deps, db, artifact.project_id, action.webhook);
    if (webhook === undefined) {
      throw conflict(t('artifact.webhookUnavailable'), { reason: 'webhook_missing' });
    }
    const version = await findVersionOf(db, artifact, version_id);
    if (version === undefined) {
      throw notFound(t('version.notInArtifact'), { field: 'version_id' });
    }
    const { allowed, retryAfterMs } = await deps.rateLimiter.consume(
      `webhook:${user.id}:${artifact.id}`,
      RUN_LIMIT,
      RUN_WINDOW_MS,
    );
    if (!allowed) throw rateLimited(Math.ceil(retryAfterMs / 1000));
    const publisher = publisherOf(await getPublishers(db, [version]), version);

    // The project's owner reads what their own webhook receives, so it carries an email only when
    // they see it in Pinwall too. The admin, whose webhooks the others are, sees everyone's.
    const showEmail =
      !webhook.publicOnly || (await ownerKnowsEmail(db, scopeOf(c), artifact.project_id));
    const send = webhook.publicOnly ? sendPublicWebhook : sendWebhook;
    const result = await send(
      renderRequest(webhook, {
        'artifact.id': artifact.id,
        'artifact.name': artifact.name,
        'project.id': artifact.project_id,
        review_url: publicUrl(deps.config, `/a/${artifact.id}`),
        'version.id': version.id,
        'version.number': String(version.number),
        'version.publisher.id': publisher?.id ?? '',
        'version.publisher.name': publisher?.name ?? '',
        'user.id': user.id,
        'user.email': showEmail ? (user.email ?? '') : '',
        'user.name': user.name ?? '',
      }),
      idempotency_key,
    );
    // Who, what and how it went: never the URL, headers or body, which may hold secrets.
    deps.logger.info(
      {
        userId: user.id,
        artifactId: artifact.id,
        versionId: version.id,
        webhook: webhook.name,
        outcome: result.outcome,
        ...('status' in result ? { status: result.status } : {}),
        // The person is told only that it could not be reached; the log says why.
        ...('blocked' in result ? { blocked: true } : {}),
      },
      'webhook action sent',
    );

    switch (result.outcome) {
      case 'sent':
        return c.json({ result: 'sent' as const, status: result.status }, 200, noStore);
      case 'refused':
        throw badGateway(t('webhook.refused', { status: result.status }), {
          outcome: 'refused',
          status: result.status,
        });
      case 'unreachable':
        throw badGateway(t('webhook.unreachable'), { outcome: 'unreachable' });
      case 'timeout':
        throw gatewayTimeout(t('webhook.timeout'), { outcome: 'timeout' });
    }
  });
}
