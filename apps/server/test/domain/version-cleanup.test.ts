import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { AuthContext } from '../../src/app.ts';
import { createGrant } from '../../src/content/grants.ts';
import type { UserRow, VersionRow } from '../../src/db/schema.ts';
import { BACKUP_LEASE, sweepBlobs } from '../../src/domain/blobs.ts';
import { deleteVersion } from '../../src/domain/deletion.ts';
import { ARTIFACT_TOPIC } from '../../src/domain/search.ts';
import { isTombstoned } from '../../src/domain/tombstones.ts';
import { executeVersionCleanup, previewVersionCleanup } from '../../src/domain/version-cleanup.ts';
import type { PinwallEvent } from '../../src/infra/index.ts';
import { FixedClock } from '../../src/lib/clock.ts';
import { AppError } from '../../src/lib/errors.ts';
import { newId } from '../../src/lib/ids.ts';
import type { PublishOutcome } from '../../src/publish/ingest.ts';
import { createSignedInUser } from '../helpers/auth.ts';
import { blobState, sha } from '../helpers/blobs.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { dialects } from '../helpers/db.ts';
import { publishFiles } from '../helpers/publish.ts';
import { spacesContext, spacesFixture } from '../spaces/fixture.ts';

const T = Date.UTC(2026, 11, 20);

