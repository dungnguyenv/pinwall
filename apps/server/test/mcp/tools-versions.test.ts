import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { UserRow } from '../../src/db/schema.ts';
import { FixedClock } from '../../src/lib/clock.ts';
import { newId } from '../../src/lib/ids.ts';
import type { PublishOutcome } from '../../src/publish/ingest.ts';
import { createSignedInUser, createUserToken } from '../helpers/auth.ts';
import { sha } from '../helpers/blobs.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { callText, connectMcp } from '../helpers/mcp.ts';
import { publishFiles } from '../helpers/publish.ts';

const T = Date.UTC(2026, 11, 20);

function extractToken(text: string): string {
  const match = text.match(/confirmation_token:\s*([A-Za-z0-9._-]+)/);
  expect(match?.[1], `confirmation_token missing from:\n${text}`).toBeTruthy();
  return match?.[1] as string;
}

describe.each(dialects)('MCP version cleanup tools on %s', (dialect) => {
  let ctx: TestContext;
  let clock: FixedClock;
  let user: UserRow;
  let client: Client;

  beforeEach(async () => {
    clock = new FixedClock(T);
    ctx = await createTestContext({ dialect, clock });
    user = (await createSignedInUser(ctx, { kind: 'oidc', name: 'Linh' })).user;
    client = await connectMcp(ctx, { bearer: await createUserToken(ctx, user.id) });
  });
  afterEach(async () => {
    await client.close();
    await ctx.close();
  });

  async function publish(html: string, after?: PublishOutcome): Promise<PublishOutcome> {
    clock.advance(1000);
    return publishFiles(
      ctx,
      user,
      { 'index.html': html },
      after === undefined
        ? { kind: 'new_artifact', projectId: null, name: 'Report', tags: [] }
        : {
            kind: 'new_version',
            artifactId: after.artifact.id,
            expectedVersionId: after.version.id,
          },
    );
  }

  test('exposes accurate MCP tool annotations for preview and prune', async () => {
    const { tools } = await client.listTools();
    const preview = tools.find((t) => t.name === 'preview_version_cleanup');
    const prune = tools.find((t) => t.name === 'prune_versions');
    expect(preview?.annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(prune?.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  test('previews with keep_recent, protects open comments, requires confirm: true, and prunes cleanly', async () => {
    const v1 = await publish('<p>v1</p>');
    const v2 = await publish('<p>v2</p>', v1);
    const v3 = await publish('<p>v3</p>', v2);
    const v4 = await publish('<p>v4</p>', v3);

    // Pin a comment on v1 and a share link on v2.
    await ctx.deps.db.db
      .insertInto('comments')
      .values({
        id: newId('cmt'),
        artifact_id: v1.artifact.id,
        version_id: v1.version.id,
        parent_id: null,
        author_user_id: user.id,
        guest_name: null,
        share_link_id: null,
        body: 'keep me',
        anchor: '{}',
        status: 'open',
        resolved_in_version_id: null,
        resolved_by: null,
        resolved_at: null,
        created_at: clock.now(),
        updated_at: clock.now(),
        edited_at: null,
      })
      .execute();
    const shrId = newId('shr');
    await ctx.deps.db.db
      .insertInto('share_links')
      .values({
        id: shrId,
        artifact_id: v1.artifact.id,
        version_id: v2.version.id,
        token_hash: sha(`mcp-pin-${shrId}`),
        password_hash: null,
        allow_comments: 0,
        expires_at: null,
        created_by: user.id,
        created_at: clock.now(),
        last_used_at: null,
        revoked_at: null,
      })
      .execute();

    // Default preview: protects v1 (open comments) and v2 (pinned share), targets v3.
    const preview = await callText(client, 'preview_version_cleanup', {
      artifact_id: v1.artifact.id,
      keep_recent: 1,
    });
    expect(preview.isError, preview.text).toBe(false);
    expect(preview.text).toContain('versions=[3]');
    expect(preview.text).toContain('v1: has open comments');
    expect(preview.text).toContain('v2: has active pinned share links');
    const token = extractToken(preview.text);

    // confirm: false must be refused without deleting anything.
    const unconfirmed = await callText(client, 'prune_versions', {
      artifact_id: v1.artifact.id,
      versions: [3],
      confirmation_token: token,
      confirm: false,
    });
    expect(unconfirmed.isError).toBe(true);

    // Explicit confirm: true deletes v3 and leaves v4, v2, v1.
    const pruned = await callText(client, 'prune_versions', {
      artifact_id: v1.artifact.id,
      versions: [3],
      confirmation_token: token,
      confirm: true,
    });
    expect(pruned.isError, pruned.text).toBe(false);
    expect(pruned.text).toContain('v3');

    const remaining = await ctx.deps.db.db
      .selectFrom('versions')
      .select('number')
      .where('artifact_id', '=', v1.artifact.id)
      .orderBy('number')
      .execute();
    expect(remaining.map((r) => r.number)).toEqual([1, 2, v4.version.number]);

    // Replaying the same token fails because v3 is already gone.
    const replay = await callText(client, 'prune_versions', {
      artifact_id: v1.artifact.id,
      versions: [3],
      confirmation_token: token,
      confirm: true,
    });
    expect(replay.isError).toBe(true);

    const selection = { artifact_id: v1.artifact.id, versions: [1, 2] };
    const flags = { allow_open_comments: true, allow_pinned_shares: true };
    const included = await callText(client, 'preview_version_cleanup', { ...selection, ...flags });
    expect(included.text).toContain('versions=[2, 1]');
    expect(included.text).toContain('allow_open_comments=true');
    expect(included.text).toContain('allow_pinned_shares=true');
    const confirmed = {
      ...selection,
      confirmation_token: extractToken(included.text),
      confirm: true,
    };
    expect((await callText(client, 'prune_versions', confirmed)).isError).toBe(true);
    const forced = await callText(client, 'prune_versions', { ...confirmed, ...flags });
    expect(forced.isError, forced.text).toBe(false);
    expect(forced.text).toContain('v2, v1');
  });
});
