import type { MemberCandidate, ProjectMember } from '@pinwall/shared';
import type { Transaction } from 'kysely';
import type { Db } from '../auth/passkeys.ts';
import { countAttempt, RATE_RULES } from '../auth/rate-limits.ts';
import { hasAccess } from '../auth/roles.ts';
import { revokeProjectGrants } from '../content/grants.ts';
import type { DbDialect } from '../db/connect.ts';
import type { Database, MemberRole, ProjectMemberRow, UserRow } from '../db/schema.ts';
import type { AppDeps } from '../deps.ts';
import { badRequest, conflict, notFound } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { revokeUploadSessionsFor } from '../publish/sessions.ts';
import { endShareLinkStreams, recheckViewerStreams } from './live.ts';
import { revokeProjectPersonalStorageGrants } from './personal-storage.ts';
import { revokeProjectShareLinksOf } from './shares.ts';
import {
  assertCan,
  holdRoleIn,
  lockProject,
  roleIn,
  type Scope,
  seesAll,
  type ViewerScope,
} from './spaces.ts';

/**
 * Members exist only in `personal` mode: any other scope (team mode, the system) gets the answer
 * of a missing project.
 */
function personalScope(scope: Scope): ViewerScope {
  if (scope.kind === 'viewer' && !seesAll(scope)) return scope;
  throw notFound(t('project.notFound'));
}

const notMember = () => notFound(t('spaces.members.notMember'));

/**
 * Takes the project for an owner's membership change (lockProject), then reads the viewer's role
 * again and refuses as the check before the lock does unless they still manage its members: a
 * change of owner that held the lock (M12's transfer) may have committed in between.
 */
async function lockAsManager(
  trx: Transaction<Database>,
  dialect: DbDialect,
  viewer: ViewerScope,
  projectId: string,
): Promise<void> {
  await lockProject(trx, dialect, projectId);
  assertCan(viewer, await holdRoleIn(trx, dialect, viewer, projectId), 'manageMembers');
}

/** The members of `projectId`, each with their account's name and email. */
function memberRows(db: Db, projectId: string) {
  return db
    .selectFrom('project_members')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select([
      'project_members.user_id',
      'project_members.role',
      'project_members.created_at',
      'users.name',
      'users.email',
    ])
    .where('project_members.project_id', '=', projectId);
}

type MemberRow = Pick<ProjectMemberRow, 'user_id' | 'role' | 'created_at'> &
  Pick<UserRow, 'name' | 'email'>;

/** A member as the API shows them; only the owner's view carries their email. */
function toMember(row: MemberRow, ownersView: boolean): ProjectMember {
  return {
    user: { id: row.user_id, name: row.name, email: ownersView ? row.email : null },
    role: row.role,
    added_at: row.created_at,
  };
}

/**
 * The members of a project the viewer owns or is a member of, oldest first (then by user id),
 * without the owner. Only the owner sees their emails. A project the viewer does not see answers
 * 404, as a missing one does.
 */
export async function listMembers(
  deps: AppDeps,
  scope: Scope,
  projectId: string,
): Promise<ProjectMember[]> {
  const { db } = deps.db;
  const role = await roleIn(db, personalScope(scope), projectId);
  const rows = await memberRows(db, projectId)
    .orderBy('project_members.created_at')
    .orderBy('project_members.user_id')
    .execute();
  return rows.map((row) => toMember(row, role === 'owner'));
}

/**
 * The owner gives the member `userId` another role; giving the role they have changes nothing.
 * An editor made a viewer loses the share links they made on the project's artifacts (revoked,
 * with what those links opened and their live streams), and nothing else: a viewer makes no
 * links. Returns the member in the owner's view. Someone who is not a member answers 404.
 */
export async function setMemberRole(
  deps: AppDeps,
  scope: Scope,
  projectId: string,
  userId: string,
  role: MemberRole,
): Promise<ProjectMember> {
  const { db, dialect } = deps.db;
  const viewer = personalScope(scope);
  assertCan(viewer, await roleIn(db, viewer, projectId), 'manageMembers');
  const { member, linkIds } = await db.transaction().execute(async (trx) => {
    await lockAsManager(trx, dialect, viewer, projectId);
    const row = await memberRows(trx, projectId)
      .where('project_members.user_id', '=', userId)
      .executeTakeFirst();
    if (row === undefined) throw notMember();
    let linkIds: string[] = [];
    if (row.role !== role) {
      await trx
        .updateTable('project_members')
        .set({ role })
        .where('project_id', '=', projectId)
        .where('user_id', '=', userId)
        .execute();
      if (row.role === 'editor' && role === 'viewer') {
        linkIds = await revokeProjectShareLinksOf(trx, userId, projectId, deps.clock.now());
      }
    }
    return { member: toMember({ ...row, role }, true), linkIds };
  });
  for (const linkId of linkIds) endShareLinkStreams(deps, linkId);
  return member;
}

