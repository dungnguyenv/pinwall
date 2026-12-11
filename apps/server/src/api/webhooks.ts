import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import { ErrorBody, WebhookList } from '@pinwall/shared';
import type { MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.ts';
import { requireAuth } from '../auth/guards.ts';
import { DEFAULT_PROJECT_ID, ensureDefaultProject, getProject } from '../domain/projects.ts';
import { scopeOf, seesAll } from '../domain/spaces.ts';
import { webhooksInScope } from '../webhooks/scope.ts';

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
    "The webhooks the server's admin configured that artifacts of the project may use as an external action, by `name` and `title` only: never a URL, method, header, body or owner. In team mode that is every webhook. In personal mode it is those whose owners include the project's owner, by verified email (case ignored); a project whose owner has no verified email has none. Everyone who sees the project may list them.",
  middleware: [requireAuth] as MiddlewareHandler<AppEnv>[],
  security,
  request: { query: WebhookListQuery },
  responses: {
    200: {
      description: 'The webhooks, in the order of the configuration',
      content: { 'application/json': { schema: WebhookList } },
    },
    400: error('`project_id` is missing'),
    401: error('Not signed in'),
    403: error('A cross-site request with the session cookie (`forbidden`)'),
    404: error('No such project, or one you cannot see (`not_found`)'),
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
}
