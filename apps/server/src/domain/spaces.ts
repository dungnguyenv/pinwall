import type { Context } from 'hono';
import { type Expression, type SqlBool, sql, type Transaction } from 'kysely';
import type { AppEnv } from '../app.ts';
import { authOf } from '../auth/guards.ts';
import { MAX_IDP_STALENESS_MS } from '../auth/oidc/gate.ts';
import type { Db } from '../auth/passkeys.ts';
import { effectiveRole } from '../auth/roles.ts';
import type { Config, Visibility } from '../config/types.ts';
import type { DbDialect } from '../db/connect.ts';
import type { Database, MemberRole, ProjectRow, UserRow } from '../db/schema.ts';
import type { AppDeps } from '../deps.ts';
import { type AppError, forbidden, notFound } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { newId } from '../lib/ids.ts';
import { ensureDefaultProject } from './projects.ts';
import {
  type EveryoneRule,
  type EveryoneSight,
  everyoneProjects,
  personalViewer,
  visibleCondition,
} from './visible-condition.ts';

// Lives in visible-condition.ts, where the database layer can load it, and is part of this API.
export { type EveryoneRule, type EveryoneSight, visibleCondition };

/** What someone is to a project they can see. */
export type ProjectRole = 'owner' | MemberRole;

/**
 * Whose view a lookup serves: a signed-in person, in the instance's visibility mode, with the
 * instance's rule for projects visible to everyone.
 */
export type ViewerScope = {
  kind: 'viewer';
  user: UserRow;
  visibility: Visibility;
  admin: boolean;
  everyone: EveryoneSight;
};

/**
 * Pinwall itself, which sees every project. `SYSTEM_SCOPE` is the only value of it, so a function
 * that takes this type, not `Scope`, can be called only by a file that guard allows.
 */
export type SystemScope = { readonly kind: 'system' };

/** A viewer, or the system. */
export type Scope = ViewerScope | SystemScope;

/**
 * Access without a viewer. Only the files `test/spaces/scope-guard.test.ts` allows may use it,
 * each bound to something else that grants access (a share link) or serving the whole instance.
 */
export const SYSTEM_SCOPE: SystemScope = Object.freeze({ kind: 'system' });

/**
 * `user`'s scope in the instance's mode: for callers without a request (MCP tools, upload URLs,
 * live streams) and for functions handed the acting person.
 */
export function scopeForUser(deps: AppDeps, user: UserRow): ViewerScope {
  return {
    kind: 'viewer',
    user,
    visibility: deps.config.visibility,
    admin: effectiveRole(user) === 'admin',
    everyone: everyoneSight(deps.config, deps.clock.now()),
  };
}

/**
 * The instance's `EveryoneRule` as `everyoneProjects` reads it at `now`: the times after which an
 * IdP owner's last check must fall to be current (`idpAccessDeadline`), with a refresh token and
 * without one.
 */
export function everyoneSight(
  config: Pick<Config, 'visibility' | 'everyoneProjects' | 'shareLinks' | 'access'>,
  now: number,
): EveryoneSight {
  const rule = everyoneRule(config);
  if (rule === 'off') return 'off';
  return {
    rule,
    checkedAfterWithRefresh: now - MAX_IDP_STALENESS_MS,
    checkedAfterWithout: now - config.access.recheckIntervalMs,
  };
}

/**
 * The instance's `EveryoneRule`: 'off' unless `PINWALL_EVERYONE_PROJECTS` is on in `personal`
 * mode; then 'approved' where exposing content needs an admin's approval, else 'any'.
 */
export function everyoneRule(
  config: Pick<Config, 'visibility' | 'everyoneProjects' | 'shareLinks'>,
): EveryoneRule {
  if (config.visibility !== 'personal' || !config.everyoneProjects) return 'off';
  return config.shareLinks === 'approved' ? 'approved' : 'any';
}

/** The scope of the person making the request (401 when nobody is signed in). */
export function scopeOf(c: Context<AppEnv>): ViewerScope {
  return scopeForUser(c.var.deps, authOf(c).user);
}

/** Team mode or SYSTEM_SCOPE: no condition, every role 'owner', the 1.0 rules. */
export function seesAll(scope: Scope): boolean {
  return personalViewer(scope) === null;
}

