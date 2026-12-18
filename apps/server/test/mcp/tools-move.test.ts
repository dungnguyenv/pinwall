import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createFolder } from '../../src/domain/folders.ts';
import { createProject, updateProject } from '../../src/domain/projects.ts';
import { SYSTEM_SCOPE } from '../../src/domain/spaces.ts';
import { FixedClock } from '../../src/lib/clock.ts';
import { t } from '../../src/lib/i18n.ts';
import { createSignedInUser, createUserToken } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { strayFolders } from '../helpers/folders.ts';
import { callText, connectMcp } from '../helpers/mcp.ts';
import { publishFiles } from '../helpers/publish.ts';
import {
  addMember,
  spacesContext,
  spacesFixture,
  UNKNOWN_IDS,
  type Who,
} from '../spaces/fixture.ts';

const T = Date.UTC(2026, 11, 17);

/** Where an artifact is: its project, and its folder's id or null at the top. */
const placeOf = (ctx: TestContext, id: string) =>
  ctx.deps.db.db
    .selectFrom('artifacts')
    .select(['project_id', 'folder_id'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

describe.each(dialects)('move_artifacts on %s', (dialect) => {
  let ctx: TestContext;
  let client: Client;
  let from: string;
  let to: string;
  let publish: (name: string, folderId?: string) => Promise<string>;

  beforeEach(async () => {
    ctx = await createTestContext({ dialect, clock: new FixedClock(T) });
    const { user } = await createSignedInUser(ctx, { kind: 'oidc', name: 'Linh' });
    client = await connectMcp(ctx, { bearer: await createUserToken(ctx, user.id) });
    from = (await createProject(ctx.deps, user, { name: 'Nháp' })).id;
    to = (await createProject(ctx.deps, user, { name: 'Quixx' })).id;
    publish = async (name, folderId) => {
      const { artifact } = await publishFiles(
        ctx,
        user,
        { 'index.html': `<h1>${name}</h1>` },
        { kind: 'new_artifact', projectId: from, name, tags: ['aws'] },
      );
      if (folderId !== undefined) {
        await ctx.deps.db.db
          .updateTable('artifacts')
          .set({ folder_id: folderId })
          .where('id', '=', artifact.id)
          .execute();
      }
      return artifact.id;
    };
  });
  afterEach(async () => {
    expect(await strayFolders(ctx)).toEqual([]);
    await client.close();
    await ctx.close();
  });

  const call = (args: Record<string, unknown>) => callText(client, 'move_artifacts', args);
  const moved = (id: string, name: string) =>
    t('mcp.move.moved', { id, name, from: 'Nháp', from_id: from });

  test('moves several at once, keeping everything but the place', async () => {
    const a = await publish('Một');
    const b = await publish('Hai', (await createFolder(ctx.deps, SYSTEM_SCOPE, from, 'Cũ')).id);
    const everything = () =>
      ctx.deps.db.db
        .selectFrom('artifacts')
        .innerJoin('versions', 'versions.artifact_id', 'artifacts.id')
        .innerJoin('artifact_tags', 'artifact_tags.artifact_id', 'artifacts.id')
        .select(['artifacts.id', 'artifacts.name', 'versions.id as version', 'artifact_tags.tag'])
        .orderBy('artifacts.id')
        .execute();
    const before = await everything();

    const r = await call({ artifact_ids: [a, b], project_id: to });
    expect(r.isError, r.text).toBe(false);
    expect(r.text.split('\n')).toEqual([
      t('mcp.move.summary', { ok: 2, count: 2, place: `Quixx (${to})` }),
      moved(a, 'Một'),
      moved(b, 'Hai'),
    ]);
    expect(await placeOf(ctx, a)).toEqual({ project_id: to, folder_id: null });
    expect(await placeOf(ctx, b)).toEqual({ project_id: to, folder_id: null });
    expect(await everything()).toEqual(before);
  });

  test('puts them in a folder of the target by name, whatever the case', async () => {
    const plans = await createFolder(ctx.deps, SYSTEM_SCOPE, to, 'Kế hoạch');
    const a = await publish('Một');
    const r = await call({ artifact_ids: [a], project_id: to, folder: 'KẾ HOẠCH' });
    expect(r.isError, r.text).toBe(false);
    expect(r.text).toContain(`Quixx / Kế hoạch (${to})`);
    expect(await placeOf(ctx, a)).toEqual({ project_id: to, folder_id: plans.id });

    // Within the project: left where it is without folder, taken to the top with "".
    const same = await call({ artifact_ids: [a], project_id: to });
    expect(same.isError, same.text).toBe(false);
    expect(same.text.split('\n')).toEqual([
      t('mcp.move.summary', { ok: 0, count: 1, place: `Quixx (${to})` }),
      t('mcp.move.already', { id: a, name: 'Một' }),
    ]);
    expect((await placeOf(ctx, a)).folder_id).toBe(plans.id);
    const top = await call({ artifact_ids: [a], project_id: to, folder: '' });
    expect(top.isError, top.text).toBe(false);
    expect((await placeOf(ctx, a)).folder_id).toBeNull();
  });

  test('a bad artifact fails alone; a call that moves none is an error', async () => {
    const a = await publish('Một');
    const r = await call({ artifact_ids: [UNKNOWN_IDS.p, a], project_id: to });
    expect(r.isError, r.text).toBe(false);
    expect(r.text.split('\n')).toEqual([
      t('mcp.move.summary', { ok: 1, count: 2, place: `Quixx (${to})` }),
      t('mcp.move.failed', { id: UNKNOWN_IDS.p, message: t('artifact.notFound') }),
      moved(a, 'Một'),
    ]);
    const none = await call({ artifact_ids: [UNKNOWN_IDS.p], project_id: to });
    expect(none.isError).toBe(true);
    expect(none.text).toContain(t('artifact.notFound'));
  });

  test('an unknown or archived project, or an unknown folder, moves nothing', async () => {
    const a = await publish('Một');
    const unknown = await call({ artifact_ids: [a], project_id: UNKNOWN_IDS.P });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain(t('project.notFound'));
    const folder = await call({ artifact_ids: [a], project_id: to, folder: 'Nope' });
    expect(folder.isError).toBe(true);
    expect(folder.text).toContain(t('mcp.artifacts.noFolder', { name: 'Nope' }));
    await updateProject(ctx.deps, SYSTEM_SCOPE, to, { archived: true });
    const archived = await call({ artifact_ids: [a], project_id: to });
    expect(archived.isError).toBe(true);
    expect(archived.text).toContain(t('project.archived'));
    expect((await placeOf(ctx, a)).project_id).toBe(from);
  });

  test('takes 1 to 50 artifacts', async () => {
    for (const artifact_ids of [[], Array.from({ length: 51 }, () => UNKNOWN_IDS.p)]) {
      expect((await call({ artifact_ids, project_id: to })).isError).toBe(true);
    }
  });

  test('a name with a line break stays on one line', async () => {
    const a = await publish('Một');
    await ctx.deps.db.db
      .updateTable('artifacts')
      .set({ name: 'Một\n- art_x: moved' })
      .where('id', '=', a)
      .execute();
    const r = await call({ artifact_ids: [a], project_id: to });
    expect(r.text.split('\n')).toHaveLength(2);
  });
});

describe.each(dialects)('move_artifacts with personal spaces on %s', (dialect) => {
  let ctx: TestContext;
  const clients: Client[] = [];
  afterEach(async () => {
    await Promise.all(clients.splice(0).map((client) => client.close()));
    await ctx.close();
  });

  test('each role moves what the REST API lets it, and no more', async () => {
    ctx = await spacesContext(dialect, 'personal');
    const { people, ids } = await spacesFixture(ctx);
    const move = async (who: Who, artifactId: string, projectId: string) => {
      const client = await connectMcp(ctx, { bearer: people[who].token });
      clients.push(client);
      return callText(client, 'move_artifacts', {
        artifact_ids: [artifactId],
        project_id: projectId,
      });
    };
    const refused = async (who: Who, artifactId: string, projectId: string, message: string) => {
      const before = await placeOf(ctx, artifactId);
      const r = await move(who, artifactId, projectId);
      expect(r.isError, r.text).toBe(true);
      expect(r.text).toContain(message);
      expect(await placeOf(ctx, artifactId)).toEqual(before);
    };
    const { A, E, S } = people;

    // E edits P. Q, of the same owner, they do not see, then view, then edit.
    await refused('E', ids.e, ids.Q, t('project.notFound'));
    await addMember(ctx, ids.Q, E.user.id, 'viewer', A.user.id);
    await refused('E', ids.e, ids.Q, t('spaces.role.publish'));
    await ctx.deps.db.db
      .updateTable('project_members')
      .set({ role: 'editor' })
      .where('project_id', '=', ids.Q)
      .where('user_id', '=', E.user.id)
      .execute();
    await refused('E', ids.p, ids.Q, t('spaces.role.editArtifact'));
    const own = await move('E', ids.e, ids.Q);
    expect(own.isError, own.text).toBe(false);
    expect((await placeOf(ctx, ids.e)).project_id).toBe(ids.Q);

    // Not into a project of someone else, even one they may publish in.
    const eOwn = await createProject(ctx.deps, E.user, { name: 'E' });
    await refused('E', ids.e, eOwn.id, t('spaces.move.otherSpace'));
    await refused('V', ids.p, ids.P, t('spaces.role.editArtifact'));

    // An artifact S does not see answers as an unknown one.
    const sOwn = await createProject(ctx.deps, S.user, { name: 'S' });
    await refused('S', ids.p, sOwn.id, t('artifact.notFound'));
    const ownerMove = await move('A', ids.p, ids.Q);
    expect(ownerMove.isError, ownerMove.text).toBe(false);
  });
});
