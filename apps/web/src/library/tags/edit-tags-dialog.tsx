import type { TFunction } from 'i18next';
import { CircleAlert, X } from 'lucide-react';
import { type FormEvent, type KeyboardEvent, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import {
  type ArtifactSummary,
  normalizeTag,
  TAG_MAX_CHARS,
  TAGS_MAX,
  tagLength,
} from '../../api/dto.ts';
import { useEditTags, useTags } from '../../api/library.ts';
import { formatList } from '../../lib/format.ts';
import { Button, cn, Dialog, Field, Input, toast } from '../../ui/index.ts';

/** At most this many of the project's tags are suggested at once. */
const SUGGESTED = 8;

/** `tags` with `raw` added as it will be stored, or why it cannot be added. */
function withTag(
  tags: readonly string[],
  raw: string,
  t: TFunction,
): { tags: string[]; added: string | null } | { error: string } {
  const tag = normalizeTag(raw);
  if (tag === '') return { error: t('web.tags.errorEmpty') };
  if (tagLength(tag) > TAG_MAX_CHARS)
    return { error: t('web.tags.errorLong', { max: TAG_MAX_CHARS }) };
  // Already there: nothing to add, and nothing wrong.
  if (tags.includes(tag)) return { tags: [...tags], added: null };
  if (tags.length >= TAGS_MAX) return { error: t('web.tags.errorMany', { max: TAGS_MAX }) };
  return { tags: [...tags, tag], added: tag };
}

/** Whether `a` and `b` hold the same tags, in any order. */
function sameTags(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((tag) => b.includes(tag));
}

/**
 * The project's tags that start with what is typed, then those that only
 * contain it, the most used first, leaving out those the artifact has.
 */
function suggestionsFor(
  typed: string,
  projectTags: readonly { tag: string }[],
  taken: readonly string[],
): string[] {
  if (typed === '') return [];
  const open = projectTags.map((item) => item.tag).filter((tag) => !taken.includes(tag));
  const starting = open.filter((tag) => tag.startsWith(typed));
  const containing = open.filter((tag) => !tag.startsWith(typed) && tag.includes(typed));
  return [...starting, ...containing].slice(0, SUGGESTED);
}

/**
 * The tags in what was typed: a comma ends one, as when typing. Text of blanks alone stays one
 * part, so adding it says why it is no tag.
 */
function typedTags(text: string): string[] {
  const parts = text.split(',').filter((part) => part.trim() !== '');
  return parts.length > 0 ? parts : [text];
}

/**
 * Changes an artifact's tags: the current ones as chips that can be removed,
 * and a field where Enter or a comma adds what was typed, as it will be
 * stored (trimmed, blanks collapsed, lower case, once). An empty tag, one over
 * 40 characters and a 21st are refused before anything is sent. As the person
 * types, the project's tags are suggested in a list the arrow keys move
 * through and Enter takes; Escape closes the list first, then the dialog.
 * Save sends the whole set; Cancel or Escape change nothing. Each opening
 * starts from the artifact's tags.
 */
export function EditTagsDialog({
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
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const save = useEditTags(artifact);
  const projectTags = useTags({ projectId: artifact.project_id }, { enabled: open });
  const [tags, setTags] = useState<string[]>(artifact.tags);
  const [text, setText] = useState('');
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState('');
  // The suggestion list: shown while the field has focus and something matches, until Escape.
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(-1);

  const [wasOpen, setWasOpen] = useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) {
      setTags(artifact.tags);
      setText('');
      setFieldError(null);
      setFormError(null);
      setAnnouncement('');
      setDismissed(false);
      setActive(-1);
    }
  }

  const suggestions = suggestionsFor(normalizeTag(text), projectTags.data?.items ?? [], tags);
  const listOpen = focused && !dismissed && suggestions.length > 0;
  const optionId = (i: number) => `${listId}-${i}`;

  /**
   * Adds each of `parts` in turn, up to the first that cannot go in, which then says why.
   * Returns the parts left out, that one first; none when all went in.
   */
  const add = (parts: readonly string[]): string[] => {
    let next = tags;
    const added: string[] = [];
    let left: string[] = [];
    for (const [i, part] of parts.entries()) {
      const result = withTag(next, part, t);
      if ('error' in result) {
        setFieldError(result.error);
        left = parts.slice(i).map((rest) => rest.trim());
        break;
      }
      next = result.tags;
      if (result.added !== null) added.push(result.added);
    }
    setTags(next);
    if (left.length === 0) setFieldError(null);
    if (added.length > 0) setAnnouncement(t('web.tags.added', { tags: formatList(added) }));
    return left;
  };

  const remove = (tag: string) => {
    setTags((now) => now.filter((other) => other !== tag));
    setFieldError(null);
    setAnnouncement(t('web.tags.removed', { tag }));
    input.current?.focus();
  };

  const type = (value: string) => {
    setFormError(null);
    setDismissed(false);
    setActive(-1);
    // A comma ends a tag, typed or pasted: what comes before each goes in. What cannot stays
    // in the field, with the reason under it.
    const parts = value.split(',');
    const rest = parts.pop() ?? '';
    const typed = parts.filter((part) => part.trim() !== '');
    if (typed.length === 0) {
      setFieldError(null);
      setText(parts.length === 0 ? value : rest.trimStart());
      return;
    }
    const left = add(typed);
    setText(
      left.length === 0
        ? rest.trimStart()
        : [...left, rest.trim()].filter((part) => part !== '').join(', '),
    );
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Enter and the arrows belong to an input method while it composes (Korean, Japanese, …).
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (suggestions.length === 0) return;
      event.preventDefault();
      setDismissed(false);
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((now) => {
        const next = now + step;
        if (next < -1) return suggestions.length - 1;
        return next >= suggestions.length ? -1 : next;
      });
      return;
    }
    if (event.key !== 'Enter') return;
    // Enter adds; only Save sends.
    event.preventDefault();
    const chosen = listOpen && active >= 0 ? suggestions[active] : undefined;
    // Nothing typed, nothing to add; blanks alone say why they are not a tag.
    if (chosen === undefined && text === '') return;
    const left = add(chosen === undefined ? typedTags(text) : [chosen]);
    setText(left.join(', '));
    if (left.length === 0) setActive(-1);
  };

  const pick = (tag: string) => {
    if (add([tag]).length === 0) {
      setText('');
      setActive(-1);
    }
    input.current?.focus();
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    let next = tags;
    // What is still in the field counts, as if Enter had been pressed: each tag in it.
    if (text.trim() !== '') {
      const parts = typedTags(text);
      for (const [i, part] of parts.entries()) {
        const result = withTag(next, part, t);
        if ('error' in result) {
          setTags(next);
          setText(
            parts
              .slice(i)
              .map((rest) => rest.trim())
              .join(', '),
          );
          setFieldError(result.error);
          input.current?.focus();
          return;
        }
        next = result.tags;
      }
      setTags(next);
      setText('');
    }
    if (sameTags(next, artifact.tags)) {
      onOpenChange(false);
      return;
    }
    setFormError(null);
    save.mutate(next, {
      onSuccess: () => {
        onOpenChange(false);
        toast.success(t('web.tags.saved'));
      },
      onError: (caught) => setFormError(errorMessage(caught, t)),
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      title={t('web.tags.editTitle')}
      description={t('web.tags.editDescription', { name: artifact.name })}
      size="sm"
      initialFocus={input}
      onEscapeKeyDown={(event) => {
        // The first Escape closes the suggestions, not the dialog.
        if (!listOpen) return;
        event.preventDefault();
        setDismissed(true);
        setActive(-1);
      }}
      footer={
        <>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {t('web.common.cancel')}
          </Button>
          <Button type="submit" form={formId} loading={save.isPending}>
            {t('web.common.save')}
          </Button>
        </>
      }
    >
      <form id={formId} noValidate onSubmit={submit} className="flex flex-col gap-4">
        {tags.length === 0 ? (
          <p className="text-fg-muted text-sm">{t('web.tags.none')}</p>
        ) : (
          <ul aria-label={t('web.tags.current')} className="flex flex-wrap gap-1.5">
            {tags.map((tag) => (
              <li key={tag} className="flex min-w-0 max-w-full">
                <span className="inline-flex h-7 min-w-0 max-w-full items-center gap-0.5 rounded-md bg-surface-muted pr-0.5 pl-2 font-medium text-fg-muted text-sm">
                  <span className="min-w-0 truncate" title={tag}>
                    {tag}
                  </span>
                  <button
                    type="button"
                    aria-label={t('web.tags.remove', { tag })}
                    onClick={() => remove(tag)}
                    className="grid size-6 shrink-0 cursor-pointer place-items-center rounded-sm text-fg-muted hover:bg-selected hover:text-fg"
                  >
                    <X aria-hidden="true" className="size-3.5" />
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
        <Field
          label={t('web.tags.field')}
          description={t('web.tags.fieldHint', { max: TAGS_MAX, chars: TAG_MAX_CHARS })}
          error={fieldError}
        >
          {(control) => (
            <>
              <Input
                {...control}
                ref={input}
                value={text}
                role="combobox"
                aria-autocomplete="list"
                aria-expanded={listOpen}
                aria-controls={listOpen ? listId : undefined}
                aria-activedescendant={listOpen && active >= 0 ? optionId(active) : undefined}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="enter"
                onChange={(event) => type(event.target.value)}
                onKeyDown={onKeyDown}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
              />
              {listOpen ? (
                <div
                  id={listId}
                  role="listbox"
                  aria-label={t('web.tags.suggestions')}
                  className="flex max-h-56 flex-col overflow-y-auto rounded-md border border-border bg-surface p-1 shadow-popover"
                >
                  {suggestions.map((tag, i) => (
                    // Focus stays in the field, which handles the keys and points at the
                    // highlighted option with aria-activedescendant; a pointer picks one too.
                    // biome-ignore lint/a11y/useFocusableInteractive: aria-activedescendant pattern
                    // biome-ignore lint/a11y/useKeyWithClickEvents: aria-activedescendant pattern
                    <div
                      key={tag}
                      id={optionId(i)}
                      role="option"
                      aria-selected={i === active}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => pick(tag)}
                      className={cn(
                        'cursor-pointer select-none truncate rounded-sm px-2.5 py-1.5 text-base text-fg hover:bg-surface-muted',
                        i === active && 'bg-selected hover:bg-selected',
                      )}
                    >
                      {tag}
                    </div>
                  ))}
                </div>
              ) : null}
            </>
          )}
        </Field>
        <p aria-live="polite" className="sr-only">
          {announcement}
        </p>
        {formError ? (
          <p
            role="alert"
            className="flex items-start gap-2 rounded-md bg-danger-soft px-3 py-2 text-danger text-sm"
          >
            <CircleAlert aria-hidden="true" className="mt-px size-4 shrink-0" />
            <span>{formError}</span>
          </p>
        ) : null}
      </form>
    </Dialog>
  );
}