/** `qb` limited to what the viewer may see, or `qb` itself when the scope sees everything. */
export function whereVisible<QB extends { where(e: Expression<SqlBool>): QB }>(
  qb: QB,
  scope: Scope,
  projectIdColumn: string,
): QB {
  const condition = visibleCondition(scope, projectIdColumn);
  return condition === null ? qb : qb.where(condition);
}

/** A project row read together with the viewer's membership and whether everyone sees it. */
type StandingRow = {
  owner_id: string | null;
  member_role: MemberRole | null;
  everyone: number | string | boolean | null;
};

/**
 * The role in a project row read together with the viewer's membership, or null for none. The
 * owner is the owner and a member keeps their role; anyone else views a project visible to
 * everyone.
 */
function roleFrom(row: StandingRow, userId: string): ProjectRole | null {
  if (row.owner_id === userId) return 'owner';
  if (row.member_role !== null) return row.member_role;
  return isEveryone(row) ? 'viewer' : null;
}

/** Whether the row's project is visible to everyone now; Postgres may hand the flag over as text. */
function isEveryone(row: StandingRow): boolean {
  return Number(row.everyone) === 1;
}

/**
 * Projects, each with the viewer's membership role in it (null when not a member), and
 * `everyone` 1 when it is visible to everyone under `sight` (else 0).
 */
function projectsWithMembership(db: Db, userId: string, sight: EveryoneSight) {
  const everyone = everyoneProjects(sight);
  return db
    .selectFrom('projects')
    .leftJoin('project_members', (join) =>
      join
        .onRef('project_members.project_id', '=', 'projects.id')
        .on('project_members.user_id', '=', userId),
    )
    .select([
      'projects.id',
      'projects.owner_id',
      'project_members.role as member_role',
      (everyone === null
        ? sql<number>`0`
        : sql<number>`case when projects.id in (${everyone}) then 1 else 0 end`
      ).as('everyone'),
    ]);
}

/**
 * The viewer's role in a project they can see. A project they cannot see answers as a missing
 * one: 404 `project.notFound`. Team mode and the system: 'owner', without a query.
 */
export async function roleIn(db: Db, scope: Scope, projectId: string): Promise<ProjectRole> {
  const userId = personalViewer(scope);
  if (userId === null || scope.kind !== 'viewer') return 'owner';
  const row = await projectsWithMembership(db, userId, scope.everyone)
    .where('projects.id', '=', projectId)
    .executeTakeFirst();
  const role = row === undefined ? null : roleFrom(row, userId);
  if (role === null) throw notFound(t('project.notFound'));
  return role;
}

/**
 * Whether the project's owner sees the viewer's email: they are the owner, or a member the owner
 * let in. Not someone who sees the project only because everyone may.
 */
export async function ownerKnowsEmail(
  db: Db,
  scope: ViewerScope,
  projectId: string,
): Promise<boolean> {
  return (await rolesIn(db, { ...scope, everyone: 'off' }, [projectId])).has(projectId);
}

/**
 * The viewer's role in each of `projectIds` they can see; the others are left out. Team mode and
 * the system: 'owner' for each, without a query.
 */
export async function rolesIn(
  db: Db,
  scope: Scope,
  projectIds: readonly string[],
): Promise<Map<string, ProjectRole>> {
  const standings = await standingsIn(db, scope, projectIds);
  return new Map([...standings].map(([id, standing]) => [id, standing.role]));
}

/** What the viewer is to a project they see, and whether everyone who signs in sees it now. */
export interface ProjectStanding {
  role: ProjectRole;
  everyone: boolean;
}

/**
 * `rolesIn`, with whether each project is visible to everyone now (in effect: the owner chose so
 * and the instance's rule lets their projects be). Team mode and the system: 'owner' and false
 * for each, without a query.
 */
export async function standingsIn(
  db: Db,
  scope: Scope,
  projectIds: readonly string[],
): Promise<Map<string, ProjectStanding>> {
  const userId = personalViewer(scope);
  if (userId === null || scope.kind !== 'viewer') {
    return new Map(projectIds.map((id) => [id, { role: 'owner', everyone: false }]));
  }
  if (projectIds.length === 0) return new Map();
  const rows = await projectsWithMembership(db, userId, scope.everyone)
    .where('projects.id', 'in', projectIds)
    .execute();
  const standings = new Map<string, ProjectStanding>();
  for (const row of rows) {
    const role = roleFrom(row, userId);
    if (role !== null) standings.set(row.id, { role, everyone: isEveryone(row) });
  }
  return standings;
}

