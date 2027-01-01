import { isWebhookAction } from '@pinwall/shared';
import type { InfiniteData, UseInfiniteQueryResult } from '@tanstack/react-query';
import { ChevronRight, ExternalLink, GitCompareArrows, Pencil, Send, Share } from 'lucide-react';
import { type RefObject, useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useLocation } from 'react-router';
import type { ApiError } from '../../api/client.ts';
import type { ArtifactSummary, VersionList, VersionSummary } from '../../api/dto.ts';
import { useProject } from '../../api/library.ts';
import { useArtifactRights } from '../../api/spaces.ts';
import { editPath } from '../../api/versions.ts';
import { claimHeadingFocus, HeadingFocusContext } from '../../app/shell/page-header.tsx';
import { useMediaQuery } from '../../lib/media.ts';
import { ArtifactFormatBadge } from '../../library/artifact-format.tsx';
import { folderPath } from '../../library/folders/folder-collection.tsx';
import { EditTagsDialog } from '../../library/tags/edit-tags-dialog.tsx';
import { Button, cn, MenuItem, Skeleton, Tooltip } from '../../ui/index.ts';
import type { Device } from '../frame/device.ts';
import { ShareDialog } from '../share/share-dialog.tsx';
import { CommentModeToggle, CommentsToggle } from './comment-toggles.tsx';
import { DevicePicker } from './device-picker.tsx';
import { ReviewMenu } from './review-menu.tsx';
import { TagsControl } from './tags-control.tsx';
import { VersionSwitcher } from './version-switcher.tsx';
import { WebhookRunDialog } from './webhook-run-dialog.tsx';

export interface TopBarProps {
  artifact: ArtifactSummary;
  headingRef: RefObject<HTMLHeadingElement | null>;
  phone: boolean;
  meId: string;
  /** The version shown; null while none is. */
  shown: number | null;
  /** The version shown as the server describes it; null while it is not known, or none is shown. */
  shownVersion: VersionSummary | null;
  /** Whether the review follows the latest version rather than one chosen in the address. */
  follow: boolean;
  versions: UseInfiniteQueryResult<InfiniteData<VersionList>, ApiError>;
  versionList: VersionSummary[];
  older: number | null;
  newer: number | null;
  onVersion(n: number): void;
  device: Device;
  customWidth: number;
  scale: number;
  onDevice(d: Device): void;
  onCustomWidth(width: number): void;
  compareHref: string;
  canComment: boolean;
  /** The page shown takes no comments (a PDF): comment mode is off and cannot be turned on. */
  viewOnly: boolean;
  commentMode: boolean;
  onCommentMode(): void;
  /** Whether the comments are showing: the docked panel, or the sheet on a phone. */
  commentsOpen: boolean;
  /** Open threads on the version shown; null until they are read. */
  openCount: number | null;
  onComments(): void;
  onFullScreen(): void;
  onShortcuts(): void;
}

/**
 * The project as a link, then its folder as one when the artifact is in a
 * folder, then the artifact's name as the page's heading. The heading takes
 * focus when the review screen is navigated to, as every page's does; moving
 * between versions leaves focus where it is.
 */
function Breadcrumb({
  artifact,
  phone,
  headingRef,
}: Pick<TopBarProps, 'artifact' | 'phone' | 'headingRef'>) {
  const { t } = useTranslation();
  const project = useProject(artifact.project_id);
  const pending = useContext(HeadingFocusContext);
  const { pathname } = useLocation();
  const mounted = useRef(false);

  useEffect(() => {
    if (claimHeadingFocus(pending, pathname) && !mounted.current) {
      headingRef.current?.focus({ preventScroll: true });
    }
  }, [headingRef, pending, pathname]);
  useEffect(() => {
    mounted.current = true;
  }, []);

  return (
    <nav aria-label={t('web.artifact.breadcrumb')} className="flex min-w-0 shrink items-center">
      {phone ? null : (
        <>
          {project.data ? (
            <Link
              to={`/projects/${encodeURIComponent(project.data.id)}`}
              className="min-w-0 max-w-48 shrink-[3] truncate rounded-sm text-fg-muted text-sm hover:text-fg hover:underline hover:underline-offset-2"
            >
              {project.data.name}
            </Link>
          ) : project.isError ? null : (
            <Skeleton className="h-3.5 w-20" />
          )}
          <ChevronRight aria-hidden="true" className="mx-1 size-3.5 shrink-0 text-fg-subtle" />
          {artifact.folder ? (
            <>
              <Link
                to={folderPath({ id: artifact.folder.id, project_id: artifact.project_id })}
                className="min-w-0 max-w-40 shrink-[3] truncate rounded-sm text-fg-muted text-sm hover:text-fg hover:underline hover:underline-offset-2"
              >
                {artifact.folder.name}
              </Link>
              <ChevronRight aria-hidden="true" className="mx-1 size-3.5 shrink-0 text-fg-subtle" />
            </>
          ) : null}
        </>
      )}
      <h1
        ref={headingRef}
        tabIndex={-1}
        title={artifact.name}
        className="min-w-0 truncate font-semibold text-fg text-md outline-none"
      >
        {artifact.name}
      </h1>
    </nav>
  );
}

