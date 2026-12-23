import { createRoute, type OpenAPIHono } from '@hono/zod-openapi';
import {
  ErrorBody,
  type JsonValue,
  PERSONAL_STORAGE_USER_HEADER,
  PersonalStorageClearResult,
  PersonalStorageDeleteRequest,
  PersonalStorageDeleteResult,
  PersonalStorageGetRequest,
  PersonalStorageGetResult,
  PersonalStorageGrantRequest,
  PersonalStorageKeyList,
  PersonalStorageSetRequest,
  PersonalStorageSetResult,
  PersonalStorageStatus,
  UserPersonalStorageSummary,
} from '@pinwall/shared';
import type { MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod';
import type { AppEnv } from '../app.ts';
import { authOf, requireSession } from '../auth/guards.ts';
import { perUser, RATE_RULES } from '../auth/rate-limits.ts';
import {
  clearArtifactPersonalStorage,
  deletePersonalStorageKey,
  getPersonalStorageKey,
  getPersonalStorageStatus,
  grantPersonalStorage,
  listPersonalStorageKeys,
  listUserPersonalStorage,
  revokePersonalStorage,
  setPersonalStorageKey,
} from '../domain/personal-storage.ts';
import { forbidden, payloadTooLarge } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { jsonBodyLimit } from './body-limit.ts';
import { IdParam } from './pagination.ts';

const error = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorBody } },
});

/** Allows a 256 KiB JSON value plus envelope fields and UTF-8 JSON escaping overhead. */
const storageWriteBodyLimit: MiddlewareHandler = bodyLimit({
  maxSize: 384 * 1024,
  onError: () => {
    throw payloadTooLarge(t('error.tooLarge'));
  },
});

/**
 * Rejects requests whose `X-Pinwall-Expected-User` header is missing or disagrees with the active
 * session cookie's user. Protects against a user switching accounts in another tab while an older
 * viewer or Settings tab still sends cookie-authenticated storage requests. The header is strictly
 * a verification check and never selects the storage scope.
 */
const requireExpectedUser: MiddlewareHandler<AppEnv> = async (c, next) => {
  const expected = c.req.header(PERSONAL_STORAGE_USER_HEADER);
  if (expected === undefined || expected !== authOf(c).user.id) {
    throw forbidden(t('personalStorage.accountMismatch'), { reason: 'account_mismatch' });
  }
  await next();
};

const ExpectedUserHeader = z.object({
  [PERSONAL_STORAGE_USER_HEADER]: z
    .string()
    .min(1)
    .describe(
      'The signed-in user ID expected by the browser tab; verified against the active session cookie to prevent acting on another account after switching accounts in another tab (never selects scope)',
    ),
});

const sessionOnly: MiddlewareHandler<AppEnv>[] = [requireSession, requireExpectedUser];
const sessionSecurity: Record<string, string[]>[] = [{ session: [] }];
const sessionErrors = {
  401: error('Not signed in'),
  403: error(
    'Requires a browser session (`forbidden`), `X-Pinwall-Expected-User` does not match the active session (`account_mismatch`), or storage is not granted for the current version',
  ),
};
const missing = {
  404: error('The artifact does not exist (`not_found`)'),
  410: error('The artifact was deleted (`gone`)'),
};

const KeysQuery = z.object({
  version_id: z.string().min(1).max(100),
  prefix: z.string().max(256).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
  cursor: z.string().min(1).max(1000).optional(),
});

const statusRoute = createRoute({
  method: 'get',
  path: '/artifacts/{id}/personal-storage/status',
  tags: ['personal-storage'],
  summary: 'Read personal storage consent and usage for one artifact',
  middleware: sessionOnly,
  security: sessionSecurity,
  request: { params: IdParam, headers: ExpectedUserHeader },
  responses: {
    200: {
      description: 'Consent and usage status',
      content: { 'application/json': { schema: PersonalStorageStatus } },
    },
    ...sessionErrors,
    ...missing,
  },
});

