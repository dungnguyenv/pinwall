import type { TFunction } from 'i18next';
import { Link as LinkIcon, MessageSquare } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ArtifactSummary } from '../api/dto.ts';
import { formatRelativeTime } from '../lib/format.ts';
import { Badge, cn } from '../ui/index.ts';
import { ArtifactFormatBadge } from './artifact-format.tsx';

/**
 * Where an artifact sits: its project's name, then its folder's when it is in
 * one ("Project / Folder").
 */
export function artifactPlace(
  t: TFunction,
  projectName: string,
  folder: ArtifactSummary['folder'],
): string {
  return folder
    ? t('web.artifact.place', { project: projectName, folder: folder.name })
    : projectName;
}

/**
 * Where an artifact sits, on a line of its own that shows above the artifact's name. It comes after
 * the name in the document, so the name still starts the link's name; the parent must be a flex
 * column.
 */
export function ArtifactPlace({
  artifact,
  projectName,
}: {
  artifact: ArtifactSummary;
  projectName: string;
}) {
  const { t } = useTranslation();
  const place = artifactPlace(t, projectName, artifact.folder);
  return (
    <span title={place} className="-order-1 truncate font-medium text-fg-muted text-sm">
      {place}
    </span>
  );
}

/** The version and update time, and the format. */
export function ArtifactMeta({ artifact }: { artifact: ArtifactSummary }) {
  const { t } = useTranslation();
  const time = formatRelativeTime(artifact.updated_at);
  const version = artifact.current_version;
  const meta = version
    ? t('web.artifact.meta', {
        version: t('web.artifact.versionShort', { number: version.number }),
        time,
      })
    : time;
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <span className="truncate text-fg-muted text-sm">{meta}</span>{' '}
      <ArtifactFormatBadge entryPath={version?.entry_path} />
    </span>
  );
}

/**
 * Open comment threads and sharing, each shown only when it is above zero. Members-only, the default, gets nothing.
 */
export function ArtifactSignals({
  artifact,
  className,
}: {
  artifact: ArtifactSummary;
  className?: string;
}) {
  const { t } = useTranslation();
  const threads = artifact.open_thread_count;
  const shared = artifact.share_link_count > 0;
  if (threads === 0 && !shared) return null;
  const comments = t('web.artifact.comments', { count: threads });
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-2', className)}>
      {threads > 0 ? (
        <span title={comments} className="inline-flex items-center gap-1 text-fg-muted text-sm">
          <MessageSquare aria-hidden="true" className="size-3.5 shrink-0" />
          <span aria-hidden="true" className="tabular-nums">
            {threads}
          </span>
          <span className="sr-only">{comments}</span>
        </span>
      ) : null}
      {/* Spaces between the parts, so a screen reader does not run them together. */}{' '}
      {shared ? (
        <Badge tone="accent" icon={<LinkIcon />}>
          {t('web.artifact.shared')}
        </Badge>
      ) : null}
    </span>
  );
}
