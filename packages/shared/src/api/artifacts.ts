import { z } from 'zod';
import { page, Timestamp, wellFormed } from './common.ts';
import { PublishWarning } from './publish.ts';
import { WebhookName } from './webhooks.ts';

/**
 * The account that published a version, an agent's publishes included: an agent acts as the person
 * it is connected for. The name is null when the sign-in provider sent none, or only an email.
 */
export const VersionPublisher = z.object({ id: z.string(), name: z.string().nullable() });
export type VersionPublisher = z.infer<typeof VersionPublisher>;

/** One version as listed: what it holds, where it came from, and whether it is the current one. */
export const VersionSummary = z.object({
  id: z.string(),
  number: z.number().int(),
  /** The entry page's title, when it has one. */
  title: z.string().nullable(),
  entry_path: z.string(),
  theme_color: z.string().nullable(),
  has_thumbnail: z.boolean(),
  file_count: z.number().int(),
  total_bytes: z.number().int(),
  message: z.string().nullable(),
  source: z.enum(['mcp', 'inline', 'api', 'web', 'restore']),
  /** For a restored version, the version it was copied from. */
  restored_from_version_id: z.string().nullable(),
  warnings: z.array(PublishWarning),
  created_by: z.string().nullable(),
  /** Who `created_by` is; null once that account is gone. */
  publisher: VersionPublisher.nullable(),
  created_at: Timestamp,
  is_current: z.boolean(),
});
export type VersionSummary = z.infer<typeof VersionSummary>;

export const VersionList = page(VersionSummary);
export type VersionList = z.infer<typeof VersionList>;

/** A file of a version. `content_type` is what the file is served as. */
export const VersionFile = z.object({
  path: z.string(),
  size: z.number().int(),
  content_type: z.string(),
  sha256: z.string(),
});
export type VersionFile = z.infer<typeof VersionFile>;

export const VersionFileList = page(VersionFile);
export type VersionFileList = z.infer<typeof VersionFileList>;

export const EXTERNAL_ACTION_LABEL_MAX = 64;
export const EXTERNAL_ACTION_URL_MAX = 2048;
/** How many links an artifact holds beside its external action. */
export const EXTERNAL_LINKS_MAX = 10;

export const ExternalActionUrl = wellFormed(z.string().trim().max(EXTERNAL_ACTION_URL_MAX)).refine(
  (text) => {
    if (!/^https?:\/\//i.test(text)) return false;
    try {
      const url = new URL(text);
      return (
        (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
      );
    } catch {
      return false;
    }
  },
);

const ExternalActionLabel = wellFormed(z.string().trim().min(1).max(EXTERNAL_ACTION_LABEL_MAX));

/** A browser navigation chosen by someone who may edit the artifact. */
export const ExternalLinkAction = z.strictObject({
  label: ExternalActionLabel,
  url: ExternalActionUrl,
});
export type ExternalLinkAction = z.infer<typeof ExternalLinkAction>;

/** The links an artifact has beside its external action, in the order they show. */
export const ExternalLinks = z.array(ExternalLinkAction).max(EXTERNAL_LINKS_MAX);
export type ExternalLinks = z.infer<typeof ExternalLinks>;

/** A call to a webhook the admin configured, by name; the server never stores its URL here. */
export const ExternalWebhookAction = z.strictObject({
  label: ExternalActionLabel,
  webhook: WebhookName,
});
export type ExternalWebhookAction = z.infer<typeof ExternalWebhookAction>;

/** What PATCH accepts and the column stores: a link or a webhook, never both. */
export const ExternalAction = z.union([ExternalLinkAction, ExternalWebhookAction]);
export type ExternalAction = z.infer<typeof ExternalAction>;

/** What an artifact lists: a webhook action also says whether the caller can run it now. */
export const ExternalActionView = z.union([
  ExternalLinkAction,
  ExternalWebhookAction.extend({ available: z.boolean() }),
]);
export type ExternalActionView = z.infer<typeof ExternalActionView>;

/**
 * What PATCH accepts: an action as read back from an artifact works too, so a webhook action may
 * carry the read-only `available`, which is dropped and never stored. A link or a webhook, never both.
 */
export const ExternalActionInput = z.union([
  ExternalLinkAction,
  ExternalWebhookAction.extend({ available: z.boolean().optional() }).transform(
    ({ available: _available, ...action }): ExternalWebhookAction => action,
  ),
]);

export function isWebhookAction<T extends { label: string }>(
  action: T,
): action is Extract<T, { webhook: string }> {
  return 'webhook' in action;
}

/** An artifact with its current version. The links live on the app origin and never change. */
export const ArtifactSummary = z.object({
  id: z.string(),
  project_id: z.string(),
  name: z.string(),
  kind: z.enum(['html', 'markdown']),
  /** Normalized, sorted. */
  tags: z.array(z.string()),
  current_version: VersionSummary.nullable(),
  /** The newest number given out; deleted versions leave gaps. */
  latest_number: z.number().int(),
  /** Comment threads not resolved yet. */
  open_thread_count: z.number().int(),
  /** Share links that still open: neither revoked nor expired. */
  share_link_count: z.number().int(),
  created_by: z.string().nullable(),
  created_at: Timestamp,
  updated_at: Timestamp,
  links: z.object({
    /** The review page; it follows the newest version. */
    review: z.string(),
    /** The raw files of the newest version. */
    raw: z.string(),
  }),
  /** The folder of the project the artifact is in; `null` at the top of the project. */
  folder: z.object({ id: z.string(), name: z.string() }).nullable(),
  external_action: ExternalActionView.optional(),
  /** Links beside the action, which may be a link as well; absent when there are none. */
  external_links: ExternalLinks.optional(),
  /**
   * Whether the caller may rename, retag, move or delete the artifact. Sent only in `personal`
   * mode.
   */
  can_manage: z.boolean().optional(),
});
export type ArtifactSummary = z.infer<typeof ArtifactSummary>;

export const ArtifactList = page(ArtifactSummary);
export type ArtifactList = z.infer<typeof ArtifactList>;

/**
 * Only the fields given change; `tags` replaces the whole set. `folder_id` puts the artifact in a
 * folder of its project (after a move, of the new one); `null` takes it out, to the top of the
 * project. `external_links` replaces the whole list, `[]` clearing it, and neither it nor
 * `external_action` ever changes the other.
 */
export const UpdateArtifactRequest = z.object({
  name: wellFormed(z.string().trim().min(1).max(200)).optional(),
  project_id: z.string().optional(),
  tags: z.array(wellFormed(z.string())).max(20).optional(),
  folder_id: z.string().min(1).max(100).nullable().optional(),
  external_action: ExternalActionInput.nullable().optional(),
  external_links: ExternalLinks.optional(),
});
export type UpdateArtifactRequest = z.infer<typeof UpdateArtifactRequest>;

/** Restores on top of the version the caller saw, so a newer one is not overwritten unseen. */
export const RestoreRequest = z.object({ expected_version_id: z.string() });
export type RestoreRequest = z.infer<typeof RestoreRequest>;
