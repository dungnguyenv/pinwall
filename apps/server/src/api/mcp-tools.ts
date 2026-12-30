import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import {
  ErrorBody,
  McpCallRequest,
  McpCallResult,
  McpGrantList,
  McpGrantRequest,
} from '@pinwall/shared';
import type { Context, MiddlewareHandler } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../app.ts';
import { authOf, requireSession } from '../auth/guards.ts';
import type { ArtifactRow, UserRow, VersionRow } from '../db/schema.ts';
import type { AppDeps } from '../deps.ts';
import { getArtifact } from '../domain/artifacts.ts';
import { scopeOf } from '../domain/spaces.ts';
import { findVersionOf, getPublishers, publisherOf } from '../domain/versions.ts';
import {
  AppError,
  badGateway,
  conflict,
  forbidden,
  gatewayTimeout,
  notFound,
  rateLimited,
} from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { callRuntimeTool } from '../mcp-tools/call.ts';
import { addGrants, allowedTool, allowedTools, hasGrant, offerFor } from '../mcp-tools/tools.ts';
import { signViewerToken } from '../mcp-tools/viewer-token.ts';
import { jsonBodyLimit } from './body-limit.ts';
import { IdParam } from './pagination.ts';

const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorBody } },
});

const security: Record<string, string[]>[] = [{ session: [] }];
const noStore = { 'Cache-Control': 'no-store' };

/** Calls one person may make from one artifact, and in all, per minute. */
const PER_ARTIFACT_LIMIT = 60;
const PER_PERSON_LIMIT = 300;
const WINDOW_MS = 60_000;
/** Calls held open at once, by one person and by this process. */
const IN_FLIGHT_PER_PERSON = 4;
const IN_FLIGHT_PER_PROCESS = 32;

const callRoute = createRoute({
  method: 'post',
  path: '/artifacts/{id}/mcp-call',
  tags: ['mcp-tools'],
  summary: 'Call an MCP tool for a page, as the signed-in viewer',
  description: `What the review viewer sends when a page calls \`window.cowork.callMcpTool\`: Pinwall calls the tool through the MCP runtime the admin configured, with a short-lived token that names the signed-in person, and answers the tool's \`CallToolResult\`. Browser sessions only. Checked in order, and nothing is sent before every check passes: the person may see the artifact and \`version_id\` is one of its versions (404); the body (400); \`PINWALL_MCP_SERVERS\` is set, the version declares \`tool\` and the admin allows it (409 \`conflict\`, \`details.reason\` \`tool_unavailable\`); at most ${PER_ARTIFACT_LIMIT} calls per person per artifact and ${PER_PERSON_LIMIT} per person per minute, ${IN_FLIGHT_PER_PERSON} at once (429); the person allowed the page's tools for versions by this publisher (403, \`details.reason\` \`not_approved\`, with what the approval dialog shows). Then: 200 with the result (\`isError\` is the tool's own answer); 403 \`details.reason\` \`auth_required\` when the person must connect their account first (\`details.connect_url\` when it may be shown); 502 \`bad_gateway\` when the runtime refused (\`details.outcome\` \`refused\`, a setup problem), could not be reached (\`unreachable\`) or sent more than 1 MiB (\`too_large\`); 504 after 30 seconds.`,
  middleware: [requireSession, jsonBodyLimit] as MiddlewareHandler<AppEnv>[],
  security,
  request: {
    params: IdParam,
    body: { required: true, content: { 'application/json': { schema: McpCallRequest } } },
  },
  responses: {
    200: {
      description: "The tool's result",
      content: { 'application/json': { schema: McpCallResult } },
    },
    400: error('The body is missing or malformed'),
    401: error('Not signed in'),
    403: error(
      'Not a browser session, or a cross-site request (`forbidden`); the page is not allowed (`details.reason` `not_approved`); or the person must connect their account (`details.reason` `auth_required`)',
    ),
    404: error('The artifact does not exist or is not yours to see, or the version is not of it'),
    409: error('The tool is not available to this version (`details.reason` `tool_unavailable`)'),
    410: error('The artifact was deleted (`gone`)'),
    413: error('The body is over 64 KiB'),
    429: error('Too many calls (`rate_limited`)'),
    502: error('The runtime refused, could not be reached or sent too much (`bad_gateway`)'),
    504: error('The runtime did not answer in 30 seconds (`gateway_timeout`)'),
  },
});

