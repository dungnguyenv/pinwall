import {
  ArtifactSummary,
  PROJECT_WEBHOOKS_MAX,
  ProjectWebhook,
  ProjectWebhookList,
  WebhookList,
} from '@pinwall/shared';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { createProject } from '../../src/domain/projects.ts';
import { SYSTEM_SCOPE } from '../../src/domain/spaces.ts';
import { transferContent } from '../../src/domain/transfer.ts';
import { decryptString, deriveKey } from '../../src/lib/crypto.ts';
import type * as SendPublic from '../../src/webhooks/send-public.ts';
import { sendPublicWebhook } from '../../src/webhooks/send-public.ts';
import { createSignedInUser } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';
import { type ErrorJson, restClient } from '../helpers/rest.ts';
import { userWithEmail, webhookEnv } from '../helpers/webhooks.ts';

// The real one, seen by a spy, unless a test answers in its place.
vi.mock('../../src/webhooks/send-public.ts', async (original) => {
  const real = await original<typeof SendPublic>();
  return { ...real, sendPublicWebhook: vi.fn(real.sendPublicWebhook) };
});

const KEY = '3f0c1f0e-7c1e-4b46-9a53-3a3f1f8f2a10';
const HOSTS = 'agent.example.test,*.hooks.example.test';
const ON = { PINWALL_VISIBILITY: 'personal', PINWALL_PROJECT_WEBHOOK_HOSTS: HOSTS };
/** Everything in it but the method and the host is secret. */
const REQUEST = {
  url: 'https://agent.example.test/s3cr3t-path?s3cr3t-query=1&v={{version.number}}',
  headers: { Authorization: 'Bearer s3cr3t-header' },
  body: { artifact: '{{artifact.name}}', by: '{{user.id}}', note: 's3cr3t-body' },
};
const SECRET = /s3cr3t/;

