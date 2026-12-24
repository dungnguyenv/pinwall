import { CircleAlert, Folder as FolderIcon, FolderUp } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import type { ArtifactSummary } from '../../api/dto.ts';
import { useFolders, useMoveArtifact, useProject, useProjects } from '../../api/library.ts';
import { moveTargets } from '../../api/spaces.ts';
import {
  Button,
  cn,
  Dialog,
  ErrorState,
  LoadingRegion,
  Select,
  Skeleton,
  toast,
} from '../../ui/index.ts';

/** The value of the choice "Top of the project". */
const TOP = '';

/** One choice of the list: a radio and its label, the whole row clickable. */
function Choice({
  name,
  value,
  checked,
  onChange,
  icon,
  children,
}: {
  name: string;
  value: string;
  checked: boolean;
  onChange(value: string): void;
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <label
      className={cn(
        'flex min-w-0 cursor-pointer items-center gap-3 rounded-md px-3 py-2 text-base text-fg hover:bg-surface-muted',
        checked && 'bg-selected hover:bg-selected',
      )}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked}
        onChange={() => onChange(value)}
        className="size-4 shrink-0 accent-accent"
      />
      <span aria-hidden="true" className="shrink-0 text-fg-muted [&>svg]:size-4">
        {icon}
      </span>
      <span className="min-w-0 truncate">{children}</span>
    </label>
  );
}

/**
 * Where `artifact` sits: in which project, and there in one of its folders or
 * at the top. The project is asked for only when there is another one it can
 * go to. Each opening starts from where it is; choosing where it is already
 * and moving closes the dialog without a request. A toast says where it went.
 */
export function MoveDialog({
  artifact,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: {
  artifact: ArtifactSummary;
  open: boolean;
  onOpenChange(open: boolean): void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const groupName = useId();
  const project = useProject(artifact.project_id, { enabled: open });
  const projects = useProjects(false, { enabled: open });
  const targets = project.data ? moveTargets(project.data, projects.data?.items ?? []) : [];
  const [targetId, setTargetId] = useState(artifact.project_id);
  const target = targets.find((p) => p.id === targetId) ?? project.data;
  const elsewhere = targetId !== artifact.project_id;
  const folders = useFolders(targetId, { enabled: open });
  const move = useMoveArtifact(artifact);
  const current = artifact.folder?.id ?? TOP;
  const [choice, setChoice] = useState(current);
  const [error, setError] = useState<string | null>(null);

  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setTargetId(artifact.project_id);
      setChoice(current);
      setError(null);
    }
  }

  const chooseProject = (id: string) => {
    setTargetId(id);
    setChoice(id === artifact.project_id ? current : TOP);
    setError(null);
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (move.isPending || target === undefined) return;
    if (!elsewhere && choice === current) {
      onOpenChange(false);
      return;
    }
    setError(null);
    const folderId = choice === TOP ? null : choice;
    move.mutate(
      { project: target, folderId },
      {
        onSuccess: (moved) => {
          onOpenChange(false);
          const folder = moved.folder?.name;
          if (folder === undefined) {
            toast.success(t('web.move.movedTop', { project: target.name }));
          } else if (elsewhere) {
            toast.success(t('web.move.movedProject', { folder, project: target.name }));
          } else {
            toast.success(t('web.move.moved', { folder }));
          }
        },
        onError: (caught) => setError(errorMessage(caught, t)),
      },
    );
  };

  let body: ReactNode;
  if (folders.data === undefined) {
    body = folders.isError ? (
      <ErrorState message={errorMessage(folders.error, t)} onRetry={() => void folders.refetch()} />
    ) : (
      <LoadingRegion label={t('web.folder.loading')}>
        <div className="flex flex-col gap-2">
          <Skeleton className="h-9 w-full" />
          <Skeleton className="h-9 w-full" />
        </div>
      </LoadingRegion>
    );
  } else {
    const items = folders.data.items;
    body = (
      <form id={formId} noValidate onSubmit={submit} className="flex flex-col gap-3">
        <fieldset className="flex min-w-0 flex-col">
          <legend className="sr-only">{t('web.move.choices')}</legend>
          <div className="-mx-1 flex max-h-72 flex-col gap-0.5 overflow-y-auto px-1">
            <Choice
              name={groupName}
              value={TOP}
              checked={choice === TOP}
              onChange={setChoice}
              icon={<FolderUp />}
            >
              {t('web.move.top')}
            </Choice>
            {items.map((folder) => (
              <Choice
                key={folder.id}
                name={groupName}
                value={folder.id}
                checked={choice === folder.id}
                onChange={setChoice}
                icon={<FolderIcon />}
              >
                {folder.name}
              </Choice>
            ))}
          </div>
        </fieldset>
        {items.length === 0 ? (
          <p className="text-fg-muted text-sm">{t('web.move.noFolders')}</p>
        ) : null}
        {error ? (
          <p
            role="alert"
            className="flex items-start gap-2 rounded-md bg-danger-soft px-3 py-2 text-danger text-sm"
          >
            <CircleAlert aria-hidden="true" className="mt-px size-4 shrink-0" />
            <span>{error}</span>
          </p>
        ) : null}
      </form>
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      title={t('web.move.title')}
      description={
        project.data === undefined
          ? undefined
          : t('web.move.description', { name: artifact.name, project: project.data.name })
      }
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {t('web.common.cancel')}
          </Button>
          <Button
            type="submit"
            form={formId}
            loading={move.isPending}
            disabled={folders.data === undefined || target === undefined}
          >
            {t('web.move.submit')}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {targets.length > 1 ? (
          <div className="flex flex-col gap-1.5">
            <Select
              label={t('web.move.project')}
              value={targetId}
              onValueChange={chooseProject}
              options={targets.map((p) => ({ value: p.id, label: p.name }))}
              disabled={move.isPending}
            />
            {elsewhere && target ? (
              <p className="text-fg-muted text-sm">
                {t('web.move.projectNote', { project: target.name })}
              </p>
            ) : null}
          </div>
        ) : null}
        {body}
      </div>
    </Dialog>
  );
}
