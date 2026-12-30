import { type ExternalAction, type ExternalLinkAction, isWebhookAction } from '@pinwall/shared';
import type { Updateable } from 'kysely';
import type { ArtifactRow, ArtifactsTable } from '../db/schema.ts';
import type { AppDeps } from '../deps.ts';
import { badRequest, conflict, forbidden, notFound } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import { findWebhookInScope } from '../webhooks/scope.ts';
import { getArtifact, getTags, lockArtifact, normalizeTags } from './artifacts.ts';
import { reindexArtifact } from './search.ts';
import { assertCan, holdRoleIn, type Scope, seesAll, whereVisible } from './spaces.ts';

/**
 * Renames an artifact, moves it to another project or into a folder, or replaces its tags; only
 * what is given, all in one transaction, so a refused part (an unknown or archived project, a
 * folder of another project, a bad tag) leaves the rest unapplied. A change counts as an update:
 * `updated_at` moves, unless nothing differs from what is stored. A rename or new tags then reach
 * the search index.
 *
 * The artifact and the target project must be ones `scope` sees (else 404, as for missing ones).
 * The target project must not be archived (409); on Postgres its row stays share-locked until
 * the commit, so archiving it waits for a move that has already checked it. In personal mode the
 * viewer's role must allow changing the artifact, a move stays between projects of one owner,
 * and the viewer must be able to publish into the target (403 otherwise).
 *
 * `folderId` names a folder of the artifact's project, or of the target project when it moves
 * (404 with `details.field` `folder_id` for any other, or one that does not exist); `null` takes
 * the artifact out of its folder. A move to another project without `folderId` puts the artifact
 * at the top of the new project, so an artifact's folder is always one of its project's. On
 * Postgres the folder stays share-locked until the commit, so deleting it waits for the move.
 *
 * `externalAction` is a link, or a webhook that is configured and in scope for the artifact's
 * project (400 with `details.field` `external_action`, one message for unknown and out of scope).
 *
 * `externalLinks` replaces the whole list of links beside the action; an empty one clears it. The
 * action and the links are independent: changing one never touches the other.
 */
export async function updateArtifact(
  deps: AppDeps,
  scope: Scope,
  id: string,
  p: {
    name?: string;
    projectId?: string;
    tags?: readonly string[];
    folderId?: string | null;
    externalAction?: ExternalAction | null;
    externalLinks?: readonly ExternalLinkAction[];
  },
): Promise<ArtifactRow> {
  const { db, dialect } = deps.db;
  const tags = p.tags === undefined ? undefined : normalizeTags(p.tags);

  const { artifact, reindex } = await db.transaction().execute(async (trx) => {
    const now = deps.clock.now();
    const current =
      (await lockArtifact(trx, dialect, scope, id)) ?? (await getArtifact(trx, scope, id, now));
    assertCan(scope, await holdRoleIn(trx, dialect, scope, current.project_id), 'editArtifact', {
      publishedBy: current.created_by,
      userId: scope.kind === 'viewer' ? scope.user.id : undefined,
    });
    const patch: Updateable<ArtifactsTable> = {};

    if (p.name !== undefined && p.name !== current.name) patch.name = p.name;
    if (p.externalAction !== undefined) {
      // A webhook must be configured and usable on the artifact's project, which is where it
      // stays on this edit in personal mode: only a move within one owner's projects is allowed.
      if (p.externalAction !== null && isWebhookAction(p.externalAction)) {
        const hook = await findWebhookInScope(
          deps,
          trx,
          current.project_id,
          p.externalAction.webhook,
        );
        if (hook === undefined) {
          throw badRequest(t('artifact.webhookUnavailable'), { field: 'external_action' });
        }
      }
      const stored = p.externalAction === null ? null : JSON.stringify(p.externalAction);
      if (stored !== current.external_action) patch.external_action = stored;
    }
    if (p.externalLinks !== undefined) {
      const stored = p.externalLinks.length === 0 ? null : JSON.stringify(p.externalLinks);
      if (stored !== current.external_links) patch.external_links = stored;
    }

    if (p.projectId !== undefined && p.projectId !== current.project_id) {
      const project = await whereVisible(
        trx
          .selectFrom('projects')
          .select(['id', 'archived_at', 'owner_id'])
          .where('id', '=', p.projectId),
        scope,
        'projects.id',
      )
        .$if(dialect === 'postgres', (qb) => qb.forShare())
        .executeTakeFirst();
      if (project === undefined) throw notFound(t('project.notFound'));
      if (!seesAll(scope)) {
        const source = await trx
          .selectFrom('projects')
          .select('owner_id')
          .where('id', '=', current.project_id)
          .executeTakeFirstOrThrow();
        if (project.owner_id !== source.owner_id) {
          throw forbidden(t('spaces.move.otherSpace'), { reason: 'other_space' });
        }
        assertCan(scope, await holdRoleIn(trx, dialect, scope, project.id), 'publish');
      }
      if (project.archived_at !== null) throw conflict(t('project.archived'));
      patch.project_id = project.id;
    }

    const projectId = patch.project_id ?? current.project_id;
    if (p.folderId === null || (p.folderId === undefined && patch.project_id !== undefined)) {
      if (current.folder_id !== null) patch.folder_id = null;
    } else if (
      p.folderId !== undefined &&
      (p.folderId !== current.folder_id || patch.project_id !== undefined)
    ) {
      // Never the folder it is in, within its project: deleting that folder may hold the artifact.
      const folder = await trx
        .selectFrom('folders')
        .select('id')
        .where('id', '=', p.folderId)
        .where('project_id', '=', projectId)
        .$if(dialect === 'postgres', (qb) => qb.forShare())
        .executeTakeFirst();
      if (folder === undefined) throw notFound(t('folder.notFound'), { field: 'folder_id' });
      if (folder.id !== current.folder_id) patch.folder_id = folder.id;
    }

    let tagsChanged = false;
    if (tags !== undefined) {
      const before = await getTags(trx, id);
      tagsChanged = before.length !== tags.length || before.some((tag, i) => tag !== tags[i]);
      if (tagsChanged) {
        await trx.deleteFrom('artifact_tags').where('artifact_id', '=', id).execute();
        if (tags.length > 0) {
          await trx
            .insertInto('artifact_tags')
            .values(tags.map((tag) => ({ artifact_id: id, tag })))
            .execute();
        }
      }
    }

    if (Object.keys(patch).length === 0 && !tagsChanged) {
      return { artifact: current, reindex: false };
    }
    const change = { ...patch, updated_at: now };
    await trx.updateTable('artifacts').set(change).where('id', '=', id).execute();
    return {
      artifact: { ...current, ...change },
      reindex: patch.name !== undefined || tagsChanged,
    };
  });

  if (reindex) await reindexArtifact(deps, id);
  return artifact;
}