describe.each(dialects)('project webhooks on %s', (dialect) => {
  let ctx: TestContext;
  let logs: string[];

  async function start(env: Record<string, string> = ON) {
    logs = [];
    ctx = await createTestContext({ dialect, env, log: (line) => logs.push(line) });
  }
  beforeEach(async () => {
    vi.mocked(sendPublicWebhook).mockReset();
    await start();
  });
  afterEach(() => ctx.close());

  /** Changes the setting as a restart with another value would. */
  const setHosts = (hosts: string[]) => {
    ctx.deps.config.projectWebhookHosts = hosts;
  };

  /** An owner with a project, an artifact in it, and an editor and a viewer of it. */
  async function setUp() {
    const owner = await createSignedInUser(ctx);
    const project = await createProject(ctx.deps, owner.user, { name: 'Designs' });
    const member = async (role: 'editor' | 'viewer') => {
      const signed = await createSignedInUser(ctx, { kind: 'oidc' });
      await ctx.deps.db.db
        .insertInto('project_members')
        .values({
          project_id: project.id,
          user_id: signed.user.id,
          role,
          added_by: owner.user.id,
          created_at: ctx.deps.clock.now(),
        })
        .execute();
      return { ...signed, api: restClient(ctx, signed.cookie) };
    };
    const { artifact } = await publishFiles(
      ctx,
      owner.user,
      { 'index.html': '<p>x</p>' },
      { kind: 'new_artifact', projectId: project.id, name: 'Page', tags: [] },
    );
    return {
      owner: { ...owner, api: restClient(ctx, owner.cookie) },
      editor: await member('editor'),
      viewer: await member('viewer'),
      project,
      artifact,
      path: `/projects/${project.id}/webhooks`,
      artifactPath: `/artifacts/${artifact.id}`,
    };
  }

  type Api = ReturnType<typeof restClient>;
  const add = async (api: Api, path: string, request: unknown = REQUEST, title = 'My agent') => {
    const r = await api.post(path, { title, request });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    return ProjectWebhook.parse(r.body);
  };
  const list = async (api: Api, path: string) =>
    ProjectWebhookList.parse((await api.get(path)).body).items;
  const actionOf = async (api: Api, path: string) =>
    ArtifactSummary.parse((await api.get(path)).body).external_action;

  describe('managing them', () => {
    test('the owner adds, lists, changes and removes one; its secrets never come back', async () => {
      const { owner, path, project } = await setUp();
      const replies: unknown[] = [];
      const made = await owner.api.post(path, { title: '  My agent ', request: REQUEST });
      replies.push(made.body);
      expect(made.status).toBe(201);
      expect(made.headers.get('cache-control')).toBe('no-store');
      const hook = ProjectWebhook.parse(made.body);
      expect(hook).toMatchObject({
        title: 'My agent',
        method: 'POST',
        host: 'agent.example.test',
        available: true,
      });
      expect(hook.name).toMatch(/^wh-[0-9a-z]{20}$/);
      expect(await list(owner.api, path)).toEqual([hook]);

      const renamed = await owner.api.patch(`${path}/${hook.name}`, { title: 'Renamed' });
      const replaced = await owner.api.patch(`${path}/${hook.name}`, {
        request: { method: 'GET', url: 'https://a.hooks.example.test:8443/s3cr3t-new' },
      });
      replies.push(renamed.body, replaced.body, (await owner.api.get(path)).body);
      expect(renamed.status).toBe(200);
      expect(renamed.body).toMatchObject({ name: hook.name, title: 'Renamed', host: hook.host });
      expect(replaced.body).toMatchObject({
        title: 'Renamed',
        method: 'GET',
        host: 'a.hooks.example.test:8443',
        available: true,
      });

      expect((await owner.api.del(`${path}/${hook.name}`)).status).toBe(204);
      expect(await list(owner.api, path)).toEqual([]);
      expect((await owner.api.del(`${path}/${hook.name}`)).status).toBe(404);

      expect(JSON.stringify(replies)).not.toMatch(SECRET);
      const lines = logs.filter((line) => line.includes('project webhook'));
      expect(lines).toHaveLength(4);
      expect(lines[0]).toContain(project.id);
      expect(logs.join('\n')).not.toMatch(SECRET);
    });

    test('the request is stored sealed with a key of its row', async () => {
      const { owner, path, project } = await setUp();
      const hook = await add(owner.api, path);
      const row = await ctx.deps.db.db
        .selectFrom('project_webhooks')
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(JSON.stringify(row)).not.toMatch(SECRET);
      const secret = ctx.deps.config.secretKey as Buffer;
      const key = deriveKey(secret, `project-webhook:${project.id}:${hook.name}`);
      expect(JSON.parse(decryptString(key, row.sealed_request))).toEqual(REQUEST);
      const other = deriveKey(secret, `project-webhook:${project.id}:wh-other`);
      expect(() => decryptString(other, row.sealed_request)).toThrow();
    });

    test('a new title leaves the request alone; a new request keeps nothing of the old one', async () => {
      const { owner, path } = await setUp();
      const hook = await add(owner.api, path);
      const sealed = async () =>
        (
          await ctx.deps.db.db
            .selectFrom('project_webhooks')
            .select('sealed_request')
            .executeTakeFirstOrThrow()
        ).sealed_request;
      const before = await sealed();
      await owner.api.patch(`${path}/${hook.name}`, { title: 'Other' });
      expect(await sealed()).toBe(before);

      const url = 'https://x.hooks.example.test/in';
      await owner.api.patch(`${path}/${hook.name}`, { request: { url } });
      const key = deriveKey(
        ctx.deps.config.secretKey as Buffer,
        `project-webhook:${(await ctx.deps.db.db.selectFrom('project_webhooks').select('project_id').executeTakeFirstOrThrow()).project_id}:${hook.name}`,
      );
      expect(JSON.parse(decryptString(key, await sealed()))).toEqual({ url, headers: {} });
    });

    test('only the owner: 403 for members, 404 for strangers, 401 without a sign-in', async () => {
      const { owner, editor, viewer, path } = await setUp();
      const hook = await add(owner.api, path);
      const stranger = restClient(ctx, (await createSignedInUser(ctx, { kind: 'oidc' })).cookie);
      const calls = (api: Api) => [
        api.get(path),
        api.post(path, { title: 'Mine', request: REQUEST }),
        api.patch(`${path}/${hook.name}`, { title: 'Mine' }),
        api.del(`${path}/${hook.name}`),
      ];
      for (const [api, status] of [
        [editor.api, 403],
        [viewer.api, 403],
        [stranger, 404],
      ] as const) {
        for (const call of calls(api)) expect((await call).status).toBe(status);
      }
      expect((await ctx.request(`/api/v1${path}`)).status).toBe(401);
      expect(await list(owner.api, path)).toEqual([hook]);
    });

    test("another project's owner cannot reach it through their own project", async () => {
      const { owner, path } = await setUp();
      const hook = await add(owner.api, path);
      const other = await createSignedInUser(ctx, { kind: 'oidc' });
      const theirs = await createProject(ctx.deps, other.user, { name: 'Theirs' });
      const api = restClient(ctx, other.cookie);
      const through = `/projects/${theirs.id}/webhooks/${hook.name}`;
      expect((await api.patch(through, { title: 'Mine' })).status).toBe(404);
      expect((await api.del(through)).status).toBe(404);
      expect(await list(owner.api, path)).toEqual([hook]);
    });

    test.each([
      ['an http: URL', { url: 'http://agent.example.test/s3cr3t' }, 'url'],
      ['a host not on the list', { url: 'https://evil.example.org/s3cr3t' }, 'url'],
      ['the bare name of a wildcard', { url: 'https://hooks.example.test/s3cr3t' }, 'url'],
      ['a lookalike host', { url: 'https://evil-hooks.example.test/s3cr3t' }, 'url'],
      ['a password in the URL', { url: 'https://u:s3cr3t@agent.example.test/' }, 'url'],
      ['not a URL', { url: 's3cr3t' }, 'url'],
      ['a URL over 2,048 characters', { url: `${REQUEST.url}&a=${'b'.repeat(2_048)}` }, 'url'],
      [
        'a GET over 16 KiB',
        { method: 'GET', url: REQUEST.url, headers: { A: 's3cr3t'.repeat(3_000) } },
        'headers',
      ],
      ['a placeholder in the path', { url: 'https://agent.example.test/{{user.id}}' }, 'url'],
      [
        'an unknown placeholder',
        { url: REQUEST.url, body: { a: '{{artifact.secret}} s3cr3t' } },
        'body',
      ],
      ['a body with GET', { method: 'GET', url: REQUEST.url, body: { a: 's3cr3t' } }, 'body'],
      ['a body over 16 KiB', { url: REQUEST.url, body: 's3cr3t'.repeat(3_000) }, 'body'],
      ['a header Pinwall sets', { url: REQUEST.url, headers: { Host: 's3cr3t' } }, 'headers'],
      [
        'a line break in a header',
        { url: REQUEST.url, headers: { A: 's3cr3t\r\nB: c' } },
        'headers',
      ],
      [
        'more than 20 headers',
        {
          url: REQUEST.url,
          headers: Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`X-${i}`, 's3cr3t'])),
        },
        'headers',
      ],
    ])('refuses %s without repeating it', async (_what, request, field) => {
      const { owner, path } = await setUp();
      const hook = await add(owner.api, path);
      for (const r of [
        await owner.api.post<ErrorJson>(path, { title: 'Bad', request }),
        await owner.api.patch<ErrorJson>(`${path}/${hook.name}`, { request }),
      ]) {
        expect(r.status).toBe(400);
        expect(r.body.error.details).toMatchObject({ field });
        expect(JSON.stringify(r.body)).not.toMatch(SECRET);
      }
      expect(await list(owner.api, path)).toEqual([hook]);
    });

    test('* allows any host name, but no address and no bare name', async () => {
      setHosts(['*']);
      const { owner, path } = await setUp();
      await add(owner.api, path, { url: 'https://anything.example.org/' });
      for (const host of ['10.0.0.1', '8.8.8.8', '[::1]', 'localhost', '2130706433', '0x7f.1']) {
        const r = await owner.api.post<ErrorJson>(path, {
          title: 'Bad',
          request: { url: `https://${host}/` },
        });
        expect(r.status, host).toBe(400);
        expect(r.body.error.details, host).toMatchObject({ field: 'url' });
      }
    });

    test('unknown fields, a missing request and a blank title are 400', async () => {
      const { owner, path } = await setUp();
      for (const body of [
        { title: 'A' },
        { title: ' ', request: REQUEST },
        { title: 'a\u0000b', request: REQUEST },
        { title: 'x'.repeat(65), request: REQUEST },
        { title: 'A', request: { ...REQUEST, owners: ['a@example.test'] } },
        { title: 'A', request: REQUEST, name: 'mine' },
        { title: 'A', request: { ...REQUEST, method: 'DELETE' } },
        { title: 'A', request: { ...REQUEST, headers: { A: 1 } } },
      ]) {
        const r = await owner.api.post(path, body);
        expect(r.status, JSON.stringify(body)).toBe(400);
        expect(JSON.stringify(r.body)).not.toMatch(SECRET);
      }
    });

    test('a project holds ten, also when the last two are added at once', async () => {
      const { owner, path } = await setUp();
      for (let i = 1; i < PROJECT_WEBHOOKS_MAX; i++) await add(owner.api, path);
      const both = await Promise.all(
        [1, 2].map(() => owner.api.post<ErrorJson>(path, { title: 'Last', request: REQUEST })),
      );
      expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(both.find((r) => r.status === 409)?.body.error.details).toEqual({
        reason: 'too_many_webhooks',
      });
      expect(await list(owner.api, path)).toHaveLength(PROJECT_WEBHOOKS_MAX);
    });
  });

  describe('where it is off', () => {
    test('nothing is added or changed, but the owner can still see and remove one', async () => {
      const { owner, path, project } = await setUp();
      const hook = await add(owner.api, path);
      setHosts([]);
      expect((await owner.api.post(path, { title: 'A', request: REQUEST })).status).toBe(400);
      expect((await owner.api.patch(`${path}/${hook.name}`, { title: 'A' })).status).toBe(400);
      expect(await list(owner.api, path)).toEqual([{ ...hook, available: false }]);
      expect((await owner.api.get(`/webhooks?project_id=${project.id}`)).body).toEqual({
        items: [],
      });
      expect((await owner.api.del(`${path}/${hook.name}`)).status).toBe(204);
    });

    test('team mode answers as for an unknown route', async () => {
      await ctx.close();
      await start({});
      const user = await createSignedInUser(ctx);
      const project = await createProject(ctx.deps, user.user, { name: 'P' });
      const api = restClient(ctx, user.cookie);
      const path = `/projects/${project.id}/webhooks`;
      const unknown = await api.get(`/projects/${project.id}/nothing-here`);
      const listed = await api.get(path);
      expect(listed.status).toBe(404);
      expect(listed.body).toEqual(unknown.body);
      expect((await api.post(path, { title: 'A', request: REQUEST })).status).toBe(404);
    });
  });

  describe('using them', () => {
    const attach = (api: Api, path: string, webhook: string) =>
      api.patch(path, { external_action: { label: 'Ask', webhook } });
    const run = (api: Api, artifact: { id: string; current_version_id: string | null }) =>
      api.post<ErrorJson>(`/artifacts/${artifact.id}/action`, {
        version_id: artifact.current_version_id,
        idempotency_key: KEY,
      });

    test('members see it by name and title, after the ones of the admin', async () => {
      await ctx.close();
      const mine = 'ada@example.test';
      await start({
        ...ON,
        ...webhookEnv([
          { name: 'admins', title: 'Admin', url: 'https://in.example.test', owners: [mine] },
        ]),
      });
      const owner = await userWithEmail(ctx, mine);
      const project = await createProject(ctx.deps, owner.user, { name: 'P' });
      const api = restClient(ctx, owner.cookie);
      const hook = await add(api, `/projects/${project.id}/webhooks`);
      const r = await api.get(`/webhooks?project_id=${project.id}`);
      expect(WebhookList.parse(r.body).items).toEqual([
        { name: 'admins', title: 'Admin' },
        { name: hook.name, title: 'My agent' },
      ]);
      expect(r.body).toEqual(WebhookList.parse(r.body));
    });

    test('an editor attaches it to what they published; a viewer runs it', async () => {
      vi.mocked(sendPublicWebhook).mockResolvedValueOnce({ outcome: 'sent', status: 202 });
      const { owner, editor, viewer, path, project } = await setUp();
      const hook = await add(owner.api, path);
      const { artifact } = await publishFiles(
        ctx,
        editor.user,
        { 'index.html': '<p>y</p>' },
        { kind: 'new_artifact', projectId: project.id, name: 'By "editor"', tags: [] },
      );
      expect((await attach(editor.api, `/artifacts/${artifact.id}`, hook.name)).status).toBe(200);
      expect(await actionOf(viewer.api, `/artifacts/${artifact.id}`)).toEqual({
        label: 'Ask',
        webhook: hook.name,
        available: true,
      });
      const ran = await run(viewer.api, artifact);
      expect(ran.status).toBe(200);
      expect(ran.body).toEqual({ result: 'sent', status: 202 });
      expect(vi.mocked(sendPublicWebhook).mock.calls).toEqual([
        [
          {
            method: 'POST',
            url: 'https://agent.example.test/s3cr3t-path?s3cr3t-query=1&v=1',
            headers: { ...REQUEST.headers, 'content-type': 'application/json' },
            body: JSON.stringify({
              artifact: 'By "editor"',
              by: viewer.user.id,
              note: 's3cr3t-body',
            }),
          },
          KEY,
        ],
      ]);
      expect(logs.join('\n')).not.toMatch(SECRET);
    });

    test('it carries the email of the owner and members, not of others who may see the project', async () => {
      await ctx.close();
      await start({ ...ON, PINWALL_EVERYONE_PROJECTS: 'true' });
      vi.mocked(sendPublicWebhook).mockResolvedValue({ outcome: 'sent', status: 200 });
      const { owner, viewer, path, project, artifact, artifactPath } = await setUp();
      const passerBy = await createSignedInUser(ctx, { kind: 'oidc' });
      await ctx.deps.db.db
        .updateTable('projects')
        .set({ visible_to_everyone: 1 })
        .where('id', '=', project.id)
        .execute();
      for (const [i, { user }] of [owner, viewer, passerBy].entries()) {
        await ctx.deps.db.db
          .updateTable('users')
          .set({ email: `p${i}@example.test` })
          .where('id', '=', user.id)
          .execute();
      }
      const body = { by: '{{user.email}}' };
      const hook = await add(owner.api, path, { url: REQUEST.url, body });
      await attach(owner.api, artifactPath, hook.name);
      for (const api of [owner.api, viewer.api, restClient(ctx, passerBy.cookie)]) {
        expect((await run(api, artifact)).status).toBe(200);
      }
      const sent = vi.mocked(sendPublicWebhook).mock.calls.map(([r]) => JSON.parse(r.body ?? ''));
      expect(sent).toEqual([{ by: 'p0@example.test' }, { by: 'p1@example.test' }, { by: '' }]);
    });

    test('a host that is internal is refused as unreachable, and only the log says why', async () => {
      const { owner, path, artifact, artifactPath } = await setUp();
      const hook = await add(owner.api, path);
      await attach(owner.api, artifactPath, hook.name);
      vi.mocked(sendPublicWebhook).mockResolvedValueOnce({ outcome: 'unreachable', blocked: true });
      const r = await run(owner.api, artifact);
      expect(r.status).toBe(502);
      expect(r.body.error.details).toEqual({ outcome: 'unreachable' });
      const line = logs.find((l) => l.includes('webhook action sent')) ?? '';
      expect(JSON.parse(line)).toMatchObject({ outcome: 'unreachable', blocked: true });
    });

    /** Attached, then taken away by `lose`: the button stays, unavailable, and runs nothing. */
    async function becomesUnavailable(
      lose: (s: Awaited<ReturnType<typeof setUp>>, name: string) => Promise<unknown> | unknown,
    ) {
      const s = await setUp();
      const hook = await add(s.owner.api, s.path);
      expect((await attach(s.owner.api, s.artifactPath, hook.name)).status).toBe(200);
      await lose(s, hook.name);
      return { ...s, hook };
    }
    async function expectUnavailable(
      api: Api,
      s: Awaited<ReturnType<typeof becomesUnavailable>>,
    ): Promise<void> {
      expect(await actionOf(api, s.artifactPath)).toMatchObject({ available: false });
      const r = await run(api, s.artifact);
      expect(r.status).toBe(409);
      expect(r.body.error.details).toEqual({ reason: 'webhook_missing' });
      expect(sendPublicWebhook).not.toHaveBeenCalled();
    }

    test('once removed', async () => {
      const s = await becomesUnavailable(({ owner, path }, name) =>
        owner.api.del(`${path}/${name}`),
      );
      await expectUnavailable(s.owner.api, s);
    });

    test('while the host is off the list, and back when it is on it again', async () => {
      const s = await becomesUnavailable(() => setHosts(['other.example.test']));
      await expectUnavailable(s.owner.api, s);
      expect(await list(s.owner.api, s.path)).toMatchObject([{ available: false }]);
      setHosts(['*.example.test']);
      expect(await actionOf(s.owner.api, s.artifactPath)).toMatchObject({ available: true });
    });

    test('when its request cannot be read, as with another secret key', async () => {
      const s = await becomesUnavailable(() => {
        ctx.deps.config.secretKey = Buffer.alloc(32, 7);
      });
      await expectUnavailable(s.owner.api, s);
      expect(await list(s.owner.api, s.path)).toMatchObject([{ available: false }]);
    });

    test('on an artifact moved to another project, until it moves back', async () => {
      const s = await becomesUnavailable(async ({ owner, artifactPath }) => {
        const other = await createProject(ctx.deps, owner.user, { name: 'Other' });
        const r = await owner.api.patch(artifactPath, { project_id: other.id });
        expect(r.status).toBe(200);
      });
      await expectUnavailable(s.owner.api, s);
      await s.owner.api.patch(s.artifactPath, { project_id: s.project.id });
      expect(await actionOf(s.owner.api, s.artifactPath)).toMatchObject({ available: true });
    });

    test('after a transfer, which deletes the webhooks of the moved projects only', async () => {
      const heir = await createSignedInUser(ctx, { kind: 'oidc' });
      const kept = await createProject(ctx.deps, heir.user, { name: 'Kept' });
      const heirApi = restClient(ctx, heir.cookie);
      const theirs = await add(heirApi, `/projects/${kept.id}/webhooks`);
      const s = await becomesUnavailable(async ({ owner }) => {
        const moved = await transferContent(ctx.deps, SYSTEM_SCOPE, owner.user, heir.user);
        expect(moved.webhooksDropped).toBe(1);
      });
      await expectUnavailable(heirApi, s);
      expect(await list(heirApi, s.path)).toEqual([]);
      expect(await list(heirApi, `/projects/${kept.id}/webhooks`)).toEqual([theirs]);
    });

    test('one project cannot attach the webhook of another', async () => {
      const { owner, path } = await setUp();
      const hook = await add(owner.api, path);
      const second = await publishFiles(ctx, owner.user, { 'index.html': '<p>z</p>' });
      const r = await attach(owner.api, `/artifacts/${second.artifact.id}`, hook.name);
      expect(r.status).toBe(400);
    });
  });
});
