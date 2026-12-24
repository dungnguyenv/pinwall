import { ChevronRight, Ellipsis, FolderOpen, Pencil, Plug, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router';
import type { Folder, Project } from '../api/dto.ts';
import { useArtifacts, useFolders, useProject, useTags } from '../api/library.ts';
import { useProjectRights } from '../api/spaces.ts';
import { PageHeader } from '../app/shell/page-header.tsx';
import { usePageTitle } from '../lib/page-title.ts';
import { ArtifactCollection, isEmptyCollection } from '../library/artifact-collection.tsx';
import { artifactPlace } from '../library/artifact-meta.tsx';
import { DeleteFolderDialog, FolderNameDialog } from '../library/folders/folder-dialogs.tsx';
import { TagEmptyState, TagFilter, useTagParam } from '../library/tags/tag-filter.tsx';
import { DropOverlay } from '../library/upload/drop-overlay.tsx';
import { UploadButton, UploadDialog } from '../library/upload/upload-dialog.tsx';
import { useUpload } from '../library/upload/use-upload.tsx';
import { useLibraryView, ViewToggle } from '../library/view-toggle.tsx';
import {
  Button,
  EmptyState,
  IconButton,
  LoadingRegion,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Skeleton,
} from '../ui/index.ts';
import { LibraryPage, PageError } from './library-page.tsx';

function FolderSkeleton() {
  const { t } = useTranslation();
  return (
    <LoadingRegion label={t('web.folder.loading')}>
      <div className="flex flex-col gap-5 pt-6 pb-6 md:pt-10">
        <Skeleton className="h-3.5 w-32" />
        <Skeleton className="h-8 w-64 max-w-full" />
        <Skeleton className="-mt-2 h-4 w-48" />
      </div>
    </LoadingRegion>
  );
}

/** Project › folder, above the folder's name: the project is a link, the folder is this page. */
function Breadcrumb({ project, folder }: { project: Project; folder: Folder }) {
  const { t } = useTranslation();
  return (
    <nav aria-label={t('web.folder.breadcrumb')} className="mb-1 flex min-w-0 items-center">
      <Link
        to={`/projects/${encodeURIComponent(project.id)}`}
        className="min-w-0 shrink truncate rounded-sm text-fg-muted text-sm hover:text-fg hover:underline hover:underline-offset-2"
      >
        {project.name}
      </Link>
      <ChevronRight aria-hidden="true" className="mx-1 size-3.5 shrink-0 text-fg-subtle" />
      <span aria-current="page" className="min-w-0 truncate text-fg-muted text-sm">
        {folder.name}
      </span>
    </nav>
  );
}

function FolderMenu({ onRename, onDelete }: { onRename(): void; onDelete(): void }) {
  const { t } = useTranslation();
  return (
    <Menu>
      <MenuTrigger asChild>
        <IconButton label={t('web.folder.menu')} icon={<Ellipsis />} variant="secondary" />
      </MenuTrigger>
      <MenuContent align="end">
        <MenuItem icon={<Pencil />} onSelect={onRename}>
          {t('web.folder.rename')}
        </MenuItem>
        <MenuItem tone="danger" icon={<Trash2 />} onSelect={onDelete}>
          {t('web.folder.delete')}
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

function FolderView({ projectId, folderId }: { projectId: string; folderId: string }) {
  const { t } = useTranslation();
  const project = useProject(projectId);
  const folders = useFolders(projectId);
  const [tag, setTag] = useTagParam();
  const tags = useTags({ projectId, folderId });
  const artifacts = useArtifacts({ projectId, folderId, ...(tag === null ? {} : { tag }) });
  const [view, setView] = useLibraryView();
  const [uploadOpen, setUploadOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const rights = useProjectRights(projectId);
  const folder = folders.data?.items.find((f) => f.id === folderId);
  const archived = project.data?.archived_at != null;
  const place = project.data && folder ? artifactPlace(t, project.data.name, folder) : '';
  const upload = useUpload({
    projectId,
    projectName: place,
    ...(folder ? { folderId: folder.id } : {}),
    disabled: archived || !rights.publish || folder === undefined,
  });
  usePageTitle(folder?.name ?? null);

  if (!project.data || !folders.data) {
    const failed = project.isError ? project : folders.isError ? folders : null;
    if (failed?.error) {
      return (
        <PageError
          error={failed.error}
          unavailableTitle={t('web.folder.unavailable')}
          onRetry={() => void failed.refetch()}
        />
      );
    }
    return <FolderSkeleton />;
  }

  const p = project.data;
  if (folder === undefined) {
    return (
      <PageHeader
        title={t('web.folder.unavailable')}
        description={<span role="alert">{t('web.folder.notFound')}</span>}
      >
        <div>
          <Button asChild variant="secondary">
            <Link to={`/projects/${encodeURIComponent(p.id)}`}>
              {t('web.folder.backToProject', { project: p.name })}
            </Link>
          </Button>
        </div>
      </PageHeader>
    );
  }

  const mayManage = rights.manageFolders && !archived;
  const listLabel = tag === null ? t('web.project.artifacts') : t('web.tags.tagged', { tag });
  const uploadButton = (label: string, variant: 'primary' | 'secondary') => (
    <UploadButton
      label={label}
      variant={variant}
      disabledReason={archived ? t('web.upload.archived') : null}
      onClick={() => setUploadOpen(true)}
    />
  );

  return (
    <>
      <PageHeader
        title={folder.name}
        breadcrumb={<Breadcrumb project={p} folder={folder} />}
        description={t('web.folder.summary', { count: folder.artifact_count, project: p.name })}
        actions={
          rights.publish || mayManage ? (
            <>
              {rights.publish ? uploadButton(t('web.upload.action'), 'primary') : null}
              {mayManage ? (
                <FolderMenu onRename={() => setRenaming(true)} onDelete={() => setDeleting(true)} />
              ) : null}
            </>
          ) : undefined
        }
      />

      <TagFilter query={tags} selected={tag} onSelect={setTag} className="pb-5" />
      {isEmptyCollection(artifacts) ? null : (
        <div className="flex items-center justify-between gap-3 pb-4">
          <h2 className="font-medium text-fg text-md">{listLabel}</h2>
          <ViewToggle value={view} onChange={setView} />
        </div>
      )}
      <ArtifactCollection
        query={artifacts}
        view={view}
        label={listLabel}
        project={p}
        empty={
          tag !== null ? (
            <TagEmptyState tag={tag} onClear={() => setTag(null)} />
          ) : (
            <EmptyState
              icon={<FolderOpen />}
              title={t('web.folder.emptyTitle')}
              description={
                rights.publish ? t('web.folder.emptyBody') : t('web.folder.viewerEmptyBody')
              }
              action={
                rights.publish ? (
                  <>
                    {uploadButton(t('web.upload.actionFiles'), 'secondary')}
                    <Button asChild variant="secondary" leadingIcon={<Plug />}>
                      <Link to="/connect">{t('web.project.connectAgent')}</Link>
                    </Button>
                  </>
                ) : undefined
              }
            />
          )
        }
      />
      {mayManage ? (
        <>
          <FolderNameDialog
            project={p}
            folder={folder}
            open={renaming}
            onOpenChange={setRenaming}
          />
          <DeleteFolderDialog
            project={p}
            folder={folder}
            open={deleting}
            onOpenChange={setDeleting}
          />
        </>
      ) : null}
      {rights.publish ? (
        <UploadDialog open={uploadOpen} onOpenChange={setUploadOpen} upload={upload} />
      ) : null}
      <DropOverlay
        label={place}
        disabled={archived || !rights.publish}
        reason={rights.publish ? undefined : t('web.upload.viewerOnly')}
        onSelection={upload.start}
      />
      {upload.inputs}
    </>
  );
}

/**
 * A folder of a project: where it is, its name and count, and its artifacts,
 * narrowed to a tag when one is chosen (`?tag=`), with upload into the folder
 * and, for those who may, Rename and Delete folder.
 */
export function FolderPage() {
  const { projectId = '', folderId = '' } = useParams();
  // Another folder starts fresh: no open dialog carries over.
  return (
    <LibraryPage>
      <FolderView key={`${projectId}/${folderId}`} projectId={projectId} folderId={folderId} />
    </LibraryPage>
  );
}