const grantRoute = createRoute({
  method: 'post',
  path: '/artifacts/{id}/personal-storage/grant',
  tags: ['personal-storage'],
  summary: 'Grant personal storage access to the current version of an HTML artifact',
  middleware: [...sessionOnly, jsonBodyLimit] as MiddlewareHandler<AppEnv>[],
  security: sessionSecurity,
  request: {
    params: IdParam,
    headers: ExpectedUserHeader,
    body: {
      required: true,
      content: { 'application/json': { schema: PersonalStorageGrantRequest } },
    },
  },
  responses: {
    200: {
      description: 'Updated status',
      content: { 'application/json': { schema: PersonalStorageStatus } },
    },
    400: error('Invalid request'),
    ...sessionErrors,
    ...missing,
    409: error('A newer version is now current (`conflict`)'),
  },
});

const revokeRoute = createRoute({
  method: 'delete',
  path: '/artifacts/{id}/personal-storage/grant',
  tags: ['personal-storage'],
  summary: 'Revoke personal storage consent for one artifact',
  middleware: sessionOnly,
  security: sessionSecurity,
  request: { params: IdParam, headers: ExpectedUserHeader },
  responses: {
    204: { description: 'Revoked' },
    ...sessionErrors,
  },
});

const clearArtifactRoute = createRoute({
  method: 'delete',
  path: '/artifacts/{id}/personal-storage',
  tags: ['personal-storage'],
  summary: 'Clear your own personal storage data for one artifact',
  middleware: sessionOnly,
  security: sessionSecurity,
  request: { params: IdParam, headers: ExpectedUserHeader },
  responses: {
    200: {
      description: 'Deleted count and freed bytes',
      content: { 'application/json': { schema: PersonalStorageClearResult } },
    },
    ...sessionErrors,
  },
});

const getKeyRoute = createRoute({
  method: 'post',
  path: '/artifacts/{id}/personal-storage/get',
  tags: ['personal-storage'],
  summary: 'Read one personal storage key',
  middleware: [...sessionOnly, jsonBodyLimit] as MiddlewareHandler<AppEnv>[],
  security: sessionSecurity,
  request: {
    params: IdParam,
    headers: ExpectedUserHeader,
    body: {
      required: true,
      content: { 'application/json': { schema: PersonalStorageGetRequest } },
    },
  },
  responses: {
    200: {
      description: 'The stored value or found: false',
      content: { 'application/json': { schema: PersonalStorageGetResult } },
    },
    400: error('Invalid key'),
    ...sessionErrors,
    ...missing,
  },
});

const setKeyRoute = createRoute({
  method: 'post',
  path: '/artifacts/{id}/personal-storage/set',
  tags: ['personal-storage'],
  summary: 'Write one personal storage key',
  middleware: [
    ...sessionOnly,
    perUser(RATE_RULES.personalStorageWrite),
    storageWriteBodyLimit,
  ] as MiddlewareHandler<AppEnv>[],
  security: sessionSecurity,
  request: {
    params: IdParam,
    headers: ExpectedUserHeader,
    body: {
      required: true,
      content: { 'application/json': { schema: PersonalStorageSetRequest } },
    },
  },
  responses: {
    200: {
      description: 'Stored metadata and new revision',
      content: { 'application/json': { schema: PersonalStorageSetResult } },
    },
    400: error('Invalid key or value'),
    ...sessionErrors,
    ...missing,
    409: error('Optimistic revision conflict (`conflict`)'),
    413: error(
      'Value size or personal storage quota exceeded (`payload_too_large` / `quota_exceeded`)',
    ),
    429: error('Write rate limit exceeded (`rate_limited`)'),
  },
});

const deleteKeyRoute = createRoute({
  method: 'post',
  path: '/artifacts/{id}/personal-storage/delete',
  tags: ['personal-storage'],
  summary: 'Delete one personal storage key',
  middleware: [
    ...sessionOnly,
    perUser(RATE_RULES.personalStorageWrite),
    jsonBodyLimit,
  ] as MiddlewareHandler<AppEnv>[],
  security: sessionSecurity,
  request: {
    params: IdParam,
    headers: ExpectedUserHeader,
    body: {
      required: true,
      content: { 'application/json': { schema: PersonalStorageDeleteRequest } },
    },
  },
  responses: {
    200: {
      description: 'Whether a key was deleted',
      content: { 'application/json': { schema: PersonalStorageDeleteResult } },
    },
    400: error('Invalid key'),
    ...sessionErrors,
    ...missing,
    409: error('Optimistic revision conflict (`conflict`)'),
    429: error('Write rate limit exceeded (`rate_limited`)'),
  },
});

