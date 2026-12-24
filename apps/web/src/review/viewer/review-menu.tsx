import { useQueryClient } from '@tanstack/react-query';
import {
  AppWindow,
  Copy,
  Database,
  Ellipsis,
  ExternalLink,
  FolderInput,
  Keyboard,
  Link2,
  Lock,
  Maximize,
  RotateCcw,
  SlidersHorizontal,
  Tag,
  Trash2,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import type { ArtifactSummary, VersionSummary } from '../../api/dto.ts';
import { useMe } from '../../api/session.ts';
import { mayExpose, useArtifactRights } from '../../api/spaces.ts';
import {
  rawPath,
  refreshVersions,
  restoreVersion,
  reviewPath,
  runPath,
} from '../../api/versions.ts';
import { useGoTo } from '../../lib/navigation.ts';
import { MoveDialog } from '../../library/folders/move-dialog.tsx';
import { canOpenStandalone } from '../../library/open-mode.ts';
import {
  Button,
  copyText,
  Dialog,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  toast,
} from '../../ui/index.ts';
import { DefaultOpenDialog } from './default-open-dialog.tsx';
import { DeleteArtifactDialog, DeleteVersionDialog } from './delete-dialogs.tsx';
import { ExternalActionDialog } from './external-action-dialog.tsx';
import { keysOf } from './shortcuts.ts';

// The 1.0 rule now lives in the rights module, which team mode runs; it is still exported here.
export { canDelete } from '../../api/spaces.ts';

export interface ReviewMenuProps {
  artifact: ArtifactSummary;
  /** The version on screen; null when the artifact has none. */
  shown: number | null;
  /** The version on screen as the server describes it; null or absent while it is not known. */
  shownVersion?: VersionSummary | null;
  /** Whether the review follows the latest version (`/a/:id`) rather than showing the one in its address. */
  follow: boolean;
  /** How many versions the artifact has, as far as is known: 0 until its list is read. */
  versionCount: number;
  onFullScreen(): void;
  onShortcuts(): void;
  /** Opens the tag editor, which the bar holds since its tags open it too. */
  onEditTags?(): void;
  /** Opens the personal storage dialog when this artifact has saved data, active access, or requested it. */
  onPersonalStorage?(): void;
  /** Items for the phone layout, whose bar has no room for them: Compare and Share. */
  extra?: ReactNode;
}

/**
 * More actions on the review screen: the page's links, full screen, the
 * keyboard shortcuts, moving the artifact to another project or folder, editing
 * its tags, and the version actions: restore the version on screen as the
 * current one, delete it, or delete the artifact. Moving, editing tags and
 * each version action show only when the person's rights allow them. Deleting asks first, with the warning about
 * backups; the server decides who may. A person whom the
 * server's policy does not let open raw links (an admin has to approve them)
 * gets one item in their place that says so, and no link to `/raw` at all.
 */
export function ReviewMenu(p: ReviewMenuProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const goTo = useGoTo();
  const { artifact, shown } = p;
  const rights = useArtifactRights(artifact);
  const me = useMe().data;
  // Without a `me` (never inside the shell) the 1.0 rule applies: raw links are open to everyone.
  const rawAllowed = me == null || mayExpose(me);
  const [rawExplained, setRawExplained] = useState(false);
  const [restoring, setRestoring] = useState(false);
  // The version a deletion asks about stays as it was when the menu item was chosen,
  // even if the review moves on while the dialog is open.
  const [deletingVersion, setDeletingVersion] = useState<{ number: number; open: boolean } | null>(
    null,
  );
  const [deletingArtifact, setDeletingArtifact] = useState(false);
  const [moving, setMoving] = useState(false);
  const [editingAction, setEditingAction] = useState(false);
  const [editingDefaultOpen, setEditingDefaultOpen] = useState(false);

  // Raw and review links name the version in the address, or the latest one when following.
  const pinned = p.follow ? null : shown;
  const reviewHref = reviewPath(artifact.id, pinned);
  const rawHref = rawPath(artifact.id, pinned);
  const runHref = runPath(artifact.id);

  const current = artifact.current_version;
  // Standalone mode always runs the current HTML version, so hide it on non-HTML and older versions.
  const showStandalone =
    artifact.kind === 'html' && shown !== null && current !== null && shown === current.number;
  const showDefaultOpen =
    canOpenStandalone(artifact) &&
    shown !== null &&
    current !== null &&
    shown === current.number &&
    me != null;
  const mayRestore =
    rights.publish && shown !== null && current !== null && shown !== current.number;
  const mayDelete = rights.deleteArtifact;
  const mayMove = rights.editArtifact;
  const mayDeleteVersion =
    shown !== null && rights.deleteVersion(p.shownVersion ?? null, p.versionCount);

  async function copyLink(path: string) {
    if (await copyText(window.location.origin + path)) toast.success(t('web.comments.linkCopied'));
    else toast.error(t('web.comments.copyFailed'));
  }

  /** Copies version `shown` over the current one, as a new version on top; then shows it. */
  async function restore() {
    if (restoring || shown === null || current === null) return;
    setRestoring(true);
    try {
      const restored = await restoreVersion(artifact.id, shown, current.id);
      await refreshVersions(queryClient, artifact.id);
      goTo(reviewPath(artifact.id));
      toast.success(t('web.review.restored', { number: shown, as: restored.number }));
    } catch (caught) {
      toast.error(errorMessage(caught, t));
    } finally {
      setRestoring(false);
    }
  }

  return (
    <>
      <Menu>
        <MenuTrigger asChild>
          <IconButton
            label={t('web.review.more')}
            icon={<Ellipsis />}
            size="sm"
            tooltipSide="bottom"
          />
        </MenuTrigger>
        <MenuContent align="end">
          {shown === null ? null : (
            <>
              {showStandalone ? (
                <MenuItem asChild icon={<AppWindow />}>
                  <a href={runHref} target="_blank" rel="noopener noreferrer">
                    {t('web.review.openStandalone')}
                  </a>
                </MenuItem>
              ) : null}
              {rawAllowed ? (
                <MenuItem asChild icon={<ExternalLink />}>
                  <a href={rawHref} target="_blank" rel="noopener noreferrer">
                    {t('web.review.openRaw')}
                  </a>
                </MenuItem>
              ) : (
                <MenuItem icon={<Lock />} onSelect={() => setRawExplained(true)}>
                  {t('web.review.rawUnavailable')}
                </MenuItem>
              )}
              <MenuItem icon={<Link2 />} onSelect={() => void copyLink(reviewHref)}>
                {t('web.review.copyReviewLink')}
              </MenuItem>
              {rawAllowed ? (
                <MenuItem icon={<Copy />} onSelect={() => void copyLink(rawHref)}>
                  {t('web.review.copyRawLink')}
                </MenuItem>
              ) : null}
            </>
          )}
          {p.extra}
          <MenuItem icon={<Maximize />} shortcut={keysOf('fullScreen')} onSelect={p.onFullScreen}>
            {t('web.review.fullScreen')}
          </MenuItem>
          <MenuItem icon={<Keyboard />} shortcut={keysOf('shortcuts')} onSelect={p.onShortcuts}>
            {t('web.shortcuts.title')}
          </MenuItem>
          {showDefaultOpen ? (
            <MenuItem icon={<SlidersHorizontal />} onSelect={() => setEditingDefaultOpen(true)}>
              {t('web.review.defaultOpen.item')}
            </MenuItem>
          ) : null}
          {p.onPersonalStorage ? (
            <MenuItem icon={<Database />} onSelect={p.onPersonalStorage}>
              {t('web.personalStorage.menuItem')}
            </MenuItem>
          ) : null}
          {mayMove || mayRestore || mayDeleteVersion || mayDelete ? <MenuSeparator /> : null}
          {mayMove ? (
            <MenuItem icon={<FolderInput />} onSelect={() => setMoving(true)}>
              {t('web.move.item')}
            </MenuItem>
          ) : null}
          {mayMove && p.onEditTags ? (
            <MenuItem icon={<Tag />} onSelect={p.onEditTags}>
              {t('web.tags.edit')}
            </MenuItem>
          ) : null}
          {rights.editArtifact ? (
            <MenuItem icon={<ExternalLink />} onSelect={() => setEditingAction(true)}>
              {t('web.externalAction.item')}
            </MenuItem>
          ) : null}
          {mayRestore ? (
            <MenuItem icon={<RotateCcw />} disabled={restoring} onSelect={() => void restore()}>
              {t('web.review.restore', { number: shown })}
            </MenuItem>
          ) : null}
          {mayDeleteVersion ? (
            <MenuItem
              icon={<Trash2 />}
              onSelect={() => setDeletingVersion({ number: shown, open: true })}
            >
              {t('web.review.deleteVersion.item', { number: shown })}
            </MenuItem>
          ) : null}
          {mayDelete ? (
            <MenuItem tone="danger" icon={<Trash2 />} onSelect={() => setDeletingArtifact(true)}>
              {t('web.review.deleteArtifact.item')}
            </MenuItem>
          ) : null}
        </MenuContent>
      </Menu>
      {editingAction && rights.editArtifact ? (
        <ExternalActionDialog artifact={artifact} onClose={() => setEditingAction(false)} />
      ) : null}
      <Dialog
        open={rawExplained}
        onOpenChange={setRawExplained}
        size="sm"
        title={t('web.review.rawUnavailable')}
        description={t('spaces.exposure.rawLink')}
        footer={
          <Button variant="secondary" onClick={() => setRawExplained(false)}>
            {t('web.common.close')}
          </Button>
        }
      />
      {deletingVersion ? (
        <DeleteVersionDialog
          artifact={artifact}
          number={deletingVersion.number}
          open={deletingVersion.open}
          onOpenChange={(open) => setDeletingVersion((now) => (now ? { ...now, open } : now))}
        />
      ) : null}
      {showDefaultOpen ? (
        <DefaultOpenDialog
          artifact={artifact}
          userId={me.id}
          open={editingDefaultOpen}
          onOpenChange={setEditingDefaultOpen}
        />
      ) : null}
      {mayMove ? <MoveDialog artifact={artifact} open={moving} onOpenChange={setMoving} /> : null}
      {mayDelete ? (
        <DeleteArtifactDialog
          artifact={artifact}
          open={deletingArtifact}
          onOpenChange={setDeletingArtifact}
          onDeleted={() => goTo(`/projects/${encodeURIComponent(artifact.project_id)}`)}
        />
      ) : null}
    </>
  );
}