/**
 * A webhook action's button. One that cannot run here (the webhook is gone or
 * out of this project's scope) stays focusable but does nothing, marked with
 * `aria-disabled` instead of `disabled` so keyboard focus can show the tooltip
 * that says why.
 */
function WebhookButton({
  label,
  available,
  disabled,
  onPress,
}: {
  label: string;
  available: boolean;
  disabled: boolean;
  onPress(): void;
}) {
  const { t } = useTranslation();
  const button = (
    <Button
      variant="secondary"
      size="sm"
      leadingIcon={<Send />}
      className={cn('max-w-36', !available && 'cursor-not-allowed opacity-45 hover:bg-surface')}
      disabled={disabled}
      aria-disabled={available ? undefined : true}
      onClick={available ? onPress : undefined}
    >
      <span className="truncate">{label}</span>
    </Button>
  );
  return available ? button : <Tooltip content={t('web.webhookRun.unavailable')}>{button}</Tooltip>;
}

/**
 * The review screen's slim bar. Left: where the artifact lives and its name,
 * then the version and the tags. Right: screen sizes, Compare, Edit (on the
 * newest version of a Markdown document, for whoever may publish), comment
 * mode, comments, Share and More actions; a narrow window has Edit in the
 * menu. On a phone it keeps the name, the version, the tags, comment mode,
 * comments and the menu, which takes Compare and Share. The tags and the menu
 * both open the tag editor, for whoever may change the artifact.
 */
