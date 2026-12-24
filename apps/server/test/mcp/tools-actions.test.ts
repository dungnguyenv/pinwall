import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { UserRow } from '../../src/db/schema.ts';
import { parseExternalAction, parseExternalLinks } from '../../src/domain/external-action.ts';
import { createProjectWebhook } from '../../src/domain/project-webhooks.ts';
import { scopeForUser } from '../../src/domain/spaces.ts';
import { restoreVersion } from '../../src/domain/versions.ts';
import { FixedClock } from '../../src/lib/clock.ts';
import { t } from '../../src/lib/i18n.ts';
import { makeTar } from '../helpers/archives.ts';
import { createSignedInUser, createUserToken } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { callText, connectMcp, uploadUrlOf } from '../helpers/mcp.ts';
import { publishFiles } from '../helpers/publish.ts';
import { userWithEmail, webhookEnv } from '../helpers/webhooks.ts';

const T = Date.UTC(2026, 11, 17);
const URL_1 = 'https://tracker.example.test/T-42';
const DOC = { label: 'Design doc', url: 'https://docs.example.test/d/42' };
const DASH = { label: 'Dashboard', url: 'https://grafana.example.test/d/7' };
const DOC_LINE = `- "Design doc" opens ${DOC.url}`;
const DASH_LINE = `- "Dashboard" opens ${DASH.url}`;
/** Every part of it but the name and title is for the admin only. */
const HOOK = {
  name: 'multica-autopilot',
  title: 'Multica autopilot',
  method: 'PUT',
  url: 'https://hooks.example.test/secret-path',
  headers: { Authorization: 'Bearer secret-token' },
  body: { note: 'secret-body' },
};
const SECRETS = /hooks\.example|secret-|Bearer|PUT|@example\.test/;

/** One signed-in person's agent. */
async function agentOf(ctx: TestContext, user: UserRow) {
  const client = await connectMcp(ctx, { bearer: await createUserToken(ctx, user.id) });
  const call = (name: string, args: Record<string, unknown> = {}) => callText(client, name, args);
  return {
    client,
    call,
    ok: async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
      const r = await call(name, args);
      expect(r.isError, r.text).toBe(false);
      return r.text;
    },
    refused: async (name: string, args: Record<string, unknown> = {}): Promise<string> => {
      const r = await call(name, args);
      expect(r.isError, r.text).toBe(true);
      return r.text;
    },
  };
}
type Agent = Awaited<ReturnType<typeof agentOf>>;

async function storedAction(ctx: TestContext, artifactId: string) {
  const row = await ctx.deps.db.db
    .selectFrom('artifacts')
    .select('external_action')
    .where('id', '=', artifactId)
    .executeTakeFirstOrThrow();
  return parseExternalAction(row.external_action);
}

async function storedLinks(ctx: TestContext, artifactId: string) {
  const row = await ctx.deps.db.db
    .selectFrom('artifacts')
    .select('external_links')
    .where('id', '=', artifactId)
    .executeTakeFirstOrThrow();
  return parseExternalLinks(row.external_links);
}

