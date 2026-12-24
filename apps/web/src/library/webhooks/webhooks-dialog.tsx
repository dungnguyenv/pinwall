import { PROJECT_WEBHOOKS_MAX } from '@pinwall/shared';
import { Pencil, Plus, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import type { Project, ProjectWebhook } from '../../api/dto.ts';
import {
  useProjectWebhooks,
  useRemoveProjectWebhook,
  useSaveProjectWebhook,
} from '../../api/project-webhooks.ts';
import { useRowDialog } from '../../pages/settings/use-row-dialog.ts';
import {
  Button,
  ConfirmDialog,
  Dialog,
  ErrorState,
  IconButton,
  LoadingRegion,
  Skeleton,
} from '../../ui/index.ts';
import { WebhookForm } from './webhook-form.tsx';

/**
 * The webhooks the owner added to a project. The form to add or change one takes the place of the
 * list in the same dialog. Mounted only while it is open.
 */
export function WebhooksDialog({ project, onClose }: { project: Project; onClose(): void }) {
  const { t } = useTranslation();
  const webhooks = useProjectWebhooks(project.id);
  const save = useSaveProjectWebhook(project.id);
  const remove = useRemoveProjectWebhook(project.id);
  const removing = useRowDialog<ProjectWebhook>();
  /** The webhook being changed, `'new'` for one being added, or null for the list. */
  const [editing, setEditing] = useState<ProjectWebhook | 'new' | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  // Back from the form, whose buttons are gone: the focus would fall out of the dialog.
  useEffect(() => {
    if (editing === null && wasEditing.current) addButton.current?.focus();
    wasEditing.current = editing !== null;
  }, [editing]);

  const items = webhooks.data?.items;
  const title =
    editing === null
      ? t('web.projectWebhooks.title', { project: project.name })
      : editing === 'new'
        ? t('web.projectWebhooks.addTitle')
        : t('web.projectWebhooks.editTitle', { title: editing.title });

  return (
    <>
      <Dialog
        open
        onOpenChange={(open) => {
          // A refused save must find the form still there, with what was typed.
          if (!open && !save.isPending) onClose();
        }}
        title={title}
        description={editing === null ? t('web.projectWebhooks.description') : undefined}
      >
        {editing !== null ? (
          <WebhookForm
            webhook={editing === 'new' ? null : editing}
            save={save}
            onDone={() => setEditing(null)}
          />
        ) : items ? (
          <div className="flex flex-col items-start gap-4">
            {items.length === 0 ? (
              <p className="w-full rounded-lg border border-border-strong border-dashed px-4 py-5 text-center text-fg-muted text-sm">
                {t('web.projectWebhooks.empty')}
              </p>
            ) : (
              <ul
                aria-label={t('web.projectWebhooks.listLabel')}
                className="w-full divide-y divide-border"
              >
                {items.map((webhook) => (
                  <li key={webhook.name} className="flex items-center gap-2 py-3">
                    <div className="min-w-0 flex-1">
                      <p className="break-words font-medium text-base text-fg">{webhook.title}</p>
                      <p className="break-words text-fg-muted text-sm">
                        {webhook.method} · {webhook.host}
                      </p>
                      {webhook.available ? null : (
                        <p className="text-sm text-warning">
                          {t('web.projectWebhooks.unavailable')}
                        </p>
                      )}
                    </div>
                    <IconButton
                      label={t('web.projectWebhooks.edit', { title: webhook.title })}
                      icon={<Pencil />}
                      onClick={() => setEditing(webhook)}
                    />
                    <IconButton
                      label={t('web.projectWebhooks.remove', { title: webhook.title })}
                      icon={<Trash2 />}
                      onClick={() => removing.show(webhook)}
                    />
                  </li>
                ))}
              </ul>
            )}
            <Button
              ref={addButton}
              variant="secondary"
              leadingIcon={<Plus />}
              disabled={items.length >= PROJECT_WEBHOOKS_MAX}
              onClick={() => setEditing('new')}
            >
              {t('web.projectWebhooks.add')}
            </Button>
            {items.length >= PROJECT_WEBHOOKS_MAX ? (
              <p className="text-fg-muted text-sm">
                {t('web.projectWebhooks.full', { max: PROJECT_WEBHOOKS_MAX })}
              </p>
            ) : null}
          </div>
        ) : webhooks.isError ? (
          <ErrorState
            compact
            message={errorMessage(webhooks.error, t)}
            onRetry={() => void webhooks.refetch()}
          />
        ) : (
          <LoadingRegion label={t('web.projectWebhooks.loading')}>
            <Skeleton className="h-10 w-full" />
          </LoadingRegion>
        )}
      </Dialog>
      <ConfirmDialog
        open={removing.open}
        onOpenChange={removing.onOpenChange}
        tone="danger"
        title={t('web.projectWebhooks.removeTitle', { title: removing.item?.title ?? '' })}
        body={t('web.projectWebhooks.removeBody')}
        confirmLabel={t('web.projectWebhooks.removeConfirm')}
        errorMessage={(error) => errorMessage(error, t)}
        onConfirm={async () => {
          if (removing.item) await remove.mutateAsync(removing.item.name);
          addButton.current?.focus();
        }}
      />
    </>
  );
}
