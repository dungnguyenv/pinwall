import {
  Archive,
  ArchiveRestore,
  Ellipsis,
  FolderPlus,
  LayoutGrid,
  Pencil,
  Plug,
  Users,
  Webhook,
} from 'lucide-react';
import { type FormEvent, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router';
import { errorMessage } from '../api/client.ts';
import { Label, type Project } from '../api/dto.ts';
import { useArtifacts, useFolders, useProject, useTags, useUpdateProject } from '../api/library.ts';
import { usePublicConfig } from '../api/session.ts';
import { useProjectRights, useVisibility } from '../api/spaces.ts';
import { PageHeader } from '../app/shell/page-header.tsx';
import { formatRelativeTime } from '../lib/format.ts';
import { usePageTitle } from '../lib/page-title.ts';
import { ArtifactCollection, isEmptyCollection } from '../library/artifact-collection.tsx';
import { FolderCollection } from '../library/folders/folder-collection.tsx';
import { FolderNameDialog } from '../library/folders/folder-dialogs.tsx';
import { InstructionsEditor } from '../library/instructions-editor.tsx';
import { MembersDialog } from '../library/members/members-dialog.tsx';
import { TagEmptyState, TagFilter, useTagParam } from '../library/tags/tag-filter.tsx';
import { DropOverlay } from '../library/upload/drop-overlay.tsx';
import { UploadButton, UploadDialog } from '../library/upload/upload-dialog.tsx';
import { useUpload } from '../library/upload/use-upload.tsx';
import { useLibraryView, ViewToggle } from '../library/view-toggle.tsx';
import { WebhooksDialog } from '../library/webhooks/webhooks-dialog.tsx';
import {
  Button,
  Dialog,
  EmptyState,
  ErrorState,
  Field,
  IconButton,
  Input,
  LoadingRegion,
  Menu,
  MenuContent,
  MenuItem,
  MenuTrigger,
  Skeleton,
  toast,
} from '../ui/index.ts';
import { LibraryPage, PageError } from './library-page.tsx';

const MAX_NAME = 100;

function RenameDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Project;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const { t } = useTranslation();
  const update = useUpdateProject(project.id);
  const formId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(project.name);
  const [nameError, setNameError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setName(project.name);
      setNameError(null);
      setFormError(null);
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (update.isPending) return;
    const parsed = Label.safeParse(name);
    if (!parsed.success) {
      setNameError(t('web.project.nameRequired'));
      input.current?.focus();
      return;
    }
    if (parsed.data === project.name) {
      onOpenChange(false);
      return;
    }
    setFormError(null);
    update.mutate(
      { name: parsed.data },
      {
        onSuccess: () => onOpenChange(false),
        onError: (error) => setFormError(errorMessage(error, t)),
      },
    );
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('web.project.renameTitle')}
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {t('web.common.cancel')}
          </Button>
          <Button type="submit" form={formId} loading={update.isPending}>
            {t('web.common.save')}
          </Button>
        </>
      }
    >
      <form id={formId} noValidate onSubmit={submit} className="flex flex-col gap-4">
        <Field label={t('web.project.name')} error={nameError ?? formError}>
          {(control) => (
            <Input
              {...control}
              ref={input}
              value={name}
              maxLength={MAX_NAME}
              autoComplete="off"
              onChange={(event) => {
                setName(event.target.value);
                setNameError(null);
              }}
            />
          )}
        </Field>
      </form>
    </Dialog>
  );
}