describe.each(dialects)('external actions over MCP, team mode, on %s', (dialect) => {
  let ctx: TestContext;
  let user: UserRow;
  let me: Agent;
  let id: string;
  let projectId: string;

  beforeEach(async () => {
    ctx = await createTestContext({ dialect, clock: new FixedClock(T), env: webhookEnv([HOOK]) });
    user = (await createSignedInUser(ctx, { kind: 'oidc', name: 'Linh' })).user;
    me = await agentOf(ctx, user);
    const { artifact } = await publishFiles(ctx, user, { 'index.html': '<p>one</p>' });
    id = artifact.id;
    projectId = artifact.project_id;
  });
  afterEach(async () => {
    await me.client.close();
    await ctx.close();
  });

  const set = (args: Record<string, unknown>) =>
    me.ok('set_external_action', { artifact_id: id, ...args });
  const setLinks = async (links: unknown[]) =>
    (await me.ok('set_external_links', { artifact_id: id, links })).split('\n');

  test('sets a link, replaces it with a webhook and removes that, naming the old one', async () => {
    const link = await set({ label: 'Open ticket', url: URL_1 });
    expect(link).toContain(`Set the external action of ${id}: button "Open ticket" opens ${URL_1}`);
    expect(link).not.toContain('replaced');
    expect(link).toContain(`/a/${id}`);
    expect(await storedAction(ctx, id)).toEqual({ label: 'Open ticket', url: URL_1 });

    const hook = await set({ label: 'Request update', webhook: HOOK.name });
    expect(hook).toContain(
      `Set the external action of ${id}: button "Request update" sends to the webhook ${HOOK.name}`,
    );
    expect(hook).toContain(`It replaced: button "Open ticket" opens ${URL_1}`);
    expect(hook).not.toMatch(SECRETS);
    expect(await storedAction(ctx, id)).toEqual({ label: 'Request update', webhook: HOOK.name });

    const removed = await set({ remove: true });
    expect(removed).toContain(`Removed the external action of ${id}`);
    expect(removed).toContain(`It was: button "Request update" sends to the webhook ${HOOK.name}`);
    expect(await storedAction(ctx, id)).toBeUndefined();
    expect(await set({ remove: true })).toContain(`${id} has no external action`);
  });

  test('setting the same action again replaces nothing', async () => {
    await set({ label: 'Open ticket', url: URL_1 });
    expect(await set({ label: 'Open ticket', url: URL_1 })).not.toContain('replaced');
  });

  test.each([
    ['nothing to set', {}, 'mcp.action.oneOf'],
    ['only a label', { label: 'Go' }, 'mcp.action.oneOf'],
    ['remove: false alone', { remove: false }, 'mcp.action.oneOf'],
    ['a link and a webhook', { label: 'Go', url: URL_1, webhook: HOOK.name }, 'mcp.action.oneOf'],
    ['a link and remove', { label: 'Go', url: URL_1, remove: true }, 'mcp.action.oneOf'],
    ['a link without a label', { url: URL_1 }, 'mcp.action.needLabel'],
    ['a webhook without a label', { webhook: HOOK.name }, 'mcp.action.needLabel'],
    ['remove with a label', { label: 'Go', remove: true }, 'mcp.action.removeAlone'],
  ])('refuses %s and changes nothing', async (_what, args, key) => {
    const before = { label: 'Keep', url: URL_1 };
    await set(before);
    const text = await me.refused('set_external_action', { artifact_id: id, ...args });
    expect(text).toContain(t(key));
    expect(await storedAction(ctx, id)).toEqual(before);
  });

  test('refuses a URL or label the REST API refuses', async () => {
    for (const [field, args] of [
      ['url', { label: 'Go', url: '/settings' }],
      ['url', { label: 'Go', url: 'javascript:alert(1)' }],
      ['url', { label: 'Go', url: 'https://user@example.test/' }],
      ['label', { label: ' ', url: URL_1 }],
      ['label', { label: 'x'.repeat(65), url: URL_1 }],
    ] as const) {
      const text = await me.refused('set_external_action', { artifact_id: id, ...args });
      expect(text).toMatch(new RegExp(`Invalid arguments[^]*\\b${field}\\b`));
    }
    expect(await storedAction(ctx, id)).toBeUndefined();
  });

  test('an unknown webhook is refused with the call that lists the ones that work', async () => {
    const text = await me.refused('set_external_action', {
      artifact_id: id,
      label: 'Go',
      webhook: 'nope',
    });
    expect(text).toContain(t('artifact.webhookUnavailable'));
    expect(text).toContain(`get_project with project_id ${projectId}`);
  });

  test('names the links that stay when there is no button to remove', async () => {
    await setLinks([DOC, DASH]);
    const lines = (await me.ok('set_external_action', { artifact_id: id, remove: true })).split(
      '\n',
    );
    expect(lines.slice(0, 4)).toEqual([
      `${id} has no external action, so there was nothing to remove.`,
      'Its external links are separate and stay. set_external_links changes them:',
      DOC_LINE,
      DASH_LINE,
    ]);
    expect(await storedLinks(ctx, id)).toEqual([DOC, DASH]);
  });

  test('sets, replaces and removes links, naming the old ones', async () => {
    const review = expect.stringMatching(new RegExp(`^Review page: .*/a/${id}$`));
    expect(await setLinks([DOC])).toEqual([`Set 1 external link of ${id}:`, DOC_LINE, review]);
    expect(await setLinks([DASH, DOC])).toEqual([
      `Set 2 external links of ${id}:`,
      DASH_LINE,
      DOC_LINE,
      'They replaced:',
      DOC_LINE,
      review,
    ]);
    expect(await storedLinks(ctx, id)).toEqual([DASH, DOC]);
    expect((await setLinks([DASH, DOC])).join()).not.toContain('replaced');

    expect(await setLinks([])).toEqual([
      `Removed the external links of ${id}. They were:`,
      DASH_LINE,
      DOC_LINE,
      review,
    ]);
    expect(await storedLinks(ctx, id)).toEqual([]);
    expect(await setLinks([])).toEqual([t('mcp.links.none', { id }), review]);
  });

  test('says that the link of the button stays', async () => {
    await set({ label: 'Open ticket', url: URL_1 });
    const stays = `Its button is separate and stays: button "Open ticket" opens ${URL_1}`;
    for (const links of [[DOC], []]) {
      expect((await setLinks(links)).at(-2)).toBe(stays);
      expect(await storedAction(ctx, id)).toEqual({ label: 'Open ticket', url: URL_1 });
    }
    await set({ label: 'Request update', webhook: HOOK.name });
    expect((await setLinks([DOC])).join()).not.toContain('separate');
    await set({ remove: true });
    expect((await setLinks([])).join()).not.toContain('separate');
  });

  test('a call without links, or with bad ones, is refused and clears nothing', async () => {
    await setLinks([DOC]);
    for (const args of [
      {},
      { links: null },
      { links: Array.from({ length: 11 }, () => DASH) },
      { links: [{ label: 'Go', url: 'javascript:alert(1)' }] },
      { links: [{ label: 'Go', webhook: HOOK.name }] },
    ]) {
      expect(await me.refused('set_external_links', { artifact_id: id, ...args })).toMatch(/links/);
    }
    expect(await storedLinks(ctx, id)).toEqual([DOC]);
  });

  test('setting a webhook keeps the links', async () => {
    await setLinks([DOC, DASH]);
    await set({ label: 'Request update', webhook: HOOK.name });
    expect(await storedLinks(ctx, id)).toEqual([DOC, DASH]);
  });

  test('get_artifact lists the links in full, one a line', async () => {
    const get = async () => (await me.ok('get_artifact', { artifact_id: id })).split('\n');
    expect(await get()).not.toContain('External links:');

    const long = { label: 'Long\nlabel', url: `https://example.test/${'x'.repeat(2000)}` };
    await setLinks([DOC, long]);
    const lines = await get();
    const at = lines.indexOf('External links:');
    expect(at).toBeGreaterThan(0);
    expect(lines.slice(at + 1, at + 3)).toEqual([DOC_LINE, `- "Long label" opens ${long.url}`]);
  });

  test('get_artifact shows the action, on one line, and nothing when there is none', async () => {
    const get = () => me.ok('get_artifact', { artifact_id: id });
    expect(await get()).not.toContain('External action');

    await set({ label: 'Open\nticket', url: URL_1 });
    expect((await get()).split('\n')).toContain(
      `External action: button "Open ticket" opens ${URL_1}`,
    );

    await set({ label: 'Request update', webhook: HOOK.name });
    const line = `External action: button "Request update" sends to the webhook ${HOOK.name}`;
    const shown = await get();
    expect(shown.split('\n')).toContain(line);
    expect(shown).not.toMatch(SECRETS);

    // As if Pinwall restarted without the webhook.
    const configured = ctx.deps.config;
    ctx.deps.config = { ...configured, webhooks: [] };
    expect((await get()).split('\n')).toContain(`${line} (not available here)`);
    ctx.deps.config = configured;
  });

  test('get_project lists the webhooks by name and title only', async () => {
    const text = await me.ok('get_project', { project_id: projectId });
    expect(text).toContain('set_external_action');
    expect(text.split('\n')).toContain(`- ${HOOK.name}: ${HOOK.title}`);
    expect(text).not.toMatch(SECRETS);

    const configured = ctx.deps.config;
    ctx.deps.config = { ...configured, webhooks: [] };
    expect(await me.ok('get_project', { project_id: projectId })).not.toMatch(/webhook/i);
    ctx.deps.config = configured;
  });

  test('every way to make a new version keeps the action and the links', async () => {
    const action = { label: 'Request update', webhook: HOOK.name };
    await set(action);
    await setLinks([DOC, DASH]);
    const current = async () =>
      (
        await ctx.deps.db.db
          .selectFrom('artifacts')
          .select('current_version_id')
          .where('id', '=', id)
          .executeTakeFirstOrThrow()
      ).current_version_id as string;
    const first = await current();

    await me.ok('publish_inline', {
      artifact_id: id,
      expected_version_id: first,
      files: [{ path: 'index.html', content: '<p>two</p>' }],
    });
    expect(await storedAction(ctx, id)).toEqual(action);
    expect(await storedLinks(ctx, id)).toEqual([DOC, DASH]);

    const session = await me.ok('create_publish_session', {
      artifact_id: id,
      expected_version_id: await current(),
    });
    const body = await makeTar([{ name: 'index.html', body: '<p>three</p>' }], { gzip: true });
    const up = await ctx.app.request(uploadUrlOf(session), { method: 'POST', body });
    expect(up.status).toBe(201);
    expect(await storedAction(ctx, id)).toEqual(action);
    expect(await storedLinks(ctx, id)).toEqual([DOC, DASH]);

    await me.ok('edit_artifact', {
      artifact_id: id,
      expected_version_id: await current(),
      edits: [{ op: 'replace', path: 'index.html', old_string: 'three', new_string: 'four' }],
    });
    expect(await storedAction(ctx, id)).toEqual(action);
    expect(await storedLinks(ctx, id)).toEqual([DOC, DASH]);

    await restoreVersion(ctx.deps, user, id, 1, await current());
    expect(await storedAction(ctx, id)).toEqual(action);
    expect(await storedLinks(ctx, id)).toEqual([DOC, DASH]);
  });
});