const grantRoute = createRoute({
  method: 'post',
  path: '/artifacts/{id}/grants',
  tags: ['mcp-tools'],
  summary: "Allow a page's MCP tools",
  description:
    "The approval dialog's Allow: the signed-in person allows the artifact's pages to call, as them, every tool `version_id` declares that the admin allows, for versions published by that version's publisher. `offer` is the `offer` of the `not_approved` answer the dialog showed; when what the dialog would show has changed since, nothing is stored (409 `details.reason` `offer_changed`). Browser sessions only.",
  middleware: [requireSession, jsonBodyLimit] as MiddlewareHandler<AppEnv>[],
  security,
  request: {
    params: IdParam,
    body: { required: true, content: { 'application/json': { schema: McpGrantRequest } } },
  },
  responses: {
    204: { description: 'Allowed' },
    400: error('The body is missing or malformed'),
    401: error('Not signed in'),
    403: error('Not a browser session, or a cross-site request (`forbidden`)'),
    404: error('The artifact does not exist or is not yours to see, or the version is not of it'),
    409: error(
      'The version has no tool to allow (`details.reason` `tool_unavailable`), or the offer changed (`details.reason` `offer_changed`)',
    ),
    410: error('The artifact was deleted (`gone`)'),
  },
});

const listGrantsRoute = createRoute({
  method: 'get',
  path: '/me/grants',
  tags: ['mcp-tools'],
  summary: 'List the pages you allowed to use your accounts',
  description:
    'Each artifact whose pages you allowed to call MCP tools as you, with the tools and the publishers you trusted. `artifact_name` is null, and `publishers` empty, for an artifact you can no longer open. Browser sessions only.',
  middleware: [requireSession] as MiddlewareHandler<AppEnv>[],
  security,
  responses: {
    200: {
      description: 'Your approvals',
      content: { 'application/json': { schema: McpGrantList } },
    },
    401: error('Not signed in'),
    403: error('Not a browser session (`forbidden`)'),
  },
});

const ArtifactIdParam = z.object({ artifact_id: z.string().min(1).max(100) });

const revokeRoute = createRoute({
  method: 'delete',
  path: '/me/grants/{artifact_id}',
  tags: ['mcp-tools'],
  summary: "Revoke your approval of an artifact's pages",
  description:
    'Its pages can no longer call tools as you until you allow them again. It does not sign you out of the outside service. Browser sessions only.',
  middleware: [requireSession] as MiddlewareHandler<AppEnv>[],
  security,
  request: { params: ArtifactIdParam },
  responses: {
    204: { description: 'Revoked, or there was nothing to revoke' },
    401: error('Not signed in'),
    403: error('Not a browser session, or a cross-site request (`forbidden`)'),
  },
});

const revokeAllRoute = createRoute({
  method: 'delete',
  path: '/me/grants',
  tags: ['mcp-tools'],
  summary: 'Revoke every approval you gave',
  description: 'As revoking each artifact. Browser sessions only.',
  middleware: [requireSession] as MiddlewareHandler<AppEnv>[],
  security,
  responses: {
    204: { description: 'Revoked' },
    401: error('Not signed in'),
    403: error('Not a browser session, or a cross-site request (`forbidden`)'),
  },
});

/** The artifact, the version and its publisher, after check 1: 404 for anything not visible. */
async function viewed(
  c: Context<AppEnv>,
  id: string,
  versionId: string,
): Promise<{ artifact: ArtifactRow; version: VersionRow }> {
  const { deps } = c.var;
  const db = deps.db.db;
  const artifact = await getArtifact(db, scopeOf(c), id, deps.clock.now());
  const version = await findVersionOf(db, artifact, versionId);
  if (version === undefined) throw notFound(t('version.notInArtifact'), { field: 'version_id' });
  return { artifact, version };
}