/**
 * Postgres: the project row FOR UPDATE until `trx` ends, so changes to one project's membership
 * take turns, with each other and with the writes that hold the project (`holdProject`).
 * SQLite: nothing, as a transaction already has the database to itself.
 */
export async function lockProject(
  trx: Transaction<Database>,
  dialect: DbDialect,
  projectId: string,
): Promise<void> {
  if (dialect !== 'postgres') return;
  await trx.selectFrom('projects').select('id').where('id', '=', projectId).forUpdate().execute();
}

/**
 * Postgres in personal mode: the project row FOR SHARE until `trx` ends, for any scope (the
 * system's deletions too), so a membership change (`lockProject`) and this transaction take
 * turns. Otherwise nothing: SQLite runs one transaction at a time, and team mode has no
 * membership changes. Call it after the artifact lock, before writing.
 */
export async function holdProject(
  trx: Transaction<Database>,
  dialect: DbDialect,
  visibility: Visibility,
  projectId: string,
): Promise<void> {
  if (dialect !== 'postgres' || visibility !== 'personal') return;
  await trx.selectFrom('projects').select('id').where('id', '=', projectId).forShare().execute();
}

/**
 * `roleIn` for a write in `trx`: `holdProject` for a personal viewer, then `roleIn` as a later
 * statement. On Postgres that statement reads what has committed by then, so a membership change
 * that committed while the hold waited is seen; a role read in the locking statement would not
 * see it. Team mode and the system: 'owner', without a query.
 */
export async function holdRoleIn(
  trx: Transaction<Database>,
  dialect: DbDialect,
  scope: Scope,
  projectId: string,
): Promise<ProjectRole> {
  if (personalViewer(scope) !== null) await holdProject(trx, dialect, 'personal', projectId);
  return roleIn(trx, scope, projectId);
}

export type SpaceAction =
  | 'comment'
  | 'publish'
  | 'editArtifact'
  | 'deleteArtifact'
  | 'deleteOthersComment'
  | 'createShareLink'
  | 'revokeShareLink'
  | 'manageProject'
  | 'manageFolders'
  | 'manageMembers'
  | 'manageWebhooks';

/** 'own': only on what the person published (an artifact or version) or made (a link). */
type Allowed = 'yes' | 'own' | 'no';

/** Spec §4.3: what each role may change in a project it sees, in `personal` mode. */
const ALLOWED: Record<SpaceAction, Record<ProjectRole, Allowed>> = {
  comment: { owner: 'yes', editor: 'yes', viewer: 'yes' },
  publish: { owner: 'yes', editor: 'yes', viewer: 'no' },
  editArtifact: { owner: 'yes', editor: 'own', viewer: 'no' },
  deleteArtifact: { owner: 'yes', editor: 'own', viewer: 'no' },
  deleteOthersComment: { owner: 'yes', editor: 'no', viewer: 'no' },
  createShareLink: { owner: 'yes', editor: 'yes', viewer: 'no' },
  revokeShareLink: { owner: 'yes', editor: 'own', viewer: 'no' },
  manageProject: { owner: 'yes', editor: 'no', viewer: 'no' },
  // Folders only group: deleting one deletes no artifact (spec 2026-12-03 §4).
  manageFolders: { owner: 'yes', editor: 'yes', viewer: 'no' },
  manageMembers: { owner: 'yes', editor: 'no', viewer: 'no' },
  manageWebhooks: { owner: 'yes', editor: 'no', viewer: 'no' },
};

/**
 * Whether `role` may do `action`. Where only their own work counts, `ctx` says who published
 * (or made) it and who asks.
 */
export function can(
  role: ProjectRole,
  action: SpaceAction,
  ctx: { publishedBy?: string | null; userId?: string } = {},
): boolean {
  const allowed = ALLOWED[action][role];
  if (allowed !== 'own') return allowed === 'yes';
  return typeof ctx.publishedBy === 'string' && ctx.publishedBy === ctx.userId;
}

