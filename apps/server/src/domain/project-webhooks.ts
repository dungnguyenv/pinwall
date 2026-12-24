import {
  PROJECT_WEBHOOK_URL_MAX,
  PROJECT_WEBHOOKS_MAX,
  type ProjectWebhook,
  type ProjectWebhookRequest,
  WebhookMethod,
} from '@pinwall/shared';
import type { Selectable, Transaction } from 'kysely';
import { z } from 'zod';
import type { Db } from '../auth/passkeys.ts';
import type { WebhookConfig } from '../config/types.ts';
import { requestProblems } from '../config/webhooks.ts';
import type { Database, ProjectWebhooksTable } from '../db/schema.ts';
import type { AppDeps } from '../deps.ts';
import { decryptString, deriveKey, encryptString } from '../lib/crypto.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { newWebhookName } from '../lib/ids.ts';
import { hostAllowed, isHostName } from '../webhooks/hosts.ts';
import { getProject } from './projects.ts';
import { assertCan, holdRoleIn, lockProject, roleIn, type ViewerScope } from './spaces.ts';

type ProjectWebhookRow = Selectable<ProjectWebhooksTable>;

const MAX_HEADERS = 20;
/** The sealed request as JSON. */
const MAX_REQUEST_BYTES = 16 * 1024;

/** What `sealed_request` holds. */
const SealedRequest = z.object({
  url: z.string(),
  headers: z.record(z.string(), z.string()),
  body: z.unknown().optional(),
});
type SealedRequest = z.infer<typeof SealedRequest>;

/** One key per row, so that a sealed request copied to another webhook or project does not open. */
function requestKey(deps: AppDeps, row: Pick<ProjectWebhookRow, 'project_id' | 'name'>): Buffer {
  if (deps.config.secretKey === null) throw new Error('Missing instance secret key');
  return deriveKey(deps.config.secretKey, `project-webhook:${row.project_id}:${row.name}`);
}

/** The request `row` holds, or null when it cannot be read, as after a change of the secret key. */
function openRequest(deps: AppDeps, row: ProjectWebhookRow): SealedRequest | null {
  const key = requestKey(deps, row);
  try {
    return SealedRequest.parse(JSON.parse(decryptString(key, row.sealed_request)));
  } catch {
    return null;
  }
}

/** The webhook ready to send, or null when the admin no longer allows its host or it is unreadable. */
function usable(deps: AppDeps, row: ProjectWebhookRow): WebhookConfig | null {
  const { hostname } = new URL(`https://${row.host}`);
  if (!hostAllowed(deps.config.projectWebhookHosts, hostname)) return null;
  const request = openRequest(deps, row);
  const method = WebhookMethod.safeParse(row.method);
  if (request === null || !method.success) return null;
  return { name: row.name, title: row.title, method: method.data, ...request, owners: [] };
}

