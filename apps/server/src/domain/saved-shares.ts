import type { SavedShareList, ShareInfo } from '@pinwall/shared';
import { z } from 'zod';
import type { UserRow } from '../db/schema.ts';
import type { AppDeps } from '../deps.ts';
import { decryptString, deriveKey, encryptString } from '../lib/crypto.ts';
import { decodeCursor, encodeCursor } from '../lib/cursor.ts';
import { gone } from '../lib/errors.ts';
import { t } from '../lib/i18n.ts';
import type { ShareState } from './share-access.ts';
import { shareViewerUrl } from './shares.ts';
import { rolesIn, scopeForUser } from './spaces.ts';

const Cursor = z.object({ at: z.number().int(), id: z.string() });

function tokenKey(deps: AppDeps, userId: string, linkId: string): Buffer {
  if (deps.config.secretKey === null) throw new Error('Missing instance secret key');
  return deriveKey(deps.config.secretKey, `saved-share:${userId}:${linkId}`);
}

export async function shareViewer(
  deps: AppDeps,
  state: ShareState,
  user: UserRow,
): Promise<NonNullable<ShareInfo['viewer']>> {
  const { db } = deps.db;
  const scope = scopeForUser(deps, user);
  const [roles, saved] = await Promise.all([
    rolesIn(db, scope, [state.artifact.project_id]),
    db
      .selectFrom('saved_shares')
      .select('share_link_id')
      .where('user_id', '=', user.id)
      .where('share_link_id', '=', state.link.id)
      .executeTakeFirst(),
  ]);
  return {
    user_id: user.id,
    name: user.name,
    review_artifact_id: roles.has(state.artifact.project_id) ? state.artifact.id : null,
    saved: saved !== undefined,
  };
}

/** Save only the token the reader already presented. The saved row never authorizes access. */
export async function saveShare(deps: AppDeps, state: ShareState, userId: string, token: string) {
  const { db, dialect } = deps.db;
  const fields = {
    artifact_name: state.artifact.name,
    sealed_token: encryptString(tokenKey(deps, userId, state.link.id), token),
  };
  await db.transaction().execute(async (trx) => {
    const link = await trx
      .selectFrom('share_links')
      .select(['revoked_at', 'expires_at'])
      .where('id', '=', state.link.id)
      .$if(dialect === 'postgres', (qb) => qb.forShare())
      .executeTakeFirst();
    const now = deps.clock.now();
    if (
      link === undefined ||
      link.revoked_at !== null ||
      (link.expires_at !== null && link.expires_at <= now)
    )
      throw gone(t('share.gone.message'));
    await trx
      .insertInto('saved_shares')
      .values({
        user_id: userId,
        share_link_id: state.link.id,
        saved_at: now,
        ...fields,
      })
      .onConflict((oc) => oc.columns(['user_id', 'share_link_id']).doUpdateSet(fields))
      .execute();
  });
}

export async function removeSavedShare(deps: AppDeps, userId: string, linkId: string) {
  await deps.db.db
    .deleteFrom('saved_shares')
    .where('user_id', '=', userId)
    .where('share_link_id', '=', linkId)
    .execute();
}

export async function listSavedShares(
  deps: AppDeps,
  userId: string,
  { limit, cursor }: { limit: number; cursor?: string },
): Promise<SavedShareList> {
  let query = deps.db.db
    .selectFrom('saved_shares as saved')
    .innerJoin('share_links as link', 'link.id', 'saved.share_link_id')
    .select([
      'saved.share_link_id',
      'saved.artifact_name',
      'saved.sealed_token',
      'saved.saved_at',
      'link.revoked_at',
      'link.expires_at',
    ])
    .where('saved.user_id', '=', userId);
  if (cursor !== undefined) {
    const after = decodeCursor(cursor, Cursor);
    query = query.where((eb) =>
      eb.or([
        eb('saved.saved_at', '<', after.at),
        eb.and([eb('saved.saved_at', '=', after.at), eb('saved.share_link_id', '<', after.id)]),
      ]),
    );
  }
  const rows = await query
    .orderBy('saved.saved_at', 'desc')
    .orderBy('saved.share_link_id', 'desc')
    .limit(limit + 1)
    .execute();
  const last = rows[limit - 1];
  const now = deps.clock.now();
  return {
    items: rows.slice(0, limit).map((row) => {
      let url: string | null = null;
      if (row.revoked_at === null && (row.expires_at === null || row.expires_at > now)) {
        try {
          const token = decryptString(tokenKey(deps, userId, row.share_link_id), row.sealed_token);
          url = shareViewerUrl(deps.config, token);
        } catch {
          deps.logger.warn('A saved share link could not be decrypted');
        }
      }
      return {
        id: row.share_link_id,
        artifact_name: row.artifact_name,
        saved_at: row.saved_at,
        url,
      };
    }),
    next_cursor:
      rows.length > limit && last
        ? encodeCursor({ at: last.saved_at, id: last.share_link_id })
        : null,
  };
}