/** What the approval dialog shows for `version`, from what it declares and the admin allows. */
async function offerOf(deps: AppDeps, artifact: ArtifactRow, version: VersionRow) {
  const tools = allowedTools(deps.config, version);
  const publisher = publisherOf(await getPublishers(deps.db.db, [version]), version);
  if (tools.length === 0 || publisher === null) return null;
  return { tools, publisher, offer: offerFor(artifact, publisher, tools) };
}

const toolUnavailable = () =>
  conflict(t('mcpTools.toolUnavailable'), { reason: 'tool_unavailable' });

/** Takes the call's places in the rate limits and in flight, or throws 429. */
async function admit(deps: AppDeps, user: UserRow, artifactId: string): Promise<() => void> {
  for (const [key, limit] of [
    [`mcp-call:${user.id}:${artifactId}`, PER_ARTIFACT_LIMIT],
    [`mcp-call:${user.id}`, PER_PERSON_LIMIT],
  ] as const) {
    const { allowed, retryAfterMs } = await deps.rateLimiter.consume(key, limit, WINDOW_MS);
    if (!allowed) throw rateLimited(Math.ceil(retryAfterMs / 1000));
  }
  const release = deps.inFlight.take([
    { key: `mcp-call:${user.id}`, limit: IN_FLIGHT_PER_PERSON },
    { key: 'mcp-call', limit: IN_FLIGHT_PER_PROCESS },
  ]);
  if (release === null) throw rateLimited(1);
  return release;
}

