import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import {
  CreateProjectWebhookRequest,
  ErrorBody,
  PROJECT_WEBHOOKS_MAX,
  ProjectWebhook,
  ProjectWebhookList,
  UpdateProjectWebhookRequest,
} from '@pinwall/shared';
import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.ts';
import { requireAuth } from '../auth/guards.ts';
import {
  createProjectWebhook,
  deleteProjectWebhook,
  listProjectWebhooks,
  updateProjectWebhook,
} from '../domain/project-webhooks.ts';
import { scopeOf } from '../domain/spaces.ts';
import { jsonBodyLimit } from './body-limit.ts';
import { IdParam } from './pagination.ts';
import { personalOnly } from './personal-only.ts';

const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorBody } },
});

const security: Record<string, string[]>[] = [{ session: [] }, { bearer: [] }];

const WebhookParam = IdParam.extend({ name: z.string().min(1).max(100) });

const PERSONAL_ONLY = 'Personal mode only; in team mode it answers 404 like an unknown route.';
const NEVER_SHOWN =
  'The URL, headers and body are stored encrypted and never returned: only the method and the host are.';
const refused = error(
  "The admin does not let owners add webhooks (`PINWALL_PROJECT_WEBHOOK_HOSTS` is unset), or invalid fields: `details.field` is `url`, `headers` or `body` for the part of the request at fault, `url` also for a host the admin's list does not cover, and `details.issues` lists fields of the wrong type",
);
const common = {
  401: error('Not signed in'),
  403: error(
    "Someone other than the project's owner (`forbidden`, `details.reason` `role`), or a cross-site request with the session cookie (`forbidden`)",
  ),
};
const noProject = error('No such project, one the caller cannot see, or team mode (`not_found`)');
const noWebhook = error(
  'No such project or webhook, a project the caller cannot see, or team mode (`not_found`)',
);

const listRoute = createRoute({
  method: 'get',
  path: '/projects/{id}/webhooks',
  tags: ['webhooks'],
  summary: 'List the webhooks the owner added to a project',
  description: `For the project's owner, oldest first. \`available\` is false when the admin no longer allows the host, or the stored request cannot be read, as with another secret key. The webhooks an artifact of the project may use, the admin's included, are at \`GET /webhooks\`. ${NEVER_SHOWN} ${PERSONAL_ONLY}`,
  middleware: [personalOnly, requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { params: IdParam },
  responses: {
    200: {
      description: 'The webhooks',
      content: { 'application/json': { schema: ProjectWebhookList } },
    },
    ...common,
    404: noProject,
  },
});

const createWebhookRoute = createRoute({
  method: 'post',
  path: '/projects/{id}/webhooks',
  tags: ['webhooks'],
  summary: 'Add a webhook to a project',
  description: `Adds a webhook that artifacts of the project may use as their external action, by the \`name\` in the answer. Only the project's owner may, for the hosts the admin allows, over https. \`request\` takes the fields and placeholders of an entry of \`PINWALL_WEBHOOKS\`. Pinwall sends it to public addresses only. At most ${PROJECT_WEBHOOKS_MAX} per project. ${NEVER_SHOWN} ${PERSONAL_ONLY}`,
  middleware: [personalOnly, requireAuth, jsonBodyLimit] as MiddlewareHandler<AppEnv>[],
  security,
  request: {
    params: IdParam,
    body: {
      required: true,
      content: { 'application/json': { schema: CreateProjectWebhookRequest } },
    },
  },
  responses: {
    201: {
      description: 'The new webhook',
      content: { 'application/json': { schema: ProjectWebhook } },
    },
    400: refused,
    ...common,
    404: noProject,
    409: error(
      `The project has ${PROJECT_WEBHOOKS_MAX} webhooks already (\`conflict\`, \`details.reason\` \`too_many_webhooks\`)`,
    ),
  },
});

const updateWebhookRoute = createRoute({
  method: 'patch',
  path: '/projects/{id}/webhooks/{name}',
  tags: ['webhooks'],
  summary: 'Change a webhook of a project',
  description: `Only the fields given change. \`request\` replaces the whole request, so a new URL needs its headers and body again. Artifacts keep using the webhook. Only the project's owner may. ${NEVER_SHOWN} ${PERSONAL_ONLY}`,
  middleware: [personalOnly, requireAuth, jsonBodyLimit] as MiddlewareHandler<AppEnv>[],
  security,
  request: {
    params: WebhookParam,
    body: {
      required: true,
      content: { 'application/json': { schema: UpdateProjectWebhookRequest } },
    },
  },
  responses: {
    200: {
      description: 'The webhook',
      content: { 'application/json': { schema: ProjectWebhook } },
    },
    400: refused,
    ...common,
    404: noWebhook,
  },
});

const deleteWebhookRoute = createRoute({
  method: 'delete',
  path: '/projects/{id}/webhooks/{name}',
  tags: ['webhooks'],
  summary: 'Remove a webhook from a project',
  description: `Deletes it with its stored request. Artifacts that use it keep their button, which becomes unavailable. Only the project's owner may. ${PERSONAL_ONLY}`,
  middleware: [personalOnly, requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { params: WebhookParam },
  responses: { 204: { description: 'Removed' }, ...common, 404: noWebhook },
});

const noStore = { 'Cache-Control': 'no-store' };

export function registerProjectWebhookRoutes(api: OpenAPIHono<AppEnv>): void {
  api.openapi(listRoute, async (c) => {
    const items = await listProjectWebhooks(c.var.deps, scopeOf(c), c.req.valid('param').id);
    return c.json({ items }, 200, noStore);
  });

  api.openapi(createWebhookRoute, async (c) => {
    const { id } = c.req.valid('param');
    const webhook = await createProjectWebhook(c.var.deps, scopeOf(c), id, c.req.valid('json'));
    return c.json(webhook, 201, noStore);
  });

  api.openapi(updateWebhookRoute, async (c) => {
    const { id, name } = c.req.valid('param');
    const body = c.req.valid('json');
    return c.json(await updateProjectWebhook(c.var.deps, scopeOf(c), id, name, body), 200, noStore);
  });

  api.openapi(deleteWebhookRoute, async (c) => {
    const { id, name } = c.req.valid('param');
    await deleteProjectWebhook(c.var.deps, scopeOf(c), id, name);
    return c.body(null, 204, noStore);
  });
}