/**
 * The owner removes `userId`, or a member removes themselves (leaves), with the effects of
 * `endProjectAccess` and `finishEndedAccess`: what the person could reach in the project through
 * earlier grants, links, streams and upload URLs ends at once. Their comments and artifacts stay.
 * Someone who is not a member answers 404, and so does the owner leaving their own project.
 */
export async function removeMember(
  deps: AppDeps,
  scope: Scope,
  projectId: string,
  userId: string,
): Promise<void> {
  const { db, dialect } = deps.db;
  const viewer = personalScope(scope);
  const role = await roleIn(db, viewer, projectId);
  if (userId !== viewer.user.id) assertCan(viewer, role, 'manageMembers');
  const ended = await db.transaction().execute(async (trx) => {
    if (userId === viewer.user.id) await lockProject(trx, dialect, projectId);
    else await lockAsManager(trx, dialect, viewer, projectId);
    const result = await trx
      .deleteFrom('project_members')
      .where('project_id', '=', projectId)
      .where('user_id', '=', userId)
      .executeTakeFirst();
    if (Number(result.numDeletedRows) === 0) throw notMember();
    return endProjectAccess(trx, projectId, userId, deps.clock.now());
  });
  await finishEndedAccess(deps, ended);
}

/** What `endProjectAccess` ended, for `finishEndedAccess` to finish once it has committed. */
export interface EndedAccess {
  userId: string;
  projectId: string;
  /** The share links revoked, whose live streams are still open. */
  linkIds: string[];
  /** The project's artifacts: the person's upload URLs for a new version of one go too. */
  artifactIds: string[];
}

/**
 * Spec §4.3 removal, in the transaction that holds the project (lockProject): the person's links
 * on its artifacts, one artifact at a time in id order, then their grants on its versions. Locks
 * no artifact row. A write, and a "Revoke now", block or IdP drop of the same person
 * (`revokeShareLinksOf`), hold an artifact and then its project before they touch that
 * artifact's links, so each takes turns with this transaction at the project. The person's
 * grants, which "Revoke now" ends whether or not it held the project, go in token order on both
 * sides.
 */
export async function endProjectAccess(
  trx: Transaction<Database>,
  projectId: string,
  userId: string,
  now: number,
): Promise<EndedAccess> {
  const linkIds = await revokeProjectShareLinksOf(trx, userId, projectId, now);
  await revokeProjectGrants(trx, userId, projectId, now);
  await revokeProjectPersonalStorageGrants(trx, userId, projectId);
  const artifacts = await trx
    .selectFrom('artifacts')
    .select('id')
    .where('project_id', '=', projectId)
    .execute();
  return { userId, projectId, linkIds, artifactIds: artifacts.map((artifact) => artifact.id) };
}

/**
 * After commit: ends the revoked links' streams, makes the person's member streams check their
 * sight (those on the project's artifacts end), and drops their unused upload URLs into the
 * project.
 */
export async function finishEndedAccess(deps: AppDeps, ended: EndedAccess): Promise<void> {
  for (const linkId of ended.linkIds) endShareLinkStreams(deps, linkId);
  recheckViewerStreams(deps, ended.userId);
  await revokeUploadSessionsFor(deps, ended.userId, {
    projectId: ended.projectId,
    artifactIds: ended.artifactIds,
  });
}

/**
 * Active users (hasAccess) whose email equals `email` ignoring letter case: the owner account,
 * and OIDC accounts with a verified email. Oldest first (created_at, id). Both sides go through
 * the database's `lower`, which on SQLite folds ASCII letters only.
 */
export async function findUsersByEmail(db: Db, email: string): Promise<UserRow[]> {
  const rows = await db
    .selectFrom('users')
    .selectAll()
    .where((eb) => eb(eb.fn('lower', ['email']), '=', eb.fn('lower', [eb.val(email)])))
    .where((eb) => eb.or([eb('kind', '=', 'owner'), eb('email_verified', '=', 1)]))
    .orderBy('created_at')
    .orderBy('id')
    .execute();
  return rows.filter(hasAccess);
}

const noAccount = () => notFound(t('spaces.members.noAccount'), { field: 'email' });