const keysRoute = createRoute({
  method: 'get',
  path: '/artifacts/{id}/personal-storage/keys',
  tags: ['personal-storage'],
  summary: 'List personal storage keys for one artifact',
  middleware: sessionOnly,
  security: sessionSecurity,
  request: { params: IdParam, headers: ExpectedUserHeader, query: KeysQuery },
  responses: {
    200: {
      description: 'A page of keys',
      content: { 'application/json': { schema: PersonalStorageKeyList } },
    },
    400: error('Invalid query'),
    ...sessionErrors,
    ...missing,
  },
});

const meSummaryRoute = createRoute({
  method: 'get',
  path: '/me/personal-storage',
  tags: ['account', 'personal-storage'],
  summary: 'Read your personal storage usage and grants across artifacts',
  middleware: sessionOnly,
  security: sessionSecurity,
  request: { headers: ExpectedUserHeader },
  responses: {
    200: {
      description: 'Personal storage summary',
      content: { 'application/json': { schema: UserPersonalStorageSummary } },
    },
    ...sessionErrors,
  },
});

const noStore = { 'Cache-Control': 'no-store' };

export function registerPersonalStorageRoutes(api: OpenAPIHono<AppEnv>): void {
  api.openapi(statusRoute, async (c) => {
    const { id } = c.req.valid('param');
    const status = await getPersonalStorageStatus(c.var.deps, authOf(c).user, id);
    return c.json(status, 200, noStore);
  });

  api.openapi(grantRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { version_id } = c.req.valid('json');
    const status = await grantPersonalStorage(c.var.deps, authOf(c).user, id, version_id);
    return c.json(status, 200, noStore);
  });

  api.openapi(revokeRoute, async (c) => {
    const { id } = c.req.valid('param');
    await revokePersonalStorage(c.var.deps, authOf(c).user, id);
    return c.body(null, 204);
  });

  api.openapi(clearArtifactRoute, async (c) => {
    const { id } = c.req.valid('param');
    const result = await clearArtifactPersonalStorage(c.var.deps, authOf(c).user, id);
    return c.json(result, 200, noStore);
  });

  api.openapi(getKeyRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { version_id, key } = c.req.valid('json');
    const result = await getPersonalStorageKey(c.var.deps, authOf(c).user, id, version_id, key);
    return c.json(
      result.found
        ? {
            found: true,
            key: result.key,
            value: result.value as unknown,
            revision: result.revision,
            byte_size: result.byte_size,
            updated_at: result.updated_at,
          }
        : { found: false, key: result.key },
      200,
      noStore,
    );
  });

  api.openapi(setKeyRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { version_id, key, value, expected_revision } = c.req.valid('json');
    const result = await setPersonalStorageKey(c.var.deps, authOf(c).user, id, version_id, {
      key,
      value: value as JsonValue,
      expectedRevision: expected_revision,
    });
    return c.json(result, 200, noStore);
  });

  api.openapi(deleteKeyRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { version_id, key, expected_revision } = c.req.valid('json');
    const result = await deletePersonalStorageKey(
      c.var.deps,
      authOf(c).user,
      id,
      version_id,
      key,
      expected_revision,
    );
    return c.json(result, 200, noStore);
  });

  api.openapi(keysRoute, async (c) => {
    const { id } = c.req.valid('param');
    const { version_id, prefix, limit, cursor } = c.req.valid('query');
    const result = await listPersonalStorageKeys(c.var.deps, authOf(c).user, id, version_id, {
      prefix,
      limit,
      cursor: cursor ?? null,
    });
    return c.json(result, 200, noStore);
  });

  api.openapi(meSummaryRoute, async (c) => {
    const summary = await listUserPersonalStorage(c.var.deps, authOf(c).user);
    return c.json(summary, 200, noStore);
  });
}
