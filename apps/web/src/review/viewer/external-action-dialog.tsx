import {
  EXTERNAL_ACTION_LABEL_MAX,
  EXTERNAL_ACTION_URL_MAX,
  type ExternalAction,
  ExternalActionUrl,
  ExternalLinkAction,
  ExternalWebhookAction,
  isWebhookAction,
} from '@pinwall/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import type { ArtifactSummary } from '../../api/dto.ts';
import { qk } from '../../api/keys.ts';
import { listWebhooks, updateArtifact } from '../../api/library.ts';
import { Button, Dialog, Field, Input, Segmented, Select } from '../../ui/index.ts';

type Kind = 'link' | 'webhook';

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
  const [kind, setKind] = useState<Kind>(
    existing !== undefined && isWebhookAction(existing) ? 'webhook' : 'link',
  );
  const [webhook, setWebhook] = useState(
    existing !== undefined && isWebhookAction(existing) ? existing.webhook : '',
  );
  const [attempted, setAttempted] = useState(false);
  // The dialog is mounted only while it is open, so this reads the list only then.
  const webhooks = useQuery({
    queryKey: qk.webhooks(artifact.project_id),
    queryFn: () => listWebhooks(artifact.project_id),
  });
  const choices = webhooks.data?.items ?? [];
  // With none in scope the dialog is as it was before webhooks, unless the stored action is one.
  const canChoose = choices.length > 0 || webhook !== '';
  const options = [
    ...choices.map((choice) => ({ value: choice.name, label: choice.title })),
    // A stored webhook missing from the list stays selected. Only a list that was read can
    // call it unavailable; while loading, or if reading failed, it shows by name.
    ...(webhook === '' || choices.some((choice) => choice.name === webhook)
      ? []
      : [
          {
            value: webhook,
            label: webhooks.isSuccess
              ? t('web.externalAction.webhookUnavailable', { name: webhook })
              : webhook,
          },
        ]),
  ];
  const save = useMutation({
    mutationFn: (action: ExternalAction | null) =>
      updateArtifact(artifact.id, { external_action: action }),
    onSuccess: (updated) => {
      client.setQueryData(qk.artifact(updated.id), updated);
      void client.invalidateQueries({ queryKey: qk.artifactLists });
      onClose();
    },
  });
  const labelError = attempted && !ExternalLinkAction.shape.label.safeParse(label).success;
  const urlError = kind === 'link' && attempted && !ExternalActionUrl.safeParse(url).success;
  const chooseKind = (next: Kind) => {
    setKind(next);
    // Never leave the list with nothing picked: the first webhook is the default.
    if (next === 'webhook' && webhook === '' && choices[0] !== undefined) {
      setWebhook(choices[0].name);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setAttempted(true);
    const parsed =
      kind === 'webhook'
        ? ExternalWebhookAction.safeParse({ label, webhook })
        : ExternalLinkAction.safeParse({ label, url });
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
        {canChoose ? (
          <Segmented
            label={t('web.externalAction.title')}
            value={kind}
            onValueChange={chooseKind}
            items={[
              { value: 'link', label: t('web.externalAction.kindLink') },
              { value: 'webhook', label: t('web.externalAction.kindWebhook') },
            ]}
          />
        ) : null}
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
        {kind === 'webhook' ? (
          <Select
            label={t('web.externalAction.webhook')}
            value={webhook}
            onValueChange={setWebhook}
            options={options}
          />
        ) : (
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
        )}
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