/** 403 for a role that sees the project but may not do `action` in it. */
export function forbiddenRole(action: SpaceAction): AppError {
  return forbidden(t(`spaces.role.${action}`), { reason: 'role' });
}

/**
 * seesAll: returns (the module's 1.0 rule applies); personal: throws forbiddenRole(action) unless
 * can().
 */
export function assertCan(
  scope: Scope,
  role: ProjectRole,
  action: SpaceAction,
  ctx?: { publishedBy?: string | null; userId?: string },
): void {
  if (seesAll(scope)) return;
  if (!can(role, action, ctx)) throw forbiddenRole(action);
}

/** The oldest is_default = 1 project (created_at, id): team mode's shared default. */
export async function teamDefaultProject(db: Db): Promise<ProjectRow | undefined> {
  return db
    .selectFrom('projects')
    .selectAll()
    .where('is_default', '=', 1)
    .orderBy('created_at')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
}

/** `userId`'s own default project, if they have one (at most one, by a unique index). */
function ownDefaultProject(db: Db, userId: string): Promise<ProjectRow | undefined> {
  return db
    .selectFrom('projects')
    .selectAll()
    .where('owner_id', '=', userId)
    .where('is_default', '=', 1)
    .executeTakeFirst();
}

/**
 * Gives `userId` the oldest default project that nobody owns and that holds no artifact (the
 * 1.0 default on a fresh instance), unless someone takes it first or they have a default already.
 * Returns it, or undefined when there was none to take.
 */
async function adoptDefaultProject(db: Db, userId: string): Promise<ProjectRow | undefined> {
  const candidate = await db
    .selectFrom('projects')
    .selectAll()
    .where('is_default', '=', 1)
    .where('owner_id', 'is', null)
    .where(({ exists, not, selectFrom }) =>
      not(
        exists(
          selectFrom('artifacts')
            .select('artifacts.id')
            .whereRef('artifacts.project_id', '=', 'projects.id'),
        ),
      ),
    )
    .orderBy('created_at')
    .orderBy('id')
    .limit(1)
    .executeTakeFirst();
  if (candidate === undefined) return undefined;
  const result = await db
    .updateTable('projects')
    .set({ owner_id: userId })
    .where('id', '=', candidate.id)
    .where('owner_id', 'is', null)
    // A default another call made for them meanwhile: one default per owner.
    .where(({ exists, not, selectFrom }) =>
      not(
        exists(
          selectFrom('projects as own')
            .select('own.id')
            .where('own.owner_id', '=', userId)
            .where('own.is_default', '=', 1),
        ),
      ),
    )
    .executeTakeFirst();
  return Number(result.numUpdatedRows) === 1 ? { ...candidate, owner_id: userId } : undefined;
}

/**
 * The project a publish without a project goes to, and the library's first. Team mode and the
 * system: the shared default, created when there is none. A personal viewer: their own, else
 * the unowned default of a fresh instance if it is still empty, else a new one. Safe to call at
 * the same time for one person: they still end up with one.
 */
export async function defaultProjectFor(deps: AppDeps, scope: Scope): Promise<ProjectRow> {
  const { db } = deps.db;
  const userId = personalViewer(scope);
  if (userId === null) return (await teamDefaultProject(db)) ?? ensureDefaultProject(deps);

  const own = await ownDefaultProject(db, userId);
  if (own !== undefined) return own;
  const adopted = await adoptDefaultProject(db, userId);
  if (adopted !== undefined) return adopted;

  const now = deps.clock.now();
  await db
    .insertInto('projects')
    .values({
      id: newId('prj'),
      name: t('project.defaultName'),
      instructions: '',
      is_default: 1,
      archived_at: null,
      owner_id: userId,
      created_by: userId,
      created_at: now,
      updated_at: now,
    })
    // Another call for the same person may have made or adopted one first: then it is theirs.
    // The target names the partial unique index by its predicate, which must be the literal 1:
    // a bound parameter matches no index on SQLite.
    .onConflict((oc) => oc.column('owner_id').where('is_default', '=', sql.lit(1)).doNothing())
    .execute();
  const made = await ownDefaultProject(db, userId);
  if (made === undefined) throw new Error(`No default project for ${userId} after creating one`);
  return made;
}
