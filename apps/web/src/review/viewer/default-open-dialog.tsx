import { AppWindow, Eye } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ArtifactSummary } from '../../api/dto.ts';
import { type ArtifactOpenMode, useArtifactOpenMode } from '../../library/open-mode.ts';
import { Button, cn, Dialog, toast } from '../../ui/index.ts';

function ModeChoice({
  name,
  value,
  checked,
  onChange,
  icon,
  title,
  hint,
}: {
  name: string;
  value: ArtifactOpenMode;
  checked: boolean;
  onChange(value: ArtifactOpenMode): void;
  icon: ReactNode;
  title: string;
  hint: string;
}) {
  return (
    <label
      className={cn(
        'flex min-w-0 cursor-pointer items-start gap-3 rounded-lg border border-border px-3.5 py-3 transition-colors hover:bg-surface-muted',
        checked && 'border-accent/50 bg-selected hover:bg-selected',
      )}
    >
      <input
        type="radio"
        name={name}
        value={value}
        checked={checked}
        onChange={() => onChange(value)}
        className="mt-0.5 size-4 shrink-0 accent-accent"
      />
      <span aria-hidden="true" className="mt-0.5 shrink-0 text-fg-muted [&>svg]:size-4">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="font-medium text-base text-fg">{title}</span>
        <span className="text-fg-muted text-sm">{hint}</span>
      </span>
    </label>
  );
}

/**
 * Lets the signed-in user choose whether clicking this HTML artifact in the library
 * opens the review page or standalone view in this browser.
 */
export function DefaultOpenDialog({
  artifact,
  userId,
  open,
  onOpenChange,
}: {
  artifact: ArtifactSummary;
  userId: string;
  open: boolean;
  onOpenChange(open: boolean): void;
}) {
  const { t } = useTranslation();
  const formId = useId();
  const groupName = useId();
  const [mode, setMode] = useArtifactOpenMode(userId, artifact);
  const [choice, setChoice] = useState<ArtifactOpenMode>(mode);

  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setChoice(mode);
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (choice !== mode) {
      const { persisted } = setMode(choice);
      if (persisted) {
        toast.success(
          t(
            choice === 'standalone'
              ? 'web.review.defaultOpen.savedStandalone'
              : 'web.review.defaultOpen.savedReview',
            { name: artifact.name },
          ),
        );
      } else {
        toast.warning(
          t(
            choice === 'standalone'
              ? 'web.review.defaultOpen.savedSessionOnlyStandalone'
              : 'web.review.defaultOpen.savedSessionOnlyReview',
            { name: artifact.name },
          ),
        );
      }
    }
    onOpenChange(false);
  }

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      title={t('web.review.defaultOpen.title')}
      description={t('web.review.defaultOpen.description', { name: artifact.name })}
      size="sm"
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {t('web.common.cancel')}
          </Button>
          <Button type="submit" form={formId}>
            {t('web.common.save')}
          </Button>
        </>
      }
    >
      <form id={formId} onSubmit={submit}>
        <fieldset className="flex min-w-0 flex-col gap-2">
          <legend className="sr-only">{t('web.review.defaultOpen.choices')}</legend>
          <ModeChoice
            name={groupName}
            value="review"
            checked={choice === 'review'}
            onChange={setChoice}
            icon={<Eye />}
            title={t('web.review.defaultOpen.review')}
            hint={t('web.review.defaultOpen.reviewHint')}
          />
          <ModeChoice
            name={groupName}
            value="standalone"
            checked={choice === 'standalone'}
            onChange={setChoice}
            icon={<AppWindow />}
            title={t('web.review.defaultOpen.standalone')}
            hint={t('web.review.defaultOpen.standaloneHint')}
          />
        </fieldset>
      </form>
    </Dialog>
  );
}