describe.each(dialects)('external actions over MCP, personal mode, on %s', (dialect) => {
  const OWNER_EMAIL = 'ada@example.test';
  let ctx: TestContext;
  let clients: Client[];

  beforeEach(async () => {
    clients = [];
    ctx = await createTestContext({
      dialect,
      clock: new FixedClock(T),
      env: {
        PINWALL_VISIBILITY: 'personal',
        ...webhookEnv([
          { ...HOOK, owners: [OWNER_EMAIL] },
          { ...HOOK, name: 'bobs-hook', title: 'For Bob', owners: ['bob@example.test'] },
        ]),
      },
    });
  });
  afterEach(async () => {
    await Promise.all(clients.map((c) => c.close()));
    await ctx.close();
  });

  async function agent(user: UserRow): Promise<Agent> {
    const a = await agentOf(ctx, user);
    clients.push(a.client);
    return a;
  }
  const addMember = (projectId: string, userId: string, role: 'editor' | 'viewer', by: string) =>
    ctx.deps.db.db
      .insertInto('project_members')
      .values({
        project_id: projectId,
        user_id: userId,
        role,
        added_by: by,
        created_at: ctx.deps.clock.now(),
      })
      .execute();

  test("only webhooks of the project's owner are listed and can be set", async () => {
    const ada = await userWithEmail(ctx, OWNER_EMAIL);
    const { artifact } = await publishFiles(ctx, ada.user, { 'index.html': '<p>x</p>' });
    const me = await agent(ada.user);
    const project = await me.ok('get_project', { project_id: artifact.project_id });
    expect(project).toContain(HOOK.name);
    expect(project).not.toContain('bobs-hook');

    const args = { artifact_id: artifact.id, label: 'Go' };
    const text = await me.refused('set_external_action', { ...args, webhook: 'bobs-hook' });
    const unknown = await me.refused('set_external_action', { ...args, webhook: 'nope' });
    expect(text).toBe(unknown);
    await me.ok('set_external_action', { ...args, webhook: HOOK.name });
  });

  test("a webhook the project's owner added is listed by name and title, and can be set", async () => {
    ctx.deps.config.projectWebhookHosts = ['*'];
    const bob = (await createSignedInUser(ctx, { kind: 'oidc' })).user;
    const { artifact } = await publishFiles(ctx, bob, { 'index.html': '<p>x</p>' });
    const hook = await createProjectWebhook(
      ctx.deps,
      scopeForUser(ctx.deps, bob),
      artifact.project_id,
      { title: "Bob's agent", request: { url: HOOK.url, headers: HOOK.headers } },
    );
    const me = await agent(bob);
    const project = await me.ok('get_project', { project_id: artifact.project_id });
    expect(project).toContain(`- ${hook.name}: Bob's agent`);
    expect(project).not.toMatch(SECRETS);
    const args = { artifact_id: artifact.id, label: 'Go', webhook: hook.name };
    expect(await me.ok('set_external_action', args)).not.toMatch(SECRETS);
    expect(await storedAction(ctx, artifact.id)).toEqual({ label: 'Go', webhook: hook.name });
  });

  test('an editor may set it on their own artifact only, a viewer on none', async () => {
    const ada = await userWithEmail(ctx, OWNER_EMAIL);
    const { artifact } = await publishFiles(ctx, ada.user, { 'index.html': '<p>x</p>' });
    const editor = await userWithEmail(ctx, 'ed@example.test');
    const viewer = await userWithEmail(ctx, 'vi@example.test');
    await addMember(artifact.project_id, editor.user.id, 'editor', ada.user.id);
    await addMember(artifact.project_id, viewer.user.id, 'viewer', ada.user.id);
    const link = { label: 'Go', url: URL_1 };

    const ed = await agent(editor.user);
    const vi = await agent(viewer.user);
    for (const who of [ed, vi]) {
      const text = await who.refused('set_external_action', { artifact_id: artifact.id, ...link });
      expect(text).toContain(t('spaces.role.editArtifact'));
      expect(
        await who.refused('set_external_links', { artifact_id: artifact.id, links: [link] }),
      ).toContain(t('spaces.role.editArtifact'));
    }
    const published = await ed.ok('publish_inline', {
      project_id: artifact.project_id,
      files: [{ path: 'index.html', content: '<p>mine</p>' }],
    });
    const mine = /artifact_id (art_\S+)\)/.exec(published)?.[1] ?? '';
    await ed.ok('set_external_action', { artifact_id: mine, ...link });
    await ed.ok('set_external_links', { artifact_id: mine, links: [link] });
  });
});

test.each(['set_external_action', 'set_external_links'])(
  '%s says when to use it and that it can replace what is there',
  async (name) => {
    const ctx = await createTestContext({ clock: new FixedClock(T) });
    const { user } = await createSignedInUser(ctx, { kind: 'oidc' });
    const { client } = await agentOf(ctx, user);
    const tool = (await client.listTools()).tools.find((x) => x.name === name);
    expect(tool?.description).toMatch(/^Only when the user or the project's instructions ask/);
    expect(tool?.description).toMatch(/not .*comment/i);
    expect(tool?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    await client.close();
    await ctx.close();
  },
);
