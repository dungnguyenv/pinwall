import { type Ref, useImperativeHandle, useRef, useState } from 'react';
import { isApplePlatform } from '../../ui/index.ts';
import { applyTextEdit, toEditable } from '../text.ts';

/** What the page asks of the editor it shows. */
export interface EditorHandle {
  /** The document as a Markdown file, as it is now. */
  read(): string;
  focus(): void;
}

export interface EditorProps {
  /** The file the editor opens with; a new `key` opens another. */
  text: string;
  label: string;
  /** Something may have changed. `same`: the editor holds what it opened with. */
  onChange(same: boolean): void;
  onSave(): void;
}

/**
 * The document as its Markdown. A text field holds line feeds only and no byte order mark, so
 * what is read back is the file with the edit applied to it, not the field's text.
 */
export function SourceEditor({
  text,
  label,
  onChange,
  onSave,
  ref,
}: EditorProps & { ref?: Ref<EditorHandle> }) {
  const field = useRef<HTMLTextAreaElement>(null);
  const [initial] = useState(() => toEditable(text));

  useImperativeHandle(
    ref,
    () => ({
      read: () => applyTextEdit(text, field.current?.value ?? initial),
      focus: () => field.current?.focus(),
    }),
    [initial, text],
  );

  return (
    // The field keeps its own text: a few megabytes would not go through React on every key.
    <textarea
      ref={field}
      defaultValue={initial}
      aria-label={label}
      autoCapitalize="off"
      autoCorrect="off"
      spellCheck={false}
      onChange={(event) => onChange(event.currentTarget.value === initial)}
      onKeyDown={(event) => {
        const mod = isApplePlatform() ? event.metaKey : event.ctrlKey;
        if (!mod || event.altKey || event.shiftKey || event.key.toLowerCase() !== 's') return;
        event.preventDefault();
        onSave();
      }}
      className="min-h-0 w-full flex-1 resize-none bg-canvas px-4 py-6 font-mono text-fg text-sm leading-relaxed outline-offset-[-2px] md:px-[max(2rem,calc(50%-22rem))] pointer-coarse:text-[1rem]"
    />
  );
}
