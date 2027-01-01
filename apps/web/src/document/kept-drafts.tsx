import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDate } from '../lib/format.ts';
import { Button, copyText, Textarea, toast } from '../ui/index.ts';
import { readDrafts, removeDraft, type StoredDraft } from './drafts.ts';

/** The drafts of a document that cannot be edited any more: their text, to copy or throw away. */
export function KeptDrafts({ meId, artifactId }: { meId: string; artifactId: string }) {
  const [drafts, setDrafts] = useState(() => readDrafts(meId, artifactId));
  return drafts.map((draft) => (
    <KeptDraft
      key={draft.key}
      draft={draft}
      onDiscard={() => {
        removeDraft(draft.key);
        setDrafts((all) => all.filter(({ key }) => key !== draft.key));
      }}
    />
  ));
}

function KeptDraft({ draft, onDiscard }: { draft: StoredDraft; onDiscard(): void }) {
  const { t } = useTranslation();
  const labelId = useId();
  return (
    <section aria-labelledby={labelId} className="mt-6 flex flex-col gap-3">
      <h2 id={labelId} className="font-medium text-fg text-md">
        {t('web.document.draft.kept', { number: draft.number, date: formatDate(draft.at) })}
      </h2>
      <Textarea
        readOnly
        value={draft.text}
        rows={12}
        aria-labelledby={labelId}
        className="font-mono"
      />
      <div className="flex gap-2">
        <Button
          onClick={async () => {
            if (await copyText(draft.text)) toast.success(t('web.common.copied'));
          }}
        >
          {t('web.common.copy')}
        </Button>
        <Button variant="secondary" onClick={onDiscard}>
          {t('web.document.draft.discard')}
        </Button>
      </div>
    </section>
  );
}
