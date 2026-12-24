import { PROJECT_WEBHOOK_URL_MAX } from '@pinwall/shared';
import { CircleAlert, Plus, X } from 'lucide-react';
import { useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { WEBHOOK_METHODS, WebhookMethod } from '../../api/dto.ts';
import type { WebhookField } from '../../api/project-webhooks.ts';
import { Button, Field, IconButton, Input, Select, Textarea } from '../../ui/index.ts';
import type { HeaderDraft, RequestDraft } from './request-draft.ts';

const MAX_HEADERS = 20;
/** Not translated: what a person types as it is. */
const PLACEHOLDER_EXAMPLE = '{{artifact.name}}';

/** The method, URL, headers and body of a webhook, with what is wrong under each. */
export function RequestFields({
  draft,
  errors,
  onChange,
}: {
  draft: RequestDraft;
  errors: Partial<Record<WebhookField, string>>;
  onChange(change: Partial<RequestDraft>): void;
}) {
  const { t } = useTranslation();
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-[7rem_1fr]">
        <Select
          label={t('web.projectWebhooks.method')}
          value={draft.method}
          onValueChange={(next) => {
            const method = WebhookMethod.safeParse(next);
            if (method.success) onChange({ method: method.data });
          }}
          options={WEBHOOK_METHODS.map((method) => ({ value: method, label: method }))}
        />
        <Field label={t('web.projectWebhooks.url')} error={errors.url}>
          {(control) => (
            <Input
              {...control}
              type="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://"
              maxLength={PROJECT_WEBHOOK_URL_MAX}
              value={draft.url}
              onChange={(event) => onChange({ url: event.target.value })}
            />
          )}
        </Field>
      </div>
      <HeaderRows
        headers={draft.headers}
        error={errors.headers}
        onChange={(headers) => onChange({ headers })}
      />
      {draft.method === 'GET' ? null : (
        <Field
          label={t('web.projectWebhooks.body')}
          optional
          description={t('web.projectWebhooks.bodyHint', { example: PLACEHOLDER_EXAMPLE })}
          error={errors.body}
        >
          {(control) => (
            <Textarea
              {...control}
              autosize
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              className="font-mono text-sm"
              value={draft.body}
              onChange={(event) => onChange({ body: event.target.value })}
            />
          )}
        </Field>
      )}
    </>
  );
}

function HeaderRows({
  headers,
  error,
  onChange,
}: {
  headers: HeaderDraft[];
  error: string | undefined;
  onChange(headers: HeaderDraft[]): void;
}) {
  const { t } = useTranslation();
  const id = useId();
  const addButton = useRef<HTMLButtonElement>(null);
  const edit = (key: number, change: Partial<HeaderDraft>) =>
    onChange(headers.map((row) => (row.key === key ? { ...row, ...change } : row)));
  const invalid =
    error === undefined ? {} : { 'aria-invalid': true as const, 'aria-describedby': `${id}-error` };
  return (
    <fieldset className="flex min-w-0 flex-col items-start gap-2">
      <legend className="mb-1.5 font-medium text-fg text-sm">
        {t('web.projectWebhooks.headers')}
      </legend>
      {headers.map((row, index) => (
        <div key={row.key} className="flex w-full items-start gap-2">
          <div className="grid min-w-0 flex-1 gap-2 sm:grid-cols-[2fr_3fr]">
            <Input
              aria-label={t('web.projectWebhooks.headerName', { number: index + 1 })}
              placeholder="Authorization"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              autoFocus={row.name === '' && row.value === ''}
              value={row.name}
              onChange={(event) => edit(row.key, { name: event.target.value })}
              {...invalid}
            />
            <Input
              aria-label={t('web.projectWebhooks.headerValue', { number: index + 1 })}
              placeholder="Bearer …"
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
              value={row.value}
              onChange={(event) => edit(row.key, { value: event.target.value })}
              {...invalid}
            />
          </div>
          <IconButton
            label={t('web.projectWebhooks.headerRemove', { number: index + 1 })}
            icon={<X />}
            onClick={() => {
              onChange(headers.filter((other) => other.key !== row.key));
              addButton.current?.focus();
            }}
          />
        </div>
      ))}
      <Button
        ref={addButton}
        variant="secondary"
        size="sm"
        leadingIcon={<Plus />}
        disabled={headers.length >= MAX_HEADERS}
        onClick={() => {
          // From the rows, not counted here: they outlive this component.
          const key = Math.max(-1, ...headers.map((row) => row.key)) + 1;
          onChange([...headers, { key, name: '', value: '' }]);
        }}
      >
        {t('web.projectWebhooks.headerAdd')}
      </Button>
      {error === undefined ? null : (
        <p id={`${id}-error`} role="alert" className="flex items-start gap-1.5 text-danger text-sm">
          <CircleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <span>{error}</span>
        </p>
      )}
    </fieldset>
  );
}