const candidate = (user: UserRow): MemberCandidate => ({
  user_id: user.id,
  name: user.name,
  kind: user.kind,
});

/**
 * The account to add among `matches`: the one `userId` names, else the only one. None (or a
 * `userId` that is not among them) answers like an unknown email; several without a `userId`
 * answer 409 with every match as a candidate.
 */
function pickAccount(matches: UserRow[], userId: string | null): UserRow {
  if (userId !== null) {
    const picked = matches.find((user) => user.id === userId);
    if (picked === undefined) throw noAccount();
    return picked;
  }
  const [only, ...others] = matches;
  if (only === undefined) throw noAccount();
  if (others.length > 0) {
    throw conflict(t('spaces.members.severalAccounts'), {
      reason: 'several_accounts',
      candidates: matches.map(candidate),
    });
  }
  return only;
}

/**
 * Whether `viewer` already knows every account in `matches` (the accounts using `email` that the
 * answer can be about), so that it shows them nothing new: an admin sees every account's email in
 * user management, and an owner sees the emails of the members of their projects (and knows
 * their own). No match is never known: that answer says no account uses the email.
 *
 * For anyone but an admin it runs the same query whatever `matches` holds, so how long a refusal
 * takes does not tell an owner whose hour is used up whether the email has an account.
 *
 * Bounded leak, by design: once a person's hour is used up, a 429 for the email of someone they
 * know, sent without a `user_id` (where the lookup would have been free), says that an account
 * they do not know uses it too. That is one bit per member email they already see, never about an
 * email they have not.
 */
async function knowsAll(
  db: Db,
  viewer: ViewerScope,
  email: string,
  matches: UserRow[],
): Promise<boolean> {
  if (viewer.admin) return true;
  const members = await db
    .selectFrom('project_members')
    .innerJoin('projects', 'projects.id', 'project_members.project_id')
    .innerJoin('users', 'users.id', 'project_members.user_id')
    .select('project_members.user_id')
    .distinct()
    .where('projects.owner_id', '=', viewer.user.id)
    .where((eb) => eb(eb.fn('lower', ['users.email']), '=', eb.fn('lower', [eb.val(email)])))
    .execute();
  const known = new Set([viewer.user.id, ...members.map((row) => row.user_id)]);
  return matches.length > 0 && matches.every((user) => known.has(user.id));
}

/**
 * The owner lets the person with `email` into the project with `role`. The accounts are looked
 * up only once the viewer is known to be the owner: anyone else learns nothing about emails.
 * When several accounts use the email, `userId` picks one of them. Returns the new member in the
 * owner's view.
 *
 * The add counts against the owner's `memberLookup` limit unless they already know every account
 * that uses the email (knowsAll), so adding the people of one project to the next is not slowed
 * down. It counts before any answer about the email, refusals included.
 */
export async function addMember(
  deps: AppDeps,
  scope: Scope,
  projectId: string,
  p: { email: string; role: MemberRole; userId: string | null },
): Promise<ProjectMember> {
  const { db, dialect } = deps.db;
  const viewer = personalScope(scope);
  assertCan(viewer, await roleIn(db, viewer, projectId), 'manageMembers');
  const matches = await findUsersByEmail(db, p.email);
  // With `userId` the answer is about that account alone (pickAccount), so only it must be known.
  const named = p.userId === null ? matches : matches.filter((user) => user.id === p.userId);
  if (!(await knowsAll(db, viewer, p.email, named))) {
    await countAttempt(deps, RATE_RULES.memberLookup, viewer.user.id);
  }
  const user = pickAccount(matches, p.userId);
  if (user.id === viewer.user.id) throw badRequest(t('spaces.members.self'), { field: 'email' });

  const now = deps.clock.now();
  await db.transaction().execute(async (trx) => {
    await lockAsManager(trx, dialect, viewer, projectId);
    const existing = await trx
      .selectFrom('project_members')
      .select('user_id')
      .where('project_id', '=', projectId)
      .where('user_id', '=', user.id)
      .executeTakeFirst();
    if (existing !== undefined) {
      throw conflict(t('spaces.members.already'), { reason: 'already_member' });
    }
    await trx
      .insertInto('project_members')
      .values({
        project_id: projectId,
        user_id: user.id,
        role: p.role,
        added_by: viewer.user.id,
        created_at: now,
      })
      .execute();
  });
  const row = {
    user_id: user.id,
    role: p.role,
    created_at: now,
    name: user.name,
    email: user.email,
  };
  return toMember(row, true);
}
