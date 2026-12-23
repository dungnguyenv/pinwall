import {
  EXTERNAL_ACTION_LABEL_MAX,
  EXTERNAL_ACTION_URL_MAX,
  EXTERNAL_LINKS_MAX,
  ExternalActionUrl,
  ExternalLinkAction,
  ExternalWebhookAction,
} from '@pinwall/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { CircleAlert, Plus, X } from 'lucide-react';
import { type FormEvent, type Ref, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import type { ArtifactSummary } from '../../api/dto.ts';
import { qk } from '../../api/keys.ts';
import { listWebhooks, updateArtifact } from '../../api/library.ts';
import { Button, Dialog, Field, IconButton, Input, Select } from '../../ui/index.ts';
import { actionWebhook, type LinkEdit, linkChanges, linkEdits } from './artifact-links.ts';

/** The select's value for no webhook; a webhook's name never starts with a hyphen. */
const NO_WEBHOOK = '-';

/** A link being edited. `key` stays with it, so removing another row moves no input or focus. */
interface Row extends LinkEdit {
  key: number;
}

const isEmpty = (row: Row) => row.label.trim() === '' && row.url.trim() === '';

/**
 * Edits an artifact's links and its webhook button in one place. The links show as one list,
 * though the first may be stored as the external action (see `linkChanges`).
 */
export function LinksDialog({
  artifact: live,
  onClose,
}: {
  artifact: ArtifactSummary;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  // As it was when the dialog opened: what changes is what the person changed since then.
  const [artifact] = useState(live);
  const stored = actionWebhook(artifact);
  const [rows, setRows] = useState<Row[]>(() => {
    const links = linkEdits(artifact);
    const shown = links.length === 0 ? [{ label: '', url: '', inAction: false }] : links;
    return shown.map((link, key) => ({ ...link, key }));
  });
  const nextKey = useRef(rows.length);
  const [webhook, setWebhook] = useState(stored?.webhook ?? NO_WEBHOOK);
  const [webhookLabel, setWebhookLabel] = useState(stored?.label ?? '');
  const [attempts, setAttempts] = useState(0);
  const attempted = attempts > 0;
  const form = useRef<HTMLFormElement>(null);
  // Save may be far below the field that stops it, out of sight on a phone.
  useEffect(() => {
    if (attempts === 0) return;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [attempts]);

  // Where the focus goes once the rows have changed: a row's label, or the Add link button.
  const focusNext = useRef<number | 'add' | null>(null);
  const labelInputs = useRef(new Map<number, HTMLInputElement>());
  const addButton = useRef<HTMLButtonElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when a row was added or removed.
  useEffect(() => {
    const target = focusNext.current;
    focusNext.current = null;
    if (target === 'add') addButton.current?.focus();
    else if (target !== null) labelInputs.current.get(target)?.focus();
  }, [rows.length]);

  // The dialog is mounted only while it is open, so this reads the list only then.
  const webhooks = useQuery({
    queryKey: qk.webhooks(artifact.project_id),
    queryFn: () => listWebhooks(artifact.project_id),
  });
  const choices = webhooks.data?.items ?? [];
  const withWebhook = choices.length > 0 || stored !== null;
  const options = [
    { value: NO_WEBHOOK, label: t('web.links.noWebhook') },
    ...choices.map((choice) => ({ value: choice.name, label: choice.title })),
    // A stored webhook missing from the list stays in it. Only a list that was read can call it
    // unavailable; while loading, or if reading failed, it shows by name.
    ...(stored === null || choices.some((choice) => choice.name === stored.webhook)
      ? []
      : [
          {
            value: stored.webhook,
            label: webhooks.isSuccess
              ? t('web.externalAction.webhookUnavailable', { name: stored.webhook })
              : stored.webhook,
          },
        ]),
  ];

  const save = useMutation({
    mutationFn: (changes: ReturnType<typeof linkChanges>) => updateArtifact(artifact.id, changes),
    onSuccess: (updated) => {
      client.setQueryData(qk.artifact(updated.id), updated);
      void client.invalidateQueries({ queryKey: qk.artifactLists });
      onClose();
    },
  });

  const edit = (key: number, change: Partial<ExternalLinkAction>) =>
    setRows((now) => now.map((row) => (row.key === key ? { ...row, ...change } : row)));
  const addRow = () => {
    const key = nextKey.current++;
    focusNext.current = key;
    setRows([...rows, { key, label: '', url: '', inAction: false }]);
  };
  const removeRow = (index: number) => {
    focusNext.current = rows[index + 1]?.key ?? 'add';
    setRows(rows.filter((_, i) => i !== index));
  };

  const filled = rows.filter((row) => !isEmpty(row));
  const tooMany = filled.length > EXTERNAL_LINKS_MAX;
  const chosen = ExternalWebhookAction.safeParse({ label: webhookLabel, webhook });
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setAttempts((n) => n + 1);
    if (save.isPending || tooMany) return;
    if (webhook !== NO_WEBHOOK && !chosen.success) return;
    const links: LinkEdit[] = [];
    for (const { label, url, inAction } of filled) {
      const link = ExternalLinkAction.safeParse({ label, url });
      if (!link.success) return;
      links.push({ ...link.data, inAction });
    }
    const changes = linkChanges(artifact, {
      links,
      webhook: webhook !== NO_WEBHOOK && chosen.success ? chosen.data : null,
    });
    if (Object.keys(changes).length === 0) onClose();
    else save.mutate(changes);
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !save.isPending) onClose();
      }}
      title={t(withWebhook ? 'web.links.titleWithWebhook' : 'web.links.title')}
      description={t('web.links.description')}
    >
      <form ref={form} className="flex flex-col gap-5" noValidate onSubmit={submit}>
        <div className="flex flex-col items-start gap-3">
          {rows.length === 0 ? null : (
            <ul className="flex w-full flex-col gap-3 sm:gap-2">
              {rows.map((row, index) => (
                <LinkRow
                  key={row.key}
                  row={row}
                  number={index + 1}
                  attempted={attempted && !isEmpty(row)}
                  labelRef={(input) => {
                    if (input === null) labelInputs.current.delete(row.key);
                    else labelInputs.current.set(row.key, input);
                  }}
                  onChange={(change) => edit(row.key, change)}
                  onRemove={() => removeRow(index)}
                />
              ))}
            </ul>
          )}
          <Button
            ref={addButton}
            variant="secondary"
            size="sm"
            leadingIcon={<Plus />}
            disabled={rows.length >= EXTERNAL_LINKS_MAX}
            onClick={addRow}
          >
            {t('web.links.add')}
          </Button>
        </div>
        {withWebhook ? (
          <div className="flex flex-col gap-3">
            <Select
              label={t('web.links.webhook')}
              value={webhook}
              onValueChange={setWebhook}
              options={options}
            />
            {webhook === NO_WEBHOOK ? null : (
              <Field
                label={t('web.externalAction.label')}
                error={attempted && !chosen.success ? t('web.externalAction.labelRequired') : null}
              >
                {(control) => (
                  <Input
                    {...control}
                    value={webhookLabel}
                    maxLength={EXTERNAL_ACTION_LABEL_MAX}
                    onChange={(event) => setWebhookLabel(event.target.value)}
                  />
                )}
              </Field>
            )}
          </div>
        ) : null}
        {attempted && tooMany ? (
          <p role="alert" className="text-danger">
            {t('web.links.tooMany', { max: EXTERNAL_LINKS_MAX })}
          </p>
        ) : null}
        {save.error === null ? null : (
          <p role="alert" className="text-danger">
            {errorMessage(save.error, t)}
          </p>
        )}
        <div className="flex flex-wrap justify-end gap-2">
          <Button variant="secondary" disabled={save.isPending} onClick={onClose}>
            {t('web.common.cancel')}
          </Button>
          <Button type="submit" loading={save.isPending}>
            {t('web.common.save')}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** One link: its label and URL side by side, stacked on a phone, and what is wrong with them. */
function LinkRow({
  row,
  number,
  attempted,
  labelRef,
  onChange,
  onRemove,
}: {
  row: Row;
  number: number;
  /** Whether to say what is wrong: after a try to save, and not for an empty row. */
  attempted: boolean;
  labelRef: Ref<HTMLInputElement>;
  onChange(change: Partial<ExternalLinkAction>): void;
  onRemove(): void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const labelBad = attempted && !ExternalLinkAction.shape.label.safeParse(row.label).success;
  const urlBad = attempted && !ExternalActionUrl.safeParse(row.url).success;
  const invalid = (bad: boolean, errorId: string) =>
    bad ? { 'aria-invalid': true as const, 'aria-describedby': errorId } : {};
  return (
    <li className="flex items-start gap-2">
      <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-[2fr_3fr]">
        <div className="flex min-w-0 flex-col gap-1.5">
          <Input
            ref={labelRef}
            aria-label={t('web.links.labelOf', { number })}
            placeholder={t('web.links.label')}
            value={row.label}
            maxLength={EXTERNAL_ACTION_LABEL_MAX}
            onChange={(event) => onChange({ label: event.target.value })}
            {...invalid(labelBad, `${id}-label`)}
          />
          {labelBad ? <RowError id={`${id}-label`}>{t('web.links.labelRequired')}</RowError> : null}
        </div>
        <div className="flex min-w-0 flex-col gap-1.5">
          <Input
            type="url"
            aria-label={t('web.links.urlOf', { number })}
            placeholder="https://"
            value={row.url}
            maxLength={EXTERNAL_ACTION_URL_MAX}
            onChange={(event) => onChange({ url: event.target.value })}
            {...invalid(urlBad, `${id}-url`)}
          />
          {urlBad ? (
            <RowError id={`${id}-url`}>{t('web.externalAction.urlInvalid')}</RowError>
          ) : null}
        </div>
      </div>
      <IconButton label={t('web.links.remove', { number })} icon={<X />} onClick={onRemove} />
    </li>
  );
}

function RowError({ id, children }: { id: string; children: string }) {
  return (
    <p id={id} role="alert" className="flex items-start gap-1.5 text-danger text-sm">
      <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
      <span>{children}</span>
    </p>
  );
}
