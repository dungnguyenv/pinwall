import { afterEach, describe, expect, test } from 'vitest';
import { findWebhookInScope, webhooksInScope } from '../../src/webhooks/scope.ts';
import { createSignedInUser } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';

const hook = (name: string, owners?: string[]) => ({
  name,
  url: `https://hooks.example.test/${name}`,
  ...(owners === undefined ? {} : { owners }),
});

const env = (visibility: 'personal' | undefined, webhooks: unknown[]) => ({
  ...(visibility === undefined ? {} : { PINWALL_VISIBILITY: visibility }),
  PINWALL_WEBHOOKS: JSON.stringify({ webhooks }),
});

describe.each(dialects)('webhook scope on %s', (dialect) => {
  let ctx: TestContext;
  afterEach(() => ctx.close());

  /** An oidc user whose email is known up front, so the config can name it as an owner. */
  async function userWithEmail(email: string | null, verified = true) {
    const signed = await createSignedInUser(ctx, { kind: 'oidc' });
    await ctx.deps.db.db
      .updateTable('users')
      .set({ email, email_verified: verified ? 1 : 0 })
      .where('id', '=', signed.user.id)
      .execute();
    return signed.user;
  }

  test('personal mode keeps the webhooks that name the project owner', async () => {
    ctx = await createTestContext({
      dialect,
      env: env('personal', [
        hook('mine', ['ada@example.test']),
        hook('both', ['bob@example.test', 'ADA@example.test']),
        hook('theirs', ['bob@example.test']),
      ]),
    });
    const ada = await userWithEmail('Ada@Example.test');
    const { artifact } = await publishFiles(ctx, ada, { 'index.html': '<p>x</p>' });
    const db = ctx.deps.db.db;
    const names = (await webhooksInScope(ctx.deps, db, artifact.project_id)).map((w) => w.name);
    expect(names).toEqual(['mine', 'both']);
    expect((await findWebhookInScope(ctx.deps, db, artifact.project_id, 'both'))?.name).toBe(
      'both',
    );
    expect(await findWebhookInScope(ctx.deps, db, artifact.project_id, 'theirs')).toBeUndefined();
    expect(await findWebhookInScope(ctx.deps, db, artifact.project_id, 'nope')).toBeUndefined();
  });

  test('an owner without a verified email gets no webhook', async () => {
    ctx = await createTestContext({
      dialect,
      env: env('personal', [hook('mine', ['ada@example.test'])]),
    });
    const db = ctx.deps.db.db;
    const unverified = await userWithEmail('ada@example.test', false);
    const noEmail = await userWithEmail(null);
    for (const user of [unverified, noEmail]) {
      const { artifact } = await publishFiles(ctx, user, { 'index.html': '<p>x</p>' });
      expect(await webhooksInScope(ctx.deps, db, artifact.project_id)).toEqual([]);
    }
  });

  test('a project without an owner, or that does not exist, gets none in personal mode', async () => {
    ctx = await createTestContext({
      dialect,
      env: env('personal', [hook('mine', ['ada@example.test'])]),
    });
    const db = ctx.deps.db.db;
    expect(await webhooksInScope(ctx.deps, db, 'prj_missing')).toEqual([]);
    const ada = await userWithEmail('ada@example.test');
    const { artifact } = await publishFiles(ctx, ada, { 'index.html': '<p>x</p>' });
    await db
      .updateTable('projects')
      .set({ owner_id: null })
      .where('id', '=', artifact.project_id)
      .execute();
    expect(await webhooksInScope(ctx.deps, db, artifact.project_id)).toEqual([]);
  });

  test('team mode returns every webhook', async () => {
    ctx = await createTestContext({
      dialect,
      env: env(undefined, [hook('one'), hook('two')]),
    });
    const user = await createSignedInUser(ctx);
    const { artifact } = await publishFiles(ctx, user.user, { 'index.html': '<p>x</p>' });
    const db = ctx.deps.db.db;
    expect((await webhooksInScope(ctx.deps, db, artifact.project_id)).map((w) => w.name)).toEqual([
      'one',
      'two',
    ]);
    expect((await findWebhookInScope(ctx.deps, db, artifact.project_id, 'two'))?.name).toBe('two');
  });
});
