import { AppWindow, Ellipsis, Eye, FolderInput, Link2, Tag, Trash2 } from 'lucide-react';
import { Fragment, type ReactElement, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import type { ArtifactSummary } from '../api/dto.ts';
import { useProject } from '../api/library.ts';
import { useMe } from '../api/session.ts';
import { NO_RIGHTS, type Rights, rightsFor, standingOf, useVisibility } from '../api/spaces.ts';
import { reviewPath, runPath } from '../api/versions.ts';
import {
  cn,
  copyText,
  IconButton,
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
  toast,
} from '../ui/index.ts';
import { type ArtifactOpenMode, canOpenStandalone } from './open-mode.ts';

export type LibraryArtifactDialog = 'move' | 'tags' | 'delete';

export interface ArtifactActionsProps {
  artifact: ArtifactSummary;
  openMode: ArtifactOpenMode;
  /**
   * Rights computed by the collection from already-loaded project data, or `null` in personal
   * mode when the artifact's project is outside the loaded active project list (e.g. >200
   * projects); in that case the project is fetched only when the user opens this menu.
   */
  rights: Rights | null;
  onDialog(kind: LibraryArtifactDialog, trigger: HTMLButtonElement | null): void;
  surface: 'card' | 'row';
}

/**
 * Compact three-dot menu for a library card or row.
 * Up to five actions in three groups:
 *   1. Open standalone / Open in review (current HTML only) + Copy review link
 *   2. Move… + Edit tags… (when allowed to edit the artifact)
 *   3. Delete artifact… (when allowed to delete the artifact)
 * Empty groups never leave stray separators; if no actions apply, nothing renders.
 */
export function ArtifactActions({
  artifact,
  openMode,
  rights: precomputedRights,
  onDialog,
  surface,
}: ArtifactActionsProps) {
  const { t } = useTranslation();
  const me = useMe().data;
  const visibility = useVisibility();
  const [menuOpen, setMenuOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openingDialogRef = useRef(false);

  // Only fetch the artifact's project on demand when personal-mode standing was not in the
  // collection's already-loaded project data (e.g. search hit beyond the 200-project list).
  const needsProjectRead = menuOpen && visibility === 'personal' && precomputedRights === null;
  const lazyProject = useProject(artifact.project_id, { enabled: needsProjectRead });
  const rights: Rights =
    precomputedRights ??
    (me
      ? rightsFor(
          me,
          { created_by: artifact.created_by, can_manage: artifact.can_manage },
          standingOf(visibility, lazyProject.data),
        )
      : NO_RIGHTS);

  const hasCurrent = artifact.current_version !== null;
  const standaloneEligible = canOpenStandalone(artifact);
  const reviewHref = reviewPath(artifact.id);
  const runHref = runPath(artifact.id);

  async function copyReviewLink() {
    if (await copyText(window.location.origin + reviewHref)) {
      toast.success(t('web.comments.linkCopied'));
    } else {
      toast.error(t('web.comments.copyFailed'));
    }
  }

  function selectDialog(kind: LibraryArtifactDialog) {
    openingDialogRef.current = true;
    onDialog(kind, triggerRef.current);
  }

  const primaryGroup: ReactElement[] = [];
  if (standaloneEligible) {
    primaryGroup.push(
      openMode === 'standalone' ? (
        <MenuItem key="open-review" asChild icon={<Eye />}>
          <Link to={reviewHref}>{t('web.library.openInReview')}</Link>
        </MenuItem>
      ) : (
        <MenuItem key="open-standalone" asChild icon={<AppWindow />}>
          <a href={runHref} target="_blank" rel="noopener noreferrer">
            {t('web.review.openStandalone')}
          </a>
        </MenuItem>
      ),
    );
  }
  if (hasCurrent) {
    primaryGroup.push(
      <MenuItem key="copy-review" icon={<Link2 />} onSelect={() => void copyReviewLink()}>
        {t('web.review.copyReviewLink')}
      </MenuItem>,
    );
  }

  const manageGroup: ReactElement[] = [];
  if (rights.editArtifact) {
    manageGroup.push(
      <MenuItem key="move" icon={<FolderInput />} onSelect={() => selectDialog('move')}>
        {t('web.move.item')}
      </MenuItem>,
      <MenuItem key="tags" icon={<Tag />} onSelect={() => selectDialog('tags')}>
        {t('web.tags.edit')}
      </MenuItem>,
    );
  }

  const dangerGroup: ReactElement[] = [];
  if (rights.deleteArtifact) {
    dangerGroup.push(
      <MenuItem
        key="delete"
        tone="danger"
        icon={<Trash2 />}
        onSelect={() => selectDialog('delete')}
      >
        {t('web.review.deleteArtifact.item')}
      </MenuItem>,
    );
  }

  const groups = [
    { id: 'primary', items: primaryGroup },
    { id: 'manage', items: manageGroup },
    { id: 'danger', items: dangerGroup },
  ].filter((group) => group.items.length > 0);
  if (groups.length === 0) return null;

  return (
    <Menu open={menuOpen} onOpenChange={setMenuOpen}>
      <MenuTrigger asChild>
        <IconButton
          ref={triggerRef}
          label={t('web.library.artifactActions', { name: artifact.name })}
          icon={<Ellipsis />}
          size="sm"
          tooltip={false}
          className={cn(
            'text-fg-muted sm:text-fg-subtle sm:group-focus-within:text-fg-muted sm:group-hover:text-fg-muted hover:text-fg focus-visible:text-fg aria-expanded:bg-selected aria-expanded:text-fg',
            surface === 'card'
              ? 'size-7 after:absolute after:-inset-1.5 after:content-[""] hover:bg-surface-muted'
              : 'after:absolute after:-inset-1 after:content-[""] hover:bg-selected',
          )}
        />
      </MenuTrigger>
      <MenuContent
        align="end"
        onCloseAutoFocus={(event) => {
          // Do not pull focus back to the trigger when closing the menu to open a dialog.
          if (openingDialogRef.current) {
            event.preventDefault();
            openingDialogRef.current = false;
          }
        }}
      >
        {groups.map((group, index) => (
          <Fragment key={group.id}>
            {index > 0 ? <MenuSeparator /> : null}
            {group.items}
          </Fragment>
        ))}
      </MenuContent>
    </Menu>
  );
}