function view(deps: AppDeps, row: ProjectWebhookRow): ProjectWebhook {
  return {
    name: row.name,
    title: row.title,
    method: WebhookMethod.catch('POST').parse(row.method),
    host: row.host,
    available: usable(deps, row) !== null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/** Whether owners may add webhooks here: only in personal mode, with hosts the admin allows. */
function enabled(deps: AppDeps): boolean {
  return deps.config.visibility === 'personal' && deps.config.projectWebhookHosts.length > 0;
}

function assertEnabled(deps: AppDeps): void {
  if (!enabled(deps)) throw badRequest(t('projectWebhook.off'));
}

function rowsOf(db: Db, projectId: string): Promise<ProjectWebhookRow[]> {
  return db
    .selectFrom('project_webhooks')
    .selectAll()
    .where('project_id', '=', projectId)
    .orderBy('created_at')
    .orderBy('name')
    .execute();
}

/**
 * The webhooks the project's owner added that can be used now, oldest first; none while the
 * feature is off. For `webhooks/scope.ts`, which is what the rest of the server asks.
 */
export async function usableProjectWebhooks(
  deps: AppDeps,
  db: Db,
  projectId: string,
): Promise<WebhookConfig[]> {
  if (!enabled(deps)) return [];
  return (await rowsOf(db, projectId)).flatMap((row) => usable(deps, row) ?? []);
}

/**
 * Checks `request` as an entry of `PINWALL_WEBHOOKS` is checked, and what only holds here: https,
 * a host the admin allows, and its size. 400 with the field at fault in `details.field`; the
 * message never repeats the URL, a header value or the body.
 */
function checkRequest(
  deps: AppDeps,
  request: ProjectWebhookRequest,
): { method: WebhookMethod; host: string; plain: string } {
  const refuse = (field: string, problem: string) =>
    badRequest(t('projectWebhook.invalid', { problem }), { field });
  const { method = 'POST', url, headers = {}, body } = request;
  if (url.length > PROJECT_WEBHOOK_URL_MAX) {
    throw refuse('url', `url is longer than ${PROJECT_WEBHOOK_URL_MAX} characters`);
  }
  const [problem] = requestProblems({ method, url, headers, body }, { allowHttp: false });
  if (problem !== undefined) throw refuse(/^[a-z]+/.exec(problem)?.[0] ?? 'url', problem);

  // Placeholders stand only in the query, which the checks above made sure of.
  const { host, hostname } = new URL(url);
  if (!isHostName(hostname.replace(/\.$/, ''))) {
    throw badRequest(t('projectWebhook.hostName'), { field: 'url' });
  }
  if (!hostAllowed(deps.config.projectWebhookHosts, hostname)) {
    throw badRequest(t('projectWebhook.hostNotAllowed', { host: hostname }), { field: 'url' });
  }
  if (Object.keys(headers).length > MAX_HEADERS) {
    throw refuse('headers', `headers has more than ${MAX_HEADERS} entries`);
  }
  const plain = JSON.stringify({ url, headers, body } satisfies SealedRequest);
  if (Buffer.byteLength(plain) > MAX_REQUEST_BYTES) {
    throw body === undefined
      ? refuse('headers', 'headers, with the URL, are longer than 16 KiB')
      : refuse('body', 'body, with the URL and headers, is longer than 16 KiB');
  }
  return { method, host, plain };
}

/**
 * Runs `change` with the project held against other changes to it, a transfer included, once
 * `scope` is known to own it: 404 for a project it does not see, 403 for one it does not own.
 */
function asOwner<T>(
  deps: AppDeps,
  scope: ViewerScope,
  projectId: string,
  change: (trx: Transaction<Database>) => Promise<T>,
): Promise<T> {
  const { db, dialect } = deps.db;
  return db.transaction().execute(async (trx) => {
    await lockProject(trx, dialect, projectId);
    await getProject(trx, scope, projectId);
    assertCan(scope, await holdRoleIn(trx, dialect, scope, projectId), 'manageWebhooks');
    return change(trx);
  });
}

async function findRow(db: Db, projectId: string, name: string): Promise<ProjectWebhookRow> {
  const row = await db
    .selectFrom('project_webhooks')
    .selectAll()
    .where('project_id', '=', projectId)
    .where('name', '=', name)
    .executeTakeFirst();
  if (row === undefined) throw notFound(t('projectWebhook.notFound'));
  return row;
}

/** Who changed what: never the URL beyond its host, nor the headers or body. */
function log(
  deps: AppDeps,
  scope: ViewerScope,
  action: 'created' | 'updated' | 'deleted',
  row: Pick<ProjectWebhookRow, 'project_id' | 'name' | 'host'>,
): void {
  deps.logger.info(
    { userId: scope.user.id, projectId: row.project_id, webhook: row.name, host: row.host },
    `project webhook ${action}`,
  );
}

/** The project's own webhooks for its owner, usable or not, oldest first. Works while the feature is off. */
export async function listProjectWebhooks(
  deps: AppDeps,
  scope: ViewerScope,
  projectId: string,
): Promise<ProjectWebhook[]> {
  const { db } = deps.db;
  await getProject(db, scope, projectId);
  assertCan(scope, await roleIn(db, scope, projectId), 'manageWebhooks');
  return (await rowsOf(db, projectId)).map((row) => view(deps, row));
}

export async function createProjectWebhook(
  deps: AppDeps,
  scope: ViewerScope,
  projectId: string,
  p: { title: string; request: ProjectWebhookRequest },
): Promise<ProjectWebhook> {
  const row = await asOwner(deps, scope, projectId, async (trx) => {
    assertEnabled(deps);
    const { method, host, plain } = checkRequest(deps, p.request);
    const { n } = await trx
      .selectFrom('project_webhooks')
      .select((eb) => eb.fn.countAll<number | string>().as('n'))
      .where('project_id', '=', projectId)
      .executeTakeFirstOrThrow();
    if (Number(n) >= PROJECT_WEBHOOKS_MAX) {
      throw conflict(t('projectWebhook.tooMany', { max: PROJECT_WEBHOOKS_MAX }), {
        reason: 'too_many_webhooks',
      });
    }
    const now = deps.clock.now();
    const id = { project_id: projectId, name: newWebhookName() };
    const created: ProjectWebhookRow = {
      ...id,
      title: p.title,
      method,
      host,
      sealed_request: encryptString(requestKey(deps, id), plain),
      created_by: scope.user.id,
      created_at: now,
      updated_at: now,
    };
    await trx.insertInto('project_webhooks').values(created).execute();
    return created;
  });
  log(deps, scope, 'created', row);
  return view(deps, row);
}

/**
 * Changes the title, the whole request, or both. The request is never merged with the saved one,
 * so a new URL never gets the headers that were saved for another.
 */
export async function updateProjectWebhook(
  deps: AppDeps,
  scope: ViewerScope,
  projectId: string,
  name: string,
  p: { title?: string; request?: ProjectWebhookRequest },
): Promise<ProjectWebhook> {
  const row = await asOwner(deps, scope, projectId, async (trx) => {
    const current = await findRow(trx, projectId, name);
    assertEnabled(deps);
    const patch: Partial<Pick<ProjectWebhookRow, 'title' | 'method' | 'host' | 'sealed_request'>> =
      {};
    if (p.title !== undefined) patch.title = p.title;
    if (p.request !== undefined) {
      const { method, host, plain } = checkRequest(deps, p.request);
      Object.assign(patch, {
        method,
        host,
        sealed_request: encryptString(requestKey(deps, current), plain),
      });
    }
    const updated = { ...current, ...patch, updated_at: deps.clock.now() };
    await trx
      .updateTable('project_webhooks')
      .set({ ...patch, updated_at: updated.updated_at })
      .where('name', '=', name)
      .execute();
    return updated;
  });
  log(deps, scope, 'updated', row);
  return view(deps, row);
}

/** Deletes the webhook. Buttons that use it stay, unavailable. Works while the feature is off. */
export async function deleteProjectWebhook(
  deps: AppDeps,
  scope: ViewerScope,
  projectId: string,
  name: string,
): Promise<void> {
  const row = await asOwner(deps, scope, projectId, async (trx) => {
    const current = await findRow(trx, projectId, name);
    await trx.deleteFrom('project_webhooks').where('name', '=', name).execute();
    return current;
  });
  log(deps, scope, 'deleted', row);
}