export function registerMcpToolRoutes(api: OpenAPIHono<AppEnv>): void {
  api.openapi(callRoute, async (c) => {
    const { deps } = c.var;
    const { user } = authOf(c);
    const { id } = c.req.valid('param');
    const body = c.req.valid('json');

    const { artifact, version } = await viewed(c, id, body.version_id);
    const tool = allowedTool(deps.config, body.tool);
    const offered = await offerOf(deps, artifact, version);
    if (
      tool === undefined ||
      offered === null ||
      !offered.tools.some((x) => x.name === tool.name)
    ) {
      throw toolUnavailable();
    }
    const release = await admit(deps, user, artifact.id);
    try {
      const approved = await hasGrant(deps.db.db, {
        userId: user.id,
        artifactId: artifact.id,
        capability: tool.capability,
        publisherId: offered.publisher.id,
      });
      if (!approved) {
        throw forbidden(t('mcpTools.notApproved'), { reason: 'not_approved', ...offered.offer });
      }

      const started = deps.clock.now();
      const { token, jti } = signViewerToken(
        deps.config,
        {
          sub: user.id,
          aud: tool.server.audience,
          artifactId: artifact.id,
          versionId: version.id,
          runtimeTool: tool.runtimeTool,
        },
        started,
      );
      const outcome = await callRuntimeTool({
        url: tool.server.url,
        tool: tool.runtimeTool,
        arguments: body.arguments ?? {},
        token,
        signal: c.req.raw.signal,
      });
      deps.metrics.mcpToolCalls.inc({ outcome: outcome.outcome });
      // Ids, what and how it went: never the arguments, the result, the token or an email.
      deps.logger.info(
        {
          userId: user.id,
          artifactId: artifact.id,
          versionId: version.id,
          server: tool.server.name,
          tool: tool.tool,
          outcome: outcome.outcome,
          durationMs: deps.clock.now() - started,
          jti,
        },
        outcome.outcome === 'refused'
          ? 'MCP tool call refused by the runtime: check its token settings (discovery URL, audience, allowed clients) and its policy'
          : 'MCP tool called',
      );

      switch (outcome.outcome) {
        case 'ok':
          return c.json(outcome.result as McpCallResult, 200, noStore);
        case 'auth_required': {
          const shown = connectUrl(outcome.url, tool.server.connectOrigins);
          throw forbidden(t('mcpTools.authRequired', { title: tool.server.title }), {
            reason: 'auth_required',
            server: tool.server.name,
            title: tool.server.title,
            connect_url: shown,
          });
        }
        case 'refused':
          throw badGateway(t('mcpTools.refused'), { outcome: 'refused' });
        case 'unreachable':
          throw badGateway(t('mcpTools.unreachable'), { outcome: 'unreachable' });
        case 'too_large':
          throw badGateway(t('mcpTools.tooLarge'), { outcome: 'too_large' });
        case 'timeout':
          throw gatewayTimeout(t('mcpTools.timeout'), { outcome: 'timeout' });
      }
    } finally {
      release();
    }
  });

  api.openapi(grantRoute, async (c) => {
    const { deps } = c.var;
    const { user } = authOf(c);
    const { id } = c.req.valid('param');
    const { version_id, offer } = c.req.valid('json');

    const { artifact, version } = await viewed(c, id, version_id);
    const offered = await offerOf(deps, artifact, version);
    if (offered === null) throw toolUnavailable();
    if (offered.offer.offer !== offer) {
      throw conflict(t('mcpTools.offerChanged'), { reason: 'offer_changed', ...offered.offer });
    }
    await addGrants(
      deps.db.db,
      {
        userId: user.id,
        artifactId: artifact.id,
        publisherId: offered.publisher.id,
        capabilities: offered.tools.map((tool) => tool.capability),
      },
      deps.clock.now(),
    );
    deps.logger.info(
      { userId: user.id, artifactId: artifact.id, publisherId: offered.publisher.id },
      'MCP tools allowed',
    );
    return c.body(null, 204);
  });

  api.openapi(listGrantsRoute, async (c) => {
    const { deps } = c.var;
    const { user } = authOf(c);
    const db = deps.db.db;
    const rows = await db
      .selectFrom('artifact_grants')
      .select(['artifact_id', 'capability', 'publisher_id', 'created_at'])
      .where('user_id', '=', user.id)
      .orderBy('created_at', 'desc')
      .orderBy('artifact_id')
      .execute();
    const publishers = await getPublishers(
      db,
      rows.map((row) => ({ created_by: row.publisher_id })),
    );
    const byArtifact = new Map<string, typeof rows>();
    for (const row of rows) {
      const list = byArtifact.get(row.artifact_id) ?? [];
      list.push(row);
      byArtifact.set(row.artifact_id, list);
    }
    const scope = scopeOf(c);
    const now = deps.clock.now();
    const items = [];
    for (const [artifactId, list] of byArtifact) {
      const name = await getArtifact(db, scope, artifactId, now).then(
        (artifact) => artifact.name,
        (error: unknown) => {
          if (error instanceof AppError) return null;
          throw error;
        },
      );
      items.push({
        artifact_id: artifactId,
        artifact_name: name,
        // What the person can no longer open is not described: only what they allowed, to revoke.
        publishers:
          name === null
            ? []
            : [...new Set(list.map((row) => row.publisher_id))].map(
                (publisherId) => publishers.get(publisherId)?.name ?? null,
              ),
        capabilities: [...new Set(list.map((row) => row.capability))].sort(),
        created_at: Math.max(...list.map((row) => row.created_at)),
      });
    }
    return c.json({ items }, 200, noStore);
  });

  api.openapi(revokeRoute, async (c) => {
    const { deps } = c.var;
    const { user } = authOf(c);
    const { artifact_id } = c.req.valid('param');
    await deps.db.db
      .deleteFrom('artifact_grants')
      .where('user_id', '=', user.id)
      .where('artifact_id', '=', artifact_id)
      .execute();
    return c.body(null, 204);
  });

  api.openapi(revokeAllRoute, async (c) => {
    const { deps } = c.var;
    const { user } = authOf(c);
    await deps.db.db.deleteFrom('artifact_grants').where('user_id', '=', user.id).execute();
    return c.body(null, 204);
  });
}

/** `url` when its origin is one the admin listed for the server, else null. */
function connectUrl(url: string | null, origins: readonly string[]): string | null {
  if (url === null) return null;
  try {
    const parsed = new URL(url);
    // The origin of `blob:https://a.example/…` is https://a.example, so the scheme is checked too.
    const web = parsed.protocol === 'https:' || parsed.protocol === 'http:';
    const credentials = parsed.username !== '' || parsed.password !== '';
    return web && !credentials && origins.includes(parsed.origin) ? parsed.href : null;
  } catch {
    return null;
  }
}