function ProjectMenu({
  project,
  onRename,
  onWebhooks,
}: {
  project: Project;
  onRename(): void;
  /** Null where the owner may not add webhooks. */
  onWebhooks: (() => void) | null;
}) {
  const { t } = useTranslation();
  const update = useUpdateProject(project.id);
  const setArchived = (archived: boolean) =>
    update.mutate({ archived }, { onError: (error) => toast.error(errorMessage(error, t)) });
  return (
    <Menu>
      <MenuTrigger asChild>
        <IconButton
          label={t('web.project.menu')}
          icon={<Ellipsis />}
          variant="secondary"
          loading={update.isPending}
        />
      </MenuTrigger>
      <MenuContent align="end">
        <MenuItem icon={<Pencil />} onSelect={onRename}>
          {t('web.project.rename')}
        </MenuItem>
        {onWebhooks === null ? null : (
          <MenuItem icon={<Webhook />} onSelect={onWebhooks}>
            {t('web.projectWebhooks.menu')}
          </MenuItem>
        )}
        {project.is_default ? null : project.archived_at === null ? (
          <MenuItem icon={<Archive />} onSelect={() => setArchived(true)}>
            {t('web.project.archive')}
          </MenuItem>
        ) : (
          <MenuItem icon={<ArchiveRestore />} onSelect={() => setArchived(false)}>
            {t('web.project.unarchive')}
          </MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}

function ArchivedBanner({ project, canUnarchive }: { project: Project; canUnarchive: boolean }) {
  const { t } = useTranslation();
  const update = useUpdateProject(project.id);
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-3 rounded-lg bg-warning-soft px-4 py-3 sm:px-5">
      <Archive aria-hidden="true" className="size-4 shrink-0 text-warning" />
      <p className="min-w-0 flex-1 basis-56 text-base text-fg">{t('web.project.archivedBanner')}</p>
      {canUnarchive ? (
        <Button
          variant="secondary"
          size="sm"
          loading={update.isPending}
          onClick={() =>
            update.mutate(
              { archived: false },
              { onError: (error) => toast.error(errorMessage(error, t)) },
            )
          }
        >
          {t('web.project.unarchive')}
        </Button>
      ) : null}
    </div>
  );
}

function ProjectSkeleton() {
  const { t } = useTranslation();
  return (
    <LoadingRegion label={t('web.project.loading')}>
      <div className="flex flex-col gap-5 pt-6 pb-6 md:pt-10">
        <Skeleton className="h-8 w-64 max-w-full" />
        <Skeleton className="-mt-2 h-4 w-48" />
        <Skeleton className="h-24 w-full rounded-lg" />
      </div>
    </LoadingRegion>
  );
}

function ProjectView({ projectId }: { projectId: string }) {
  const { t } = useTranslation();
  const project = useProject(projectId);
  const folders = useFolders(projectId);
  const [tag, setTag] = useTagParam();
  const tags = useTags({ projectId });
  // The artifacts at the top of the project; those in folders are on the folders' pages. A tag
  // gathers the project's artifacts that carry it, whatever folder they are in.
  const artifacts = useArtifacts(
    tag === null ? { projectId, folderId: 'none' } : { projectId, tag },
  );
  const [view, setView] = useLibraryView();
  const [renaming, setRenaming] = useState(false);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [newFolderOpen, setNewFolderOpen] = useState(false);
  const [webhooksOpen, setWebhooksOpen] = useState(false);
  const ownWebhooks = usePublicConfig().data?.project_webhooks === true;
  // Members exist only in personal mode: in team mode there is no button and no request.
  const personal = useVisibility() === 'personal';
  // Rights are none until the role is known, and the page waits for the project, so a
  // control never shows for a moment and then goes.
  const rights = useProjectRights(projectId);
  const archived = project.data?.archived_at != null;
  const upload = useUpload({
    projectId,
    projectName: project.data?.name ?? '',
    disabled: archived || !rights.publish,
  });
  usePageTitle(project.data?.name ?? null);
  const projectName = project.data?.name;
  const projectNames = useMemo(
    () => new Map(projectName === undefined ? [] : [[projectId, projectName]]),
    [projectId, projectName],
  );

  if (!project.data) {
    if (project.isError) {
      return (
        <PageError
          error={project.error}
          unavailableTitle={t('web.project.unavailable')}
          onRetry={() => void project.refetch()}
        />
      );
    }
    return <ProjectSkeleton />;
  }

  const p = project.data;
  const folderItems = folders.data?.items ?? [];
  // While a tag is chosen, the folders step aside: the list holds the whole project.
  const hasFolders = tag === null && folderItems.length > 0;
  const listLabel = tag === null ? t('web.project.artifacts') : t('web.tags.tagged', { tag });
  // Folders are made, renamed and deleted only while the project is active.
  const mayFolder = rights.manageFolders && !archived;
  const newest = Math.max(
    p.updated_at,
    artifacts.data?.pages[0]?.items[0]?.updated_at ?? 0,
    ...folderItems.map((folder) => folder.updated_at),
  );
  const summary = t('web.project.summary', {
    count: p.artifact_count,
    time: formatRelativeTime(newest),
  });
  // A project shared with the person says whose it is and what they may do in it.
  const owner = p.owner?.name ?? t('web.project.someone');
  const roleNote =
    p.role === 'editor'
      ? t('web.project.sharedEditor', { owner })
      : p.role === 'viewer'
        ? t('web.project.sharedViewer', { owner })
        : null;
  // Whoever sees a project that everyone may view is told so, its owner above all.
  const everyoneNote = p.everyone_can_view === true ? t('web.project.everyoneNote') : null;
  const sharedNote =
    roleNote && everyoneNote ? `${roleNote} · ${everyoneNote}` : (roleNote ?? everyoneNote);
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
        title={p.name}
        description={
          sharedNote ? (
            <>
              <span className="block">{sharedNote}</span>
              <span className="block">{summary}</span>
            </>
          ) : (
            summary
          )
        }
        actions={
          personal || rights.publish || rights.manageProject || mayFolder ? (
            <>
              {mayFolder ? (
                <Button
                  variant="secondary"
                  leadingIcon={<FolderPlus />}
                  onClick={() => setNewFolderOpen(true)}
                >
                  {t('web.folder.new')}
                </Button>
              ) : null}
              {personal ? (
                <Button
                  variant="secondary"
                  leadingIcon={<Users />}
                  onClick={() => setMembersOpen(true)}
                >
                  {t('web.members.button')}
                </Button>
              ) : null}
              {rights.publish ? uploadButton(t('web.upload.action'), 'primary') : null}
              {rights.manageProject ? (
                <ProjectMenu
                  project={p}
                  onRename={() => setRenaming(true)}
                  onWebhooks={ownWebhooks ? () => setWebhooksOpen(true) : null}
                />
              ) : null}
            </>
          ) : undefined
        }
      >
        {archived ? <ArchivedBanner project={p} canUnarchive={rights.manageProject} /> : null}
        <InstructionsEditor project={p} editable={rights.manageProject} />
      </PageHeader>

      <TagFilter query={tags} selected={tag} onSelect={setTag} className="pb-5" />
      {hasFolders || !isEmptyCollection(artifacts) ? (
        <div className="flex items-center justify-between gap-3 pb-4">
          <h2 className="font-medium text-fg text-md">
            {hasFolders ? t('web.folder.folders') : listLabel}
          </h2>
          <ViewToggle value={view} onChange={setView} />
        </div>
      ) : null}
      {folders.isError && tag === null ? (
        <div className="pb-6">
          <ErrorState message={t('web.folder.loadFailed')} onRetry={() => void folders.refetch()} />
        </div>
      ) : null}
      {hasFolders ? (
        <FolderCollection folders={folderItems} view={view} label={t('web.folder.folders')} />
      ) : null}
      {hasFolders && !isEmptyCollection(artifacts) ? (
        <h2 className="pt-8 pb-4 font-medium text-fg text-md">{t('web.project.artifacts')}</h2>
      ) : null}
      <ArtifactCollection
        query={artifacts}
        view={view}
        label={listLabel}
        // With a tag the list mixes folders, so each artifact says where it sits.
        projectNames={tag === null ? undefined : projectNames}
        // A tag nothing carries offers the way back. A project with folders only says nothing
        // about its empty top; one still loading them waits.
        empty={
          tag !== null ? (
            <TagEmptyState tag={tag} onClear={() => setTag(null)} />
          ) : folders.data === undefined || hasFolders ? null : (
            <EmptyState
              icon={<LayoutGrid />}
              title={t('web.project.emptyTitle')}
              description={
                rights.publish ? t('web.project.emptyBody') : t('web.project.viewerEmptyBody')
              }
              action={
                <>
                  {rights.publish ? uploadButton(t('web.upload.actionFiles'), 'secondary') : null}
                  <Button asChild variant="secondary" leadingIcon={<Plug />}>
                    <Link to="/connect">{t('web.project.connectAgent')}</Link>
                  </Button>
                </>
              }
            />
          )
        }
      />
      {mayFolder ? (
        <FolderNameDialog project={p} open={newFolderOpen} onOpenChange={setNewFolderOpen} />
      ) : null}
      {rights.manageProject ? (
        <RenameDialog project={p} open={renaming} onOpenChange={setRenaming} />
      ) : null}
      {webhooksOpen ? <WebhooksDialog project={p} onClose={() => setWebhooksOpen(false)} /> : null}
      {rights.publish ? (
        <UploadDialog open={uploadOpen} onOpenChange={setUploadOpen} upload={upload} />
      ) : null}
      {personal ? (
        <MembersDialog project={p} open={membersOpen} onOpenChange={setMembersOpen} />
      ) : null}
      <DropOverlay
        label={p.name}
        disabled={archived || !rights.publish}
        reason={rights.publish ? undefined : t('web.upload.viewerOnly')}
        onSelection={upload.start}
      />
      {upload.inputs}
    </>
  );
}

/**
 * A project: its name and counts, the instructions agents read, its folders,
 * and the artifacts at its top; or, with a tag chosen (`?tag=`), every
 * artifact of the project that carries it.
 */
export function ProjectPage() {
  const { projectId = '' } = useParams();
  // A new project starts fresh: no half-typed instructions or open dialog carry over.
  return (
    <LibraryPage>
      <ProjectView key={projectId} projectId={projectId} />
    </LibraryPage>
  );
}
