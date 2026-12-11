import {
  EXTERNAL_ACTION_LABEL_MAX,
  EXTERNAL_ACTION_URL_MAX,
  ExternalActionUrl,
  ExternalLinkAction,
  isWebhookAction,
} from '@pinwall/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import type { ArtifactSummary } from '../../api/dto.ts';
import { qk } from '../../api/keys.ts';
import { updateArtifact } from '../../api/library.ts';
import { Button, Dialog, Field, Input } from '../../ui/index.ts';

export function ExternalActionDialog({
  artifact,
  onClose,
}: {
  artifact: ArtifactSummary;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [label, setLabel] = useState(artifact.external_action?.label ?? '');
  const existing = artifact.external_action;
  const [url, setUrl] = useState(
    existing === undefined || isWebhookAction(existing) ? '' : existing.url,
  );
  const [attempted, setAttempted] = useState(false);
  const save = useMutation({
    mutationFn: (action: ExternalLinkAction | null) =>
      updateArtifact(artifact.id, { external_action: action }),
    onSuccess: (updated) => {
      client.setQueryData(qk.artifact(updated.id), updated);
      void client.invalidateQueries({ queryKey: qk.artifactLists });
      onClose();
    },
  });
  const labelError = attempted && !ExternalLinkAction.shape.label.safeParse(label).success;
  const urlError = attempted && !ExternalActionUrl.safeParse(url).success;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setAttempted(true);
    const parsed = ExternalLinkAction.safeParse({ label, url });
    if (parsed.success && !save.isPending) save.mutate(parsed.data);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose();
      }}
      title={t('web.externalAction.title')}
      description={t('web.externalAction.description')}
      size="sm"
    >
      <form className="flex flex-col gap-4" noValidate onSubmit={submit}>
        <Field
          label={t('web.externalAction.label')}
          error={labelError ? t('web.externalAction.labelRequired') : null}
        >
          {(control) => (
            <Input
              {...control}
              autoFocus
              value={label}
              maxLength={EXTERNAL_ACTION_LABEL_MAX}
              onChange={(event) => setLabel(event.target.value)}
            />
          )}
        </Field>
        <Field
          label={t('web.externalAction.url')}
          error={urlError ? t('web.externalAction.urlInvalid') : null}
        >
          {(control) => (
            <Input
              {...control}
              type="url"
              value={url}
              maxLength={EXTERNAL_ACTION_URL_MAX}
              onChange={(event) => setUrl(event.target.value)}
            />
          )}
        </Field>
        {save.error === null ? null : (
          <p role="alert" className="text-danger">
            {errorMessage(save.error, t)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          {artifact.external_action === undefined ? null : (
            <Button
              variant="ghost"
              className="mr-auto"
              disabled={save.isPending}
              onClick={() => save.mutate(null)}
            >
              {t('web.externalAction.remove')}
            </Button>
          )}
          <Button variant="secondary" disabled={save.isPending} onClick={onClose}>
            {t('web.common.cancel')}
          </Button>
          <Button type="submit" loading={save.isPending}>
            {t('web.externalAction.save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
