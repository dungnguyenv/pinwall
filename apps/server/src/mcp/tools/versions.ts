import {
  VERSION_CLEANUP_KEEP_MAX,
  VERSION_CLEANUP_MAX_TARGETS,
  type VersionCleanupProtectReason,
} from '@pinwall/shared';
import { z } from 'zod';
import { getArtifact } from '../../domain/artifacts.ts';
import { scopeForUser } from '../../domain/spaces.ts';
import {
  executeVersionCleanup,
  type PreviewCleanupInput,
  previewVersionCleanup,
} from '../../domain/version-cleanup.ts';
import { badRequest } from '../../lib/errors.ts';
import { t } from '../../lib/i18n.ts';
import { DESCRIPTIONS, FIELDS } from '../descriptions.ts';
import { flatten, formatBytes, withMore } from '../format.ts';
import { runTool } from '../results.ts';
import type { ToolModule } from '../server.ts';

const READ_ONLY = { readOnlyHint: true, idempotentHint: true, openWorldHint: false } as const;
const DESTRUCTIVE = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const;

const PreviewCleanupIn = z.object({
  artifact_id: z.string().min(1).max(100).describe(FIELDS.artifactId),
  versions: z
    .array(z.number().int().min(1))
    .min(1)
    .max(VERSION_CLEANUP_MAX_TARGETS)
    .optional()
    .describe(
      `Specific historical version numbers to preview (1 to ${VERSION_CLEANUP_MAX_TARGETS}). Omit when using keep_recent.`,
    ),
  keep_recent: z
    .number()
    .int()
    .min(1)
    .max(VERSION_CLEANUP_KEEP_MAX)
    .optional()
    .describe(
      `Keep this many newest surviving versions (1 to ${VERSION_CLEANUP_KEEP_MAX}) and preview older ones. Omit when passing versions.`,
    ),
  allow_open_comments: z
    .boolean()
    .default(false)
    .describe('true includes versions that still have open comments; default false protects them.'),
  allow_pinned_shares: z
    .boolean()
    .default(false)
    .describe(
      'true includes versions with active pinned share links; default false protects them. Follow-latest links are never deleted.',
    ),
  limit: z
    .number()
    .int()
    .min(1)
    .max(VERSION_CLEANUP_MAX_TARGETS)
    .default(50)
    .describe(
      `Most candidate versions to inspect per page (up to ${VERSION_CLEANUP_MAX_TARGETS}).`,
    ),
  cursor: z.string().min(1).max(1000).optional().describe(FIELDS.cursor),
});

const PruneVersionsIn = z.object({
  artifact_id: z.string().min(1).max(100).describe(FIELDS.artifactId),
  versions: z
    .array(z.number().int().min(1))
    .min(1)
    .max(VERSION_CLEANUP_MAX_TARGETS)
    .describe('The exact version numbers returned by preview_version_cleanup.'),
  confirmation_token: z
    .string()
    .min(1)
    .max(200)
    .describe('The confirmation_token returned by preview_version_cleanup for these versions.'),
  confirm: z
    .boolean()
    .describe('Must be true to execute deletion after reviewing the preview with the user.'),
  allow_open_comments: z
    .boolean()
    .default(false)
    .describe('Must match allow_open_comments from preview_version_cleanup.'),
  allow_pinned_shares: z
    .boolean()
    .default(false)
    .describe('Must match allow_pinned_shares from preview_version_cleanup.'),
});

const REASON_LABELS: Record<VersionCleanupProtectReason, string> = {
  current: 'current version',
  forbidden: 'not allowed to delete',
  open_comments: 'has open comments',
  pinned_shares: 'has active pinned share links',
};

/**
 * Historical version cleanup over MCP: read-only preview (`preview_version_cleanup`) followed by
 * explicitly confirmed atomic deletion (`prune_versions`). Both share the domain service with the
 * REST API.
 */
