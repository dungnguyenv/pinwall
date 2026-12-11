import { WebhookList } from '@pinwall/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { createSignedInUser } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';
import { restClient } from '../helpers/rest.ts';

const SECRET_PATH = '/services/T0/B0/s3cr3t-token';
const SECRET_HEADER = 'Bearer header-secret-value';
const OWNER_EMAIL = 'ada@example.test';

const webhooks = (list: unknown[]) => ({ PINWALL_WEBHOOKS: JSON.stringify({ webhooks: list }) });

describe.each(dialects)('GET /webhooks on %s', (dialect) => {
  let ctx: TestContext;
  afterEach(() => ctx.close());

  /** An oidc user whose email the config can name before the user exists. */
  async function userWithEmail(email: string | null, verified = true) {
    const signed = await createSignedInUser(ctx, { kind: 'oidc' });
    await ctx.deps.db.db
      .updateTable('users')
      .set({ email, email_verified: verified ? 1 : 0 })
      .where('id', '=', signed.user.id)
      .execute();
    return signed;
  }

  const personal = (list: unknown[]) =>
    createTestContext({
      dialect,
      env: { PINWALL_VISIBILITY: 'personal', ...webhooks(list) },
    });

  const mine = {
    name: 'ship-it',
    title: 'Ship it',
    url: `https://hooks.example.test${SECRET_PATH}`,
    headers: { authorization: SECRET_HEADER },
    body: { text: 'hello' },
    owners: [OWNER_EMAIL],
  };

  test('lists only webhooks whose owners include the project owner', async () => {
    ctx = await personal([
      mine,
      { name: 'other', url: 'https://hooks.example.test/other', owners: ['bob@example.test'] },
    ]);
    const owner = await userWithEmail(OWNER_EMAIL);
    const viewer = await userWithEmail('viewer@example.test');
    const stranger = await userWithEmail('stranger@example.test');
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>x</p>' });
    await ctx.deps.db.db
      .insertInto('project_members')
      .values({
        project_id: artifact.project_id,
        user_id: viewer.user.id,
        role: 'viewer',
        added_by: owner.user.id,
        created_at: ctx.deps.clock.now(),
      })
      .execute();
    const path = `/webhooks?project_id=${artifact.project_id}`;
    const expected = { items: [{ name: 'ship-it', title: 'Ship it' }] };

    const asOwner = await restClient(ctx, owner.cookie).get(path);
    expect(asOwner.status).toBe(200);
    expect(WebhookList.parse(asOwner.body)).toEqual(expected);
    const asViewer = await restClient(ctx, viewer.cookie).get(path);
    expect(asViewer.status).toBe(200);
    expect(asViewer.body).toEqual(expected);

    const asStranger = await restClient(ctx, stranger.cookie).get(path);
    expect(asStranger.status).toBe(404);
    expect(asStranger.body).toMatchObject({ error: { code: 'not_found' } });

    const bob = await userWithEmail('bob@example.test');
    const bobs = await publishFiles(ctx, bob.user, { 'index.html': '<p>y</p>' });
    const own = await restClient(ctx, bob.cookie).get(
      `/webhooks?project_id=${bobs.artifact.project_id}`,
    );
    expect(own.body).toEqual({ items: [{ name: 'other', title: 'other' }] });
    const third = await userWithEmail('third@example.test');
    const thirds = await publishFiles(ctx, third.user, { 'index.html': '<p>z</p>' });
    const none = await restClient(ctx, third.cookie).get(
      `/webhooks?project_id=${thirds.artifact.project_id}`,
    );
    expect(none.body).toEqual({ items: [] });
  });

  test('needs a project_id and a signed-in caller', async () => {
    ctx = await personal([mine]);
    const owner = await userWithEmail(OWNER_EMAIL);
    expect((await restClient(ctx, owner.cookie).get('/webhooks')).status).toBe(400);
    expect((await ctx.request('/api/v1/webhooks?project_id=prj_x')).status).toBe(401);
  });

  test('no webhook for a project owned by an account without a verified email', async () => {
    ctx = await personal([mine]);
    const noEmail = await createSignedInUser(ctx);
    const first = await publishFiles(ctx, noEmail.user, { 'index.html': '<p>x</p>' });
    const res = await restClient(ctx, noEmail.cookie).get(
      `/webhooks?project_id=${first.artifact.project_id}`,
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ items: [] });

    const unverified = await userWithEmail(OWNER_EMAIL, false);
    const second = await publishFiles(ctx, unverified.user, { 'index.html': '<p>y</p>' });
    const other = await restClient(ctx, unverified.cookie).get(
      `/webhooks?project_id=${second.artifact.project_id}`,
    );
    expect(other.status).toBe(200);
    expect(other.body).toEqual({ items: [] });
  });

  test('owner emails match ignoring case', async () => {
    ctx = await personal([mine]);
    const owner = await userWithEmail('Ada@EXAMPLE.test');
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>x</p>' });
    const res = await restClient(ctx, owner.cookie).get(
      `/webhooks?project_id=${artifact.project_id}`,
    );
    expect(res.body).toEqual({ items: [{ name: 'ship-it', title: 'Ship it' }] });
  });

  test('team mode lists every webhook', async () => {
    ctx = await createTestContext({
      dialect,
      env: webhooks([
        { name: 'one', title: 'First', url: 'https://hooks.example.test/one' },
        { name: 'two', url: 'https://hooks.example.test/two' },
      ]),
    });
    const user = await createSignedInUser(ctx);
    const { artifact } = await publishFiles(ctx, user.user, { 'index.html': '<p>x</p>' });
    const res = await restClient(ctx, user.cookie).get(
      `/webhooks?project_id=${artifact.project_id}`,
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      items: [
        { name: 'one', title: 'First' },
        { name: 'two', title: 'two' },
      ],
    });
  });

  test('a project that does not exist is a 404 in team mode too', async () => {
    ctx = await createTestContext({
      dialect,
      env: webhooks([{ name: 'one', url: 'https://hooks.example.test/one' }]),
    });
    const user = await createSignedInUser(ctx);
    const res = await restClient(ctx, user.cookie).get('/webhooks?project_id=prj_missing');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: { code: 'not_found' } });
  });

  test('the answer holds no URL, header, body or owner', async () => {
    ctx = await personal([mine]);
    const owner = await userWithEmail(OWNER_EMAIL);
    const { artifact } = await publishFiles(ctx, owner.user, { 'index.html': '<p>x</p>' });
    const res = await restClient(ctx, owner.cookie).get(
      `/webhooks?project_id=${artifact.project_id}`,
    );
    const text = JSON.stringify(res.body);
    for (const secret of [SECRET_PATH, 'hooks.example.test', SECRET_HEADER, OWNER_EMAIL, 'hello']) {
      expect(text).not.toContain(secret);
    }
    expect(Object.keys((res.body as { items: object[] }).items[0] ?? {}).sort()).toEqual([
      'name',
      'title',
    ]);
  });
});