describe.each(dialects)('version cleanup domain on %s', (dialect) => {
  let ctx: TestContext;
  let clock: FixedClock;
  let publisher: { user: UserRow; cookie: string };
  let other: { user: UserRow; cookie: string };

  beforeEach(async () => {
    clock = new FixedClock(T);
    ctx = await createTestContext({ dialect, clock });
    publisher = await createSignedInUser(ctx, { kind: 'oidc', name: 'Linh' });
    other = await createSignedInUser(ctx, { kind: 'oidc', name: 'Minh' });
  });
  afterEach(() => ctx.close());

  const asUser = (user: UserRow): AuthContext => ({ user, via: 'session' });

  async function publish(
    files: Record<string, string>,
    after?: PublishOutcome,
    actor: UserRow = publisher.user,
  ): Promise<PublishOutcome> {
    clock.advance(1000);
    return publishFiles(
      ctx,
      actor,
      files,
      after === undefined
        ? { kind: 'new_artifact', projectId: null, name: null, tags: [] }
        : {
            kind: 'new_version',
            artifactId: after.artifact.id,
            expectedVersionId: after.version.id,
          },
    );
  }

  async function insertShareLink(
    artifactId: string,
    versionId: string | null,
    o: { revoked?: boolean; expiresAt?: number | null } = {},
  ): Promise<{ id: string; hash: string }> {
    const id = newId('shr');
    const hash = sha(`share ${id}`);
    await ctx.deps.db.db
      .insertInto('share_links')
      .values({
        id,
        artifact_id: artifactId,
        version_id: versionId,
        token_hash: hash,
        password_hash: null,
        allow_comments: 1,
        expires_at: o.expiresAt ?? null,
        created_by: publisher.user.id,
        created_at: clock.now(),
        last_used_at: null,
        revoked_at: o.revoked ? clock.now() : null,
      })
      .execute();
    return { id, hash };
  }

  async function insertComment(
    version: VersionRow,
    o: { resolvedIn?: string; parentId?: string | null; body?: string } = {},
  ): Promise<string> {
    const id = newId('cmt');
    const isReply = o.parentId != null;
    await ctx.deps.db.db
      .insertInto('comments')
      .values({
        id,
        artifact_id: version.artifact_id,
        version_id: version.id,
        parent_id: o.parentId ?? null,
        author_user_id: publisher.user.id,
        guest_name: null,
        share_link_id: null,
        body: o.body ?? `comment ${id}`,
        anchor: isReply ? null : '{}',
        status: isReply ? null : o.resolvedIn === undefined ? 'open' : 'resolved',
        resolved_in_version_id: isReply ? null : (o.resolvedIn ?? null),
        resolved_by: isReply || o.resolvedIn === undefined ? null : publisher.user.id,
        resolved_at: isReply || o.resolvedIn === undefined ? null : clock.now(),
        created_at: clock.now(),
        updated_at: clock.now(),
        edited_at: null,
      })
      .execute();
    return id;
  }

  test('previews and executes bulk deletion, keeping current version, follow-latest share links and shared blobs', async () => {
    const shared = '/* shared asset across versions */';
    const v1 = await publish({ 'index.html': '<p>v1 unique</p>', 'shared.css': shared });
    const v2 = await publish({ 'index.html': '<p>v2 unique</p>', 'shared.css': shared }, v1);
    const v3 = await publish({ 'index.html': '<p>v3 current</p>', 'shared.css': shared }, v2);

    const followLink = await insertShareLink(v1.artifact.id, null);
    const expiredPinned = await insertShareLink(v1.artifact.id, v1.version.id, {
      expiresAt: clock.now() - 1,
    });
    await insertComment(v2.version, { resolvedIn: v3.version.id });
    const grantV1 = await createGrant(ctx.deps, {
      versionId: v1.version.id,
      mode: 'review',
      user: publisher.user,
    });

    const events: PinwallEvent[] = [];
    ctx.deps.events.subscribe(ARTIFACT_TOPIC(v1.artifact.id), (e) => events.push(e));

    const preview = await previewVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
      mode: 'versions',
      numbers: [1, 2],
      allowOpenComments: false,
      allowPinnedShares: false,
    });

    expect(preview.targets.map((t) => t.number)).toEqual([2, 1]);
    expect(preview.protected).toEqual([]);
    expect(preview.impact.version_count).toBe(2);
    expect(preview.impact.quota_bytes).toBe(v1.version.total_bytes + v2.version.total_bytes);
    expect(preview.impact.unique_blob_bytes).toBe(
      Buffer.byteLength('<p>v1 unique</p>') + Buffer.byteLength('<p>v2 unique</p>'),
    );
    expect(preview.impact.open_thread_count).toBe(0);
    expect(preview.impact.total_thread_count).toBe(1);
    expect(preview.impact.active_pinned_share_count).toBe(0);
    expect(preview.impact.total_pinned_share_count).toBe(1);
    expect(preview.confirmation_token).toBeTruthy();

    const result = await executeVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
      numbers: [1, 2],
      allowOpenComments: false,
      allowPinnedShares: false,
      confirmationToken: preview.confirmation_token,
    });

    expect(result.deleted_numbers).toEqual([2, 1]);
    expect(result.deleted_count).toBe(2);

    // Remaining version is v3 only; follow-latest link stays intact.
    const remaining = await ctx.deps.db.db
      .selectFrom('versions')
      .select('number')
      .where('artifact_id', '=', v1.artifact.id)
      .execute();
    expect(remaining.map((r) => r.number)).toEqual([3]);

    const links = await ctx.deps.db.db
      .selectFrom('share_links')
      .select('id')
      .where('artifact_id', '=', v1.artifact.id)
      .execute();
    expect(links.map((l) => l.id)).toEqual([followLink.id]);
    expect(await isTombstoned(ctx.deps.db.db, 'share_link', expiredPinned.hash, clock.now())).toBe(
      true,
    );
    expect(await isTombstoned(ctx.deps.db.db, 'share_link', followLink.hash, clock.now())).toBe(
      false,
    );
    expect(await isTombstoned(ctx.deps.db.db, 'content_grant', grantV1.token, clock.now())).toBe(
      true,
    );

    // Unique blobs gone; shared blob kept.
    expect(await blobState(ctx.deps, sha('<p>v1 unique</p>'))).toEqual({
      row: false,
      object: false,
    });
    expect(await blobState(ctx.deps, sha('<p>v2 unique</p>'))).toEqual({
      row: false,
      object: false,
    });
    expect(await blobState(ctx.deps, sha(shared))).toEqual({ row: true, object: true });

    // Live events fired for deleted versions.
    expect(events).toEqual([
      { type: 'version.deleted', artifact_id: v1.artifact.id, number: 2 },
      { type: 'version.deleted', artifact_id: v1.artifact.id, number: 1 },
    ]);
  });

  test('protects open comments and active pinned shares by default, allows them only with explicit flags', async () => {
    const v1 = await publish({ 'index.html': '<p>v1</p>' });
    const v2 = await publish({ 'index.html': '<p>v2</p>' }, v1);
    const v3 = await publish({ 'index.html': '<p>v3</p>' }, v2);
    const v4 = await publish({ 'index.html': '<p>v4</p>' }, v3);

    await insertComment(v1.version);
    const pinnedV2 = await insertShareLink(v1.artifact.id, v2.version.id);

    const safePreview = await previewVersionCleanup(
      ctx.deps,
      asUser(publisher.user),
      v1.artifact.id,
      {
        mode: 'keep_recent',
        keepRecent: 1,
        allowOpenComments: false,
        allowPinnedShares: false,
      },
    );
    expect(safePreview.targets.map((t) => t.number)).toEqual([3]);
    expect(safePreview.protected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ number: 2, reasons: ['pinned_shares'] }),
        expect.objectContaining({ number: 1, reasons: ['open_comments'] }),
      ]),
    );

    const forcePreview = await previewVersionCleanup(
      ctx.deps,
      asUser(publisher.user),
      v1.artifact.id,
      {
        mode: 'keep_recent',
        keepRecent: 1,
        allowOpenComments: true,
        allowPinnedShares: true,
      },
    );
    expect(forcePreview.targets.map((t) => t.number)).toEqual([3, 2, 1]);
    expect(forcePreview.impact.open_thread_count).toBe(1);
    expect(forcePreview.impact.active_pinned_share_count).toBe(1);

    // Executing with force flags disabled must fail and delete nothing.
    await expect(
      executeVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
        numbers: [3, 2, 1],
        allowOpenComments: false,
        allowPinnedShares: false,
        confirmationToken: forcePreview.confirmation_token,
      }),
    ).rejects.toMatchObject({ status: 409 });

    const done = await executeVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
      numbers: [3, 2, 1],
      allowOpenComments: true,
      allowPinnedShares: true,
      confirmationToken: forcePreview.confirmation_token,
    });
    expect(done.deleted_numbers).toEqual([3, 2, 1]);
    expect(await isTombstoned(ctx.deps.db.db, 'share_link', pinnedV2.hash, clock.now())).toBe(true);
    const left = await ctx.deps.db.db
      .selectFrom('versions')
      .select('number')
      .where('artifact_id', '=', v1.artifact.id)
      .execute();
    expect(left.map((r) => r.number)).toEqual([v4.version.number]);
  });

  test('keep_recent counts surviving versions despite gaps and paginates deterministically', async () => {
    const v1 = await publish({ 'index.html': 'v1' });
    const v2 = await publish({ 'index.html': 'v2' }, v1);
    const v3 = await publish({ 'index.html': 'v3' }, v2);
    const v4 = await publish({ 'index.html': 'v4' }, v3);
    const v5 = await publish({ 'index.html': 'v5' }, v4);
    await publish({ 'index.html': 'v6' }, v5);

    // Create a gap by deleting v4 with the single-version API.
    await deleteVersion(ctx.deps, asUser(publisher.user), v1.artifact.id, 4);
    // Surviving versions: [6, 5, 3, 2, 1]. keep_recent=2 keeps [6, 5], eligible=[3, 2, 1].
    const page1 = await previewVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
      mode: 'keep_recent',
      keepRecent: 2,
      allowOpenComments: false,
      allowPinnedShares: false,
      limit: 2,
    });
    expect(page1.targets.map((t) => t.number)).toEqual([3, 2]);
    expect(page1.next_cursor).not.toBeNull();

    const page2 = await previewVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
      mode: 'keep_recent',
      keepRecent: 2,
      allowOpenComments: false,
      allowPinnedShares: false,
      limit: 2,
      cursor: page1.next_cursor,
    });
    expect(page2.targets.map((t) => t.number)).toEqual([1]);
    expect(page2.next_cursor).toBeNull();
  });

  test('refuses deleting current or last version, and rejects drift after preview', async () => {
    const v1 = await publish({ 'index.html': 'v1' });
    const v2 = await publish({ 'index.html': 'v2' }, v1);

    // Previewing current version marks it protected and leaves targets empty.
    const currentPreview = await previewVersionCleanup(
      ctx.deps,
      asUser(publisher.user),
      v1.artifact.id,
      {
        mode: 'versions',
        numbers: [2],
        allowOpenComments: true,
        allowPinnedShares: true,
      },
    );
    expect(currentPreview.targets).toEqual([]);
    expect(currentPreview.protected).toEqual([
      expect.objectContaining({ number: 2, reasons: ['current'] }),
    ]);

    // Drift 1: a comment arrives on v1 after preview.
    const p1 = await previewVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
      mode: 'versions',
      numbers: [1],
      allowOpenComments: false,
      allowPinnedShares: false,
    });
    await insertComment(v1.version);
    await expect(
      executeVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
        numbers: [1],
        allowOpenComments: false,
        allowPinnedShares: false,
        confirmationToken: p1.confirmation_token,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Drift 2: a new version is published after preview.
    const p2 = await previewVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
      mode: 'versions',
      numbers: [1],
      allowOpenComments: true,
      allowPinnedShares: false,
    });
    const v3 = await publish({ 'index.html': 'v3' }, v2);
    await expect(
      executeVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
        numbers: [1],
        allowOpenComments: true,
        allowPinnedShares: false,
        confirmationToken: p2.confirmation_token,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // Drift 3: another user cannot replay confirmation token.
    const p3 = await previewVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
      mode: 'versions',
      numbers: [2],
      allowOpenComments: false,
      allowPinnedShares: false,
    });
    await expect(
      executeVersionCleanup(ctx.deps, asUser(other.user), v1.artifact.id, {
        numbers: [2],
        allowOpenComments: false,
        allowPinnedShares: false,
        confirmationToken: p3.confirmation_token,
      }),
    ).rejects.toBeInstanceOf(AppError);

    // Ensure v1, v2, v3 are all still present.
    const rows = await ctx.deps.db.db
      .selectFrom('versions')
      .select('number')
      .where('artifact_id', '=', v1.artifact.id)
      .orderBy('number')
      .execute();
    expect(rows.map((r) => r.number)).toEqual([1, 2, v3.version.number]);
  });

  test('refuses a keep_recent batch when a retained historical version disappears', async () => {
    const v1 = await publish({ 'index.html': 'first' });
    const v2 = await publish({ 'index.html': 'second' }, v1);
    await publish({ 'index.html': 'current' }, v2);
    const auth = asUser(publisher.user);
    const flags = { allowOpenComments: false, allowPinnedShares: false };
    const preview = await previewVersionCleanup(ctx.deps, auth, v1.artifact.id, {
      mode: 'keep_recent',
      keepRecent: 2,
      ...flags,
    });
    expect(preview.targets.map((v) => v.number)).toEqual([1]);
    await deleteVersion(ctx.deps, auth, v1.artifact.id, 2);
    await expect(
      executeVersionCleanup(ctx.deps, auth, v1.artifact.id, {
        numbers: [1],
        confirmationToken: preview.confirmation_token,
        ...flags,
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(await blobState(ctx.deps, sha('first'))).toEqual({ row: true, object: true });
  });

  test('refuses a preview when another artifact starts using the same files', async () => {
    const v1 = await publish({ 'index.html': 'shared later' });
    await publish({ 'index.html': 'current' }, v1);
    const auth = asUser(publisher.user);
    const batch = { numbers: [1], allowOpenComments: false, allowPinnedShares: false };
    const preview = await previewVersionCleanup(ctx.deps, auth, v1.artifact.id, {
      mode: 'versions',
      ...batch,
    });
    await publish({ 'index.html': 'shared later' });
    await expect(
      executeVersionCleanup(ctx.deps, auth, v1.artifact.id, {
        ...batch,
        confirmationToken: preview.confirmation_token,
      }),
    ).rejects.toMatchObject({ status: 409 });
  });

  test('only one concurrent execution can commit the same batch', async () => {
    const v1 = await publish({ 'index.html': 'one' });
    const v2 = await publish({ 'index.html': 'two' }, v1);
    await publish({ 'index.html': 'three' }, v2);
    const auth = asUser(publisher.user);
    const batch = { numbers: [1, 2], allowOpenComments: false, allowPinnedShares: false };
    const preview = await previewVersionCleanup(ctx.deps, auth, v1.artifact.id, {
      mode: 'versions',
      ...batch,
    });
    const execute = () =>
      executeVersionCleanup(ctx.deps, auth, v1.artifact.id, {
        ...batch,
        confirmationToken: preview.confirmation_token,
      });
    const results = await Promise.allSettled([execute(), execute()]);
    expect(results).toEqual(
      expect.arrayContaining([
        { status: 'fulfilled', value: expect.objectContaining({ deleted_numbers: [2, 1] }) },
        { status: 'rejected', reason: expect.objectContaining({ status: 409 }) },
      ]),
    );
  });

  test('defers blob deletion while backup lease is held', async () => {
    const v1 = await publish({ 'index.html': 'backup-locked-v1' });
    await publish({ 'index.html': 'backup-locked-v2' }, v1);
    const preview = await previewVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
      mode: 'versions',
      numbers: [1],
      allowOpenComments: false,
      allowPinnedShares: false,
    });
    await ctx.deps.leases.acquire(BACKUP_LEASE, 'backup-job', 60_000);
    await executeVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
      numbers: [1],
      allowOpenComments: false,
      allowPinnedShares: false,
      confirmationToken: preview.confirmation_token,
    });
    expect(await blobState(ctx.deps, sha('backup-locked-v1'))).toEqual({ row: true, object: true });
    await ctx.deps.leases.release(BACKUP_LEASE, 'backup-job');
    await sweepBlobs(ctx.deps);
    expect(await blobState(ctx.deps, sha('backup-locked-v1'))).toEqual({
      row: false,
      object: false,
    });
    expect(await blobState(ctx.deps, sha('backup-locked-v2'))).toEqual({ row: true, object: true });
  });

  test('enforces per-version authorization in personal mode without partial deletion', async () => {
    const sctx = await spacesContext(dialect, 'personal');
    try {
      const fx = await spacesFixture(sctx);
      // Owner publishes v1, editor publishes v2, owner publishes v3 (current) in project P.
      const v1 = await publishFiles(
        sctx,
        fx.people.A.user,
        { 'index.html': 'owner-v1' },
        { kind: 'new_artifact', projectId: fx.ids.P, name: 'Mixed', tags: [] },
      );
      const v2 = await publishFiles(
        sctx,
        fx.people.E.user,
        { 'index.html': 'editor-v2' },
        { kind: 'new_version', artifactId: v1.artifact.id, expectedVersionId: v1.version.id },
      );
      await publishFiles(
        sctx,
        fx.people.A.user,
        { 'index.html': 'owner-v3' },
        { kind: 'new_version', artifactId: v1.artifact.id, expectedVersionId: v2.version.id },
      );

      // Editor previewing [1, 2] sees v1 as forbidden and only v2 as target.
      const editorPreview = await previewVersionCleanup(
        sctx.deps,
        asUser(fx.people.E.user),
        v1.artifact.id,
        {
          mode: 'versions',
          numbers: [1, 2],
          allowOpenComments: false,
          allowPinnedShares: false,
        },
      );
      expect(editorPreview.targets.map((t) => t.number)).toEqual([2]);
      expect(editorPreview.protected).toEqual([
        expect.objectContaining({ number: 1, reasons: ['forbidden'] }),
      ]);

      // Editor trying to execute deletion including v1 fails atomically (403); v2 stays intact.
      await expect(
        executeVersionCleanup(sctx.deps, asUser(fx.people.E.user), v1.artifact.id, {
          numbers: [1, 2],
          allowOpenComments: false,
          allowPinnedShares: false,
          confirmationToken: editorPreview.confirmation_token,
        }),
      ).rejects.toMatchObject({ status: 403 });

      const stillThere = await sctx.deps.db.db
        .selectFrom('versions')
        .select('number')
        .where('artifact_id', '=', v1.artifact.id)
        .orderBy('number')
        .execute();
      expect(stillThere.map((r) => r.number)).toEqual([1, 2, 3]);

      // Even the editor's own v2 is no longer deletable after a downgrade to viewer.
      await sctx.deps.db.db
        .updateTable('project_members')
        .set({ role: 'viewer' })
        .where('project_id', '=', fx.ids.P)
        .where('user_id', '=', fx.people.E.user.id)
        .execute();
      await expect(
        executeVersionCleanup(sctx.deps, asUser(fx.people.E.user), v1.artifact.id, {
          numbers: [2],
          allowOpenComments: false,
          allowPinnedShares: false,
          confirmationToken: editorPreview.confirmation_token,
        }),
      ).rejects.toMatchObject({ status: 403 });

      // Outsider sees 404, never 403.
      await expect(
        previewVersionCleanup(sctx.deps, asUser(fx.people.S.user), v1.artifact.id, {
          mode: 'keep_recent',
          keepRecent: 1,
          allowOpenComments: false,
          allowPinnedShares: false,
        }),
      ).rejects.toMatchObject({ status: 404 });
    } finally {
      await sctx.close();
    }
  });

  test('rejects execution on reply added, comment edited, same-count replacement, cross-version status swap or share replacement', async () => {
    const v1 = await publish({ 'index.html': '<p>v1</p>' });
    const v2 = await publish({ 'index.html': '<p>v2</p>' }, v1);
    const v3 = await publish({ 'index.html': '<p>v3</p>' }, v2);

    const rootV1 = await insertComment(v1.version, { body: 'initial v1' });
    const rootV2 = await insertComment(v2.version, {
      resolvedIn: v3.version.id,
      body: 'resolved v2',
    });
    const shareV1 = await insertShareLink(v1.artifact.id, v1.version.id);

    const takePreview = () =>
      previewVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
        mode: 'versions',
        numbers: [1, 2],
        allowOpenComments: true,
        allowPinnedShares: true,
      });

    // 1. Adding a reply to an already-included comment thread must invalidate the token.
    const pReply = await takePreview();
    await insertComment(v1.version, { parentId: rootV1, body: 'follow-up reply' });
    await expect(
      executeVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
        numbers: [1, 2],
        allowOpenComments: true,
        allowPinnedShares: true,
        confirmationToken: pReply.confirmation_token,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // 2. Editing a comment body (even at the same timestamp) must invalidate the token.
    const pEdit = await takePreview();
    await ctx.deps.db.db
      .updateTable('comments')
      .set({ body: 'edited body', edited_at: clock.now() })
      .where('id', '=', rootV1)
      .execute();
    await expect(
      executeVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
        numbers: [1, 2],
        allowOpenComments: true,
        allowPinnedShares: true,
        confirmationToken: pEdit.confirmation_token,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // 3. Swapping open/resolved status across v1 and v2 keeps batch totals identical, yet must 409.
    const pSwap = await takePreview();
    await ctx.deps.db.db
      .updateTable('comments')
      .set({ status: 'resolved', resolved_in_version_id: v3.version.id, resolved_at: clock.now() })
      .where('id', '=', rootV1)
      .execute();
    await ctx.deps.db.db
      .updateTable('comments')
      .set({ status: 'open', resolved_in_version_id: null, resolved_at: null })
      .where('id', '=', rootV2)
      .execute();
    await expect(
      executeVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
        numbers: [1, 2],
        allowOpenComments: true,
        allowPinnedShares: true,
        confirmationToken: pSwap.confirmation_token,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // 4. Replacing a comment with a brand-new one keeps counts and status identical, yet must 409.
    const pCommentReplace = await takePreview();
    await ctx.deps.db.db.deleteFrom('comments').where('id', '=', rootV2).execute();
    await insertComment(v2.version, { body: 'brand-new replacement open thread' });
    await expect(
      executeVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
        numbers: [1, 2],
        allowOpenComments: true,
        allowPinnedShares: true,
        confirmationToken: pCommentReplace.confirmation_token,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // 5. Replacing a pinned share link with a new one keeps counts identical, yet must 409.
    const pShareSwap = await takePreview();
    await ctx.deps.db.db.deleteFrom('share_links').where('id', '=', shareV1.id).execute();
    await insertShareLink(v1.artifact.id, v1.version.id);
    await expect(
      executeVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
        numbers: [1, 2],
        allowOpenComments: true,
        allowPinnedShares: true,
        confirmationToken: pShareSwap.confirmation_token,
      }),
    ).rejects.toMatchObject({ status: 409 });

    // None of the rejected attempts deleted anything.
    const surviving = await ctx.deps.db.db
      .selectFrom('versions')
      .select('number')
      .where('artifact_id', '=', v1.artifact.id)
      .orderBy('number')
      .execute();
    expect(surviving.map((r) => r.number)).toEqual([1, 2, 3]);
  });

  test('computes unique_blob_bytes without expanding every file sha into an IN parameter list', async () => {
    const shared = '/* shared */';
    const v1 = await publish({ 'index.html': '<p>v1</p>', 'shared.css': shared });
    await publish({ 'index.html': '<p>v2</p>', 'shared.css': shared }, v1);

    // Attach 33,000 unique blobs (> SQLite's 32,766 bind-parameter limit) to v1.
    const EXTRA = 33_000;
    const now = clock.now();
    await ctx.deps.db.db.transaction().execute(async (trx) => {
      const CHUNK = 500;
      for (let offset = 0; offset < EXTRA; offset += CHUNK) {
        const end = Math.min(EXTRA, offset + CHUNK);
        const blobRows = [];
        const fileRows = [];
        for (let i = offset; i < end; i++) {
          const digest = i.toString(16).padStart(64, '0');
          blobRows.push({ sha256: digest, size: 10, created_at: now });
          fileRows.push({
            version_id: v1.version.id,
            path: `f/${i}.txt`,
            sha256: digest,
            size: 10,
            content_type: 'text/plain',
          });
        }
        await trx.insertInto('blobs').values(blobRows).execute();
        await trx.insertInto('version_files').values(fileRows).execute();
      }
    });

    const preview = await previewVersionCleanup(ctx.deps, asUser(publisher.user), v1.artifact.id, {
      mode: 'versions',
      numbers: [1],
      allowOpenComments: false,
      allowPinnedShares: false,
    });
    expect(preview.impact.unique_blob_bytes).toBe(Buffer.byteLength('<p>v1</p>') + EXTRA * 10);
  });
});
