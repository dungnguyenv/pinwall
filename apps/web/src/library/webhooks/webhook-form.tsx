import { type FormEvent, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import {
  type ProjectWebhook,
  ProjectWebhookTitle,
  type UpdateProjectWebhookRequest,
} from '../../api/dto.ts';
import {
  type useSaveProjectWebhook,
  type WebhookField,
  webhookErrorField,
} from '../../api/project-webhooks.ts';
import { FormAlert } from '../../pages/auth/auth-layout.tsx';
import { Button, Field, Input, Switch } from '../../ui/index.ts';
import { newDraft, type RequestDraft, readDraft } from './request-draft.ts';
import { RequestFields } from './request-fields.tsx';

const TITLE_MAX = 64;

type Errors = Partial<Record<WebhookField | 'title' | 'form', string>>;

/**
 * Adds a webhook, or changes `webhook`. The saved request cannot be read back, so changing any
 * part of it means filling in all of it: that is behind a switch, and off to begin with.
 */
export function WebhookForm({
  webhook,
  save,
  onDone,
}: {
  webhook: ProjectWebhook | null;
  /** Belongs to the dialog, which stays open while it runs. */
  save: ReturnType<typeof useSaveProjectWebhook>;
  onDone(): void;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState(webhook?.title ?? '');
  const [replacing, setReplacing] = useState(webhook === null);
  const [draft, setDraft] = useState(newDraft);
  const [errors, setErrors] = useState<Errors>({});
  const form = useRef<HTMLFormElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);

  // The form takes the place of the list inside an open dialog, so nothing else moves the focus.
  useEffect(() => titleInput.current?.focus(), []);
  // Save may be far below the field that stops it, out of sight on a phone.
  useEffect(() => {
    if (Object.keys(errors).length === 0) return;
    form.current?.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
  }, [errors]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    const found: Errors = {};
    const name = ProjectWebhookTitle.safeParse(title);
    if (!name.success) found.title = t('web.projectWebhooks.titleRequired');
    const read = replacing ? readDraft(draft) : null;
    if (read !== null && 'problems' in read) {
      for (const [field, key] of Object.entries(read.problems)) {
        found[field as WebhookField] = t(key);
      }
    }
    setErrors(found);
    if (!name.success || (read !== null && 'problems' in read)) return;

    const options = {
      onSuccess: onDone,
      onError: (error: unknown) =>
        setErrors({ [webhookErrorField(error) ?? 'form']: errorMessage(error, t) }),
    };
    if (webhook === null) {
      if (read === null) return;
      save.mutate({ name: null, body: { title: name.data, request: read.request } }, options);
      return;
    }
    const body: UpdateProjectWebhookRequest = {
      ...(name.data === webhook.title ? {} : { title: name.data }),
      ...(read === null ? {} : { request: read.request }),
    };
    if (Object.keys(body).length === 0) onDone();
    else save.mutate({ name: webhook.name, body }, options);
  };

  const change = (next: Partial<RequestDraft>) => setDraft((now) => ({ ...now, ...next }));

  return (
    <form ref={form} noValidate onSubmit={submit} className="flex flex-col gap-5">
      <Field label={t('web.projectWebhooks.name')} error={errors.title}>
        {(control) => (
          <Input
            {...control}
            ref={titleInput}
            autoComplete="off"
            maxLength={TITLE_MAX}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
        )}
      </Field>
      {webhook === null ? null : (
        <Switch
          label={t('web.projectWebhooks.replace')}
          description={t('web.projectWebhooks.replaceHint', {
            method: webhook.method,
            host: webhook.host,
          })}
          checked={replacing}
          onCheckedChange={setReplacing}
        />
      )}
      {replacing ? <RequestFields draft={draft} errors={errors} onChange={change} /> : null}
      {errors.form ? <FormAlert>{errors.form}</FormAlert> : null}
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="secondary" disabled={save.isPending} onClick={onDone}>
          {t('web.common.cancel')}
        </Button>
        <Button type="submit" loading={save.isPending}>
          {t('web.common.save')}
        </Button>
      </div>
    </form>
  );
}
