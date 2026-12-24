import { type ReactNode, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../api/client.ts';
import type { ArtifactSummary, Project } from '../api/dto.ts';
import { type useArtifacts, useProjects } from '../api/library.ts';
import { useMe } from '../api/session.ts';
import { NO_RIGHTS, type Rights, rightsFor, standingOf, useVisibility } from '../api/spaces.ts';
import { Button, ErrorState, LoadingRegion, Skeleton } from '../ui/index.ts';
import { ArtifactActions, type LibraryArtifactDialog } from './artifact-actions.tsx';
import { ArtifactCard } from './artifact-card.tsx';
import { ArtifactRow } from './artifact-row.tsx';
import { DeleteArtifactDialog } from './delete-artifact-dialog.tsx';
import { MoveDialog } from './folders/move-dialog.tsx';
import { artifactPrimaryPath, resolveArtifactOpenMode, useOpenModeSync } from './open-mode.ts';
import { EditTagsDialog } from './tags/edit-tags-dialog.tsx';
import type { LibraryView } from './view-toggle.tsx';

const SKELETONS = 6;

/** Every column at least 220px wide, as many as fit; one on a phone. */
const GRID = 'grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-4';

function CollectionSkeleton({ view, label }: { view: LibraryView; label: string }) {
  const placeholders = Array.from({ length: SKELETONS }, (_, i) => `skeleton-${i}`);
  return (
    <LoadingRegion label={label}>
      {view === 'grid' ? (
        <div className={GRID}>
          {placeholders.map((key) => (
            <div key={key} className="overflow-hidden rounded-lg border border-border">
              <Skeleton className="aspect-[16/10] rounded-none" />
              <div className="flex flex-col gap-2 px-3.5 pt-3.5 pb-4">
                <Skeleton className="h-4 w-3/4" />
                <Skeleton className="h-3 w-2/5" />
              </div>
            </div>
          ))}
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          {placeholders.map((key) => (
            <div key={key} className="flex items-center gap-4 px-2 py-2">
              <Skeleton className="aspect-[16/10] w-18 shrink-0 sm:w-22" />
              <div className="flex flex-1 flex-col gap-2">
                <Skeleton className="h-4 w-1/2" />
                <Skeleton className="h-3 w-1/4" />
              </div>
            </div>
          ))}
        </div>
      )}
    </LoadingRegion>
  );
}

/** The pages loaded so far, in order. An artifact that moved between pages while they loaded shows once. */
function uniqueItems(pages: { items: ArtifactSummary[] }[]): ArtifactSummary[] {
  const seen = new Set<string>();
  const items: ArtifactSummary[] = [];
  for (const page of pages) {
    for (const artifact of page.items) {
      if (seen.has(artifact.id)) continue;
      seen.add(artifact.id);
      items.push(artifact);
    }
  }
  return items;
}

/** Whether the list has loaded and holds nothing, where grid or list would make no difference. */
export function isEmptyCollection(query: ReturnType<typeof useArtifacts>): boolean {
  return query.data?.pages.every((page) => page.items.length === 0) ?? false;
}

/**
 * A library list in whichever state its query is in: skeletons while the first
 * page loads, an error with Retry, `empty` when there is nothing, then the
 * grid or the list and a "Load more" button while pages remain. A failed later
 * page keeps what is shown and says why under it. Each artifact says where it
 * sits when `projectNames` is given.
 *
 * Action menus, rights resolution, open-mode preferences and dialogs are owned
 * here so every library view (All artifacts, project, folder, search) shares
 * identical behavior with zero per-card queries or per-card global listeners.
 */
export function ArtifactCollection({
  query,
  view,
  label,
  empty,
  projectNames,
  project,
}: {
  query: ReturnType<typeof useArtifacts>;
  view: LibraryView;
  label: string;
  empty: ReactNode;
  projectNames?: Map<string, string>;
  /** Passed on single-project and folder pages (including archived projects) to avoid extra project reads. */
  project?: Project;
}) {
  const { t } = useTranslation();
  const me = useMe().data;
  const visibility = useVisibility();
  const personal = visibility === 'personal';
  // Reuse the active projects list (already fetched by the shell/pages) to resolve roles in
  // personal mode without issuing a per-card `useProject` query.
  const activeProjects = useProjects(false, { enabled: personal && project === undefined });
  const projectsById = useMemo(
    () => new Map((activeProjects.data?.items ?? []).map((item) => [item.id, item])),
    [activeProjects.data],
  );
  // Single subscription for the whole list so changing open mode in another tab updates links.
  useOpenModeSync();

  // Keep the last opened dialog mounted with `open: false` after close so Radix runs
  // `onCloseAutoFocus` and restores focus to the card/row menu trigger.
  const [dialog, setDialog] = useState<{
    kind: LibraryArtifactDialog;
    artifact: ArtifactSummary;
    open: boolean;
    returnTo: HTMLButtonElement | null;
  } | null>(null);

  if (query.data === undefined) {
    if (query.isError) {
      return (
        <ErrorState message={errorMessage(query.error, t)} onRetry={() => void query.refetch()} />
      );
    }
    return <CollectionSkeleton view={view} label={t('web.library.loading')} />;
  }

  const items = uniqueItems(query.data.pages);
  if (items.length === 0) return <>{empty}</>;

  const rightsForItem = (artifact: ArtifactSummary): Rights | null => {
    if (!me) return NO_RIGHTS;
    if (!personal) {
      return rightsFor(
        me,
        { created_by: artifact.created_by, can_manage: artifact.can_manage },
        'team',
      );
    }
    const knownProject =
      project?.id === artifact.project_id ? project : projectsById.get(artifact.project_id);
    if (knownProject === undefined) return null;
    return rightsFor(
      me,
      { created_by: artifact.created_by, can_manage: artifact.can_manage },
      standingOf('personal', knownProject),
    );
  };

  const openDialog = (
    artifact: ArtifactSummary,
    kind: LibraryArtifactDialog,
    returnTo: HTMLButtonElement | null,
  ) => setDialog({ kind, artifact, open: true, returnTo });
  const onDialogOpenChange = (open: boolean) => setDialog((now) => (now ? { ...now, open } : null));
  const onDialogCloseAutoFocus = (event: Event) => {
    const target = dialog?.returnTo;
    // Skip restoring focus if the action removed this card/row from the list (e.g. delete or move).
    if (target?.isConnected) {
      event.preventDefault();
      target.focus({ preventScroll: true });
    }
  };

  const surface = view === 'grid' ? 'card' : 'row';

  return (
    <div className="flex flex-col gap-6">
      {view === 'grid' ? (
        <ul aria-label={label} className={GRID}>
          {items.map((artifact) => {
            const openMode = resolveArtifactOpenMode(me?.id, artifact);
            return (
              <li key={artifact.id} className="min-w-0">
                <ArtifactCard
                  artifact={artifact}
                  projectName={projectNames?.get(artifact.project_id)}
                  href={artifactPrimaryPath(artifact, openMode)}
                  menu={
                    <ArtifactActions
                      artifact={artifact}
                      openMode={openMode}
                      rights={rightsForItem(artifact)}
                      onDialog={(kind, trigger) => openDialog(artifact, kind, trigger)}
                      surface={surface}
                    />
                  }
                />
              </li>
            );
          })}
        </ul>
      ) : (
        <ul aria-label={label} className="-mx-2 flex flex-col gap-0.5">
          {items.map((artifact) => {
            const openMode = resolveArtifactOpenMode(me?.id, artifact);
            return (
              <li key={artifact.id} className="min-w-0">
                <ArtifactRow
                  artifact={artifact}
                  projectName={projectNames?.get(artifact.project_id)}
                  href={artifactPrimaryPath(artifact, openMode)}
                  menu={
                    <ArtifactActions
                      artifact={artifact}
                      openMode={openMode}
                      rights={rightsForItem(artifact)}
                      onDialog={(kind, trigger) => openDialog(artifact, kind, trigger)}
                      surface={surface}
                    />
                  }
                />
              </li>
            );
          })}
        </ul>
      )}
      {query.isFetchNextPageError ? (
        <p role="alert" className="text-center text-danger text-sm">
          {errorMessage(query.error, t)}
        </p>
      ) : null}
      {query.hasNextPage ? (
        <div className="flex justify-center">
          <Button
            variant="secondary"
            loading={query.isFetchingNextPage}
            onClick={() => void query.fetchNextPage()}
          >
            {t('web.library.loadMore')}
          </Button>
        </div>
      ) : null}
      {dialog?.kind === 'move' ? (
        <MoveDialog
          artifact={dialog.artifact}
          open={dialog.open}
          onOpenChange={onDialogOpenChange}
          onCloseAutoFocus={onDialogCloseAutoFocus}
        />
      ) : null}
      {dialog?.kind === 'tags' ? (
        <EditTagsDialog
          artifact={dialog.artifact}
          open={dialog.open}
          onOpenChange={onDialogOpenChange}
          onCloseAutoFocus={onDialogCloseAutoFocus}
        />
      ) : null}
      {dialog?.kind === 'delete' ? (
        <DeleteArtifactDialog
          artifact={dialog.artifact}
          open={dialog.open}
          onOpenChange={onDialogOpenChange}
          onCloseAutoFocus={onDialogCloseAutoFocus}
        />
      ) : null}
    </div>
  );
}
