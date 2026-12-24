import type { Db } from '../auth/passkeys.ts';
import type { WebhookConfig } from '../config/types.ts';
import type { AppDeps } from '../deps.ts';
import { usableProjectWebhooks } from '../domain/project-webhooks.ts';

/** A webhook to send. */
export interface ScopedWebhook extends WebhookConfig {
  /** The project's owner added it, not the admin: it may reach public addresses only. */
  publicOnly: boolean;
}

/**
 * The webhooks usable on a project: the admin's, in the order of the config, then those the
 * project's owner added. Team mode: all of the admin's. Personal mode: those of the admin's whose
 * `owners` include the project owner's verified email (owners are lowercased by the config), so
 * none of them when the project has no owner or its owner has no verified email.
 */
export async function webhooksInScope(
  deps: AppDeps,
  db: Db,
  projectId: string,
): Promise<ScopedWebhook[]> {
  const [configured, added] = [
    await configuredInScope(deps, db, projectId),
    await usableProjectWebhooks(deps, db, projectId),
  ];
  return [
    ...configured.map((webhook) => ({ ...webhook, publicOnly: false })),
    ...added.map((webhook) => ({ ...webhook, publicOnly: true })),
  ];
}

async function configuredInScope(
  deps: AppDeps,
  db: Db,
  projectId: string,
): Promise<WebhookConfig[]> {
  const { webhooks, visibility } = deps.config;
  if (visibility === 'team' || webhooks.length === 0) return webhooks;
  const owner = await db
    .selectFrom('projects')
    .innerJoin('users', 'users.id', 'projects.owner_id')
    .select(['users.email', 'users.email_verified'])
    .where('projects.id', '=', projectId)
    .executeTakeFirst();
  if (owner === undefined || owner.email === null || Number(owner.email_verified) !== 1) return [];
  const email = owner.email.toLowerCase();
  return webhooks.filter((webhook) => webhook.owners.includes(email));
}

/** The webhook called `name` if the project may use it. */
export async function findWebhookInScope(
  deps: AppDeps,
  db: Db,
  projectId: string,
  name: string,
): Promise<ScopedWebhook | undefined> {
  return (await webhooksInScope(deps, db, projectId)).find((webhook) => webhook.name === name);
}