export function TopBar(p: TopBarProps) {
  const { t } = useTranslation();
  const [sharing, setSharing] = useState(false);
  const [editingTags, setEditingTags] = useState(false);
  // The version the webhook action was pressed on; the confirmation keeps it if the review moves on.
  const [sendingVersion, setSendingVersion] = useState<VersionSummary | null>(null);
  const rights = useArtifactRights(p.artifact);
  const mayEditTags = rights.editArtifact;
  // Only the version on top can be edited: a save becomes the next one.
  const mayEditDocument =
    rights.publish &&
    p.artifact.kind === 'markdown' &&
    p.shown === p.artifact.current_version?.number;
  // Below this the bar has no room for one more button beside the name: the menu has it.
  const wide = useMediaQuery('(min-width: 1024px)');
  const editItem =
    !wide && mayEditDocument ? (
      <MenuItem asChild icon={<Pencil />}>
        <Link to={editPath(p.artifact.id)}>{t('web.document.edit')}</Link>
      </MenuItem>
    ) : null;
  const action = p.artifact.external_action;
  // The versions read so far; a next page means there are more than the first page holds.
  const versionCount = p.versions.hasNextPage
    ? Math.max(p.versionList.length, 2)
    : p.versionList.length;
  const formatBadge = <ArtifactFormatBadge entryPath={p.shownVersion?.entry_path} />;
  return (
    <header className="flex min-h-(--topbar-height) shrink-0 flex-col justify-center border-border border-b bg-canvas md:h-(--topbar-height)">
      <div className="flex h-10 items-center gap-1 px-2 md:h-full md:gap-1.5 md:px-3">
        <Breadcrumb artifact={p.artifact} phone={p.phone} headingRef={p.headingRef} />
        {p.phone ? null : formatBadge}
        {p.shown === null ? null : (
          <VersionSwitcher
            shown={p.shown}
            versions={p.versions}
            list={p.versionList}
            meId={p.meId}
            older={p.older}
            newer={p.newer}
            onChoose={p.onVersion}
          />
        )}
        <TagsControl
          artifact={p.artifact}
          editable={mayEditTags}
          onEdit={() => setEditingTags(true)}
        />
        <div className="min-w-2 flex-1" />
        {!p.phone && action !== undefined && !isWebhookAction(action) ? (
          <Button
            asChild
            variant="secondary"
            size="sm"
            leadingIcon={<ExternalLink />}
            className="max-w-36"
          >
            <a href={action.url} target="_blank" rel="noopener noreferrer">
              <span className="truncate">{action.label}</span>
            </a>
          </Button>
        ) : null}
        {!p.phone && action !== undefined && isWebhookAction(action) ? (
          <WebhookButton
            label={action.label}
            available={action.available}
            disabled={p.shownVersion === null}
            onPress={() => setSendingVersion(p.shownVersion)}
          />
        ) : null}
        {p.phone ? null : (
          <DevicePicker
            device={p.device}
            customWidth={p.customWidth}
            scale={p.scale}
            onDevice={p.onDevice}
            onCustomWidth={p.onCustomWidth}
          />
        )}
        {p.phone ? null : (
          <Button
            asChild
            variant="ghost"
            size="sm"
            leadingIcon={<GitCompareArrows />}
            className="px-2.5 text-fg-muted hover:text-fg lg:px-3"
          >
            <Link to={p.compareHref}>
              <span className="max-lg:sr-only">{t('web.review.compare')}</span>
            </Link>
          </Button>
        )}
        {wide && mayEditDocument ? (
          <Button
            asChild
            variant="ghost"
            size="sm"
            leadingIcon={<Pencil />}
            className="text-fg-muted hover:text-fg"
          >
            <Link to={editPath(p.artifact.id)}>{t('web.document.edit')}</Link>
          </Button>
        ) : null}
        {p.canComment ? (
          <CommentModeToggle on={p.commentMode} onToggle={p.onCommentMode} disabled={p.viewOnly} />
        ) : null}
        <CommentsToggle open={p.commentsOpen} count={p.openCount} onToggle={p.onComments} />
        {p.phone ? null : (
          <Button
            size="sm"
            leadingIcon={<Share />}
            className="ml-0.5"
            disabled={p.shown === null}
            onClick={() => setSharing(true)}
          >
            {t('web.review.share')}
          </Button>
        )}
        <ReviewMenu
          artifact={p.artifact}
          shown={p.shown}
          shownVersion={p.shownVersion}
          follow={p.follow}
          versionCount={versionCount}
          onFullScreen={p.onFullScreen}
          onShortcuts={p.onShortcuts}
          onEditTags={() => setEditingTags(true)}
          extra={
            p.phone ? (
              <>
                {action === undefined ? null : isWebhookAction(action) ? (
                  <MenuItem
                    icon={<Send />}
                    disabled={!action.available || p.shownVersion === null}
                    onSelect={() => setSendingVersion(p.shownVersion)}
                  >
                    {action.label}
                  </MenuItem>
                ) : (
                  <MenuItem asChild icon={<ExternalLink />}>
                    <a href={action.url} target="_blank" rel="noopener noreferrer">
                      {action.label}
                    </a>
                  </MenuItem>
                )}
                {editItem}
                <MenuItem asChild icon={<GitCompareArrows />}>
                  <Link to={p.compareHref}>{t('web.review.compare')}</Link>
                </MenuItem>
                <MenuItem
                  icon={<Share />}
                  disabled={p.shown === null}
                  onSelect={() => setSharing(true)}
                >
                  {t('web.review.share')}
                </MenuItem>
              </>
            ) : (
              editItem
            )
          }
        />
        <ShareDialog
          open={sharing}
          onOpenChange={setSharing}
          artifact={p.artifact}
          shown={p.shownVersion}
        />
        {sendingVersion !== null ? (
          <WebhookRunDialog
            artifact={p.artifact}
            version={sendingVersion}
            onClose={() => setSendingVersion(null)}
          />
        ) : null}
        {mayEditTags ? (
          <EditTagsDialog artifact={p.artifact} open={editingTags} onOpenChange={setEditingTags} />
        ) : null}
      </div>
      {p.phone ? <div className="mx-2 mb-1 empty:hidden">{formatBadge}</div> : null}
    </header>
  );
}