export const versionTools: ToolModule = (server, ctx) => {
  const { deps, auth } = ctx;

  server.registerTool(
    'preview_version_cleanup',
    {
      ...DESCRIPTIONS.preview_version_cleanup,
      inputSchema: PreviewCleanupIn,
      annotations: READ_ONLY,
    },
    runTool(ctx, async (a: z.output<typeof PreviewCleanupIn>) => {
      let input: PreviewCleanupInput;
      if (a.versions !== undefined && a.keep_recent === undefined) {
        input = {
          mode: 'versions',
          numbers: a.versions,
          allowOpenComments: a.allow_open_comments,
          allowPinnedShares: a.allow_pinned_shares,
        };
      } else if (a.keep_recent !== undefined && a.versions === undefined) {
        input = {
          mode: 'keep_recent',
          keepRecent: a.keep_recent,
          allowOpenComments: a.allow_open_comments,
          allowPinnedShares: a.allow_pinned_shares,
          limit: a.limit,
          cursor: a.cursor ?? null,
        };
      } else {
        // Triggered when caller supplies both `versions` and `keep_recent` or omits both.
        throw badRequest(t('version.cleanup.selection'), { field: 'versions' });
      }
      const scope = scopeForUser(deps, auth.user);
      const artifact = await getArtifact(deps.db.db, scope, a.artifact_id, deps.clock.now());
      const preview = await previewVersionCleanup(deps, auth, a.artifact_id, input);

      const lines: string[] = [
        t('mcp.versions.previewHeader', {
          name: flatten(artifact.name),
          artifact_id: preview.artifact_id,
          current: preview.current_version_number,
          total: preview.total_versions,
        }),
      ];

      if (preview.targets.length === 0) {
        lines.push(t('mcp.versions.previewNone'));
      } else {
        lines.push(
          t('mcp.versions.previewTargets', {
            count: preview.impact.version_count,
            quota: formatBytes(preview.impact.quota_bytes),
            unique: formatBytes(preview.impact.unique_blob_bytes),
            open_comments: preview.impact.open_thread_count,
            pinned_shares: preview.impact.active_pinned_share_count,
          }),
        );
        for (const item of preview.targets) {
          lines.push(
            t('mcp.versions.previewTargetItem', {
              number: item.number,
              quota: formatBytes(item.total_bytes),
              open_comments: item.open_thread_count,
              total_comments: item.open_thread_count + item.resolved_thread_count,
              pinned_shares: item.active_pinned_share_count,
            }),
          );
        }
      }

      if (preview.protected.length > 0) {
        lines.push(t('mcp.versions.previewProtectedHeader'));
        for (const item of preview.protected) {
          lines.push(
            t('mcp.versions.previewProtectedItem', {
              number: item.number,
              reasons: item.reasons.map((r) => REASON_LABELS[r]).join(', '),
            }),
          );
        }
      }

      if (preview.targets.length > 0) {
        lines.push(
          t('mcp.versions.previewConfirm', {
            artifact_id: preview.artifact_id,
            versions: preview.targets.map((item) => item.number).join(', '),
            comments: String(a.allow_open_comments),
            shares: String(a.allow_pinned_shares),
            token: preview.confirmation_token,
          }),
        );
      }

      return withMore(lines, 'preview_version_cleanup', preview.next_cursor);
    }),
  );

  server.registerTool(
    'prune_versions',
    {
      ...DESCRIPTIONS.prune_versions,
      inputSchema: PruneVersionsIn,
      annotations: DESTRUCTIVE,
    },
    runTool(ctx, async (a: z.output<typeof PruneVersionsIn>) => {
      // A call with confirm=false must leave even an otherwise valid batch intact.
      if (!a.confirm) {
        throw badRequest(t('version.cleanup.confirmRequired'), { field: 'confirm' });
      }
      const result = await executeVersionCleanup(deps, auth, a.artifact_id, {
        numbers: a.versions,
        allowOpenComments: a.allow_open_comments,
        allowPinnedShares: a.allow_pinned_shares,
        confirmationToken: a.confirmation_token,
      });
      return t('mcp.versions.pruned', {
        count: result.deleted_count,
        artifact_id: a.artifact_id,
        versions: result.deleted_numbers.map((n) => `v${n}`).join(', '),
        quota: formatBytes(result.quota_bytes_freed),
      });
    }),
  );
};
