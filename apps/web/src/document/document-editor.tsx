import { useQueryClient } from '@tanstack/react-query';
import { useContext, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useBlocker, useLocation } from 'react-router';
import { errorMessage, isApiError } from '../api/client.ts';
import { saveDocument } from '../api/documents.ts';
import type { ArtifactSummary, VersionDocument, VersionSummary } from '../api/dto.ts';
import { qk } from '../api/keys.ts';
import { refreshVersions, reviewPath } from '../api/versions.ts';
import { claimHeadingFocus, HeadingFocusContext } from '../app/shell/page-header.tsx';
import { formatBytes, formatDate } from '../lib/format.ts';
import { useGoTo } from '../lib/navigation.ts';
import { memberBackend } from '../review/comments/backend.ts';
import { useLiveEvents } from '../review/live/use-live-events.ts';
import { versionBy } from '../review/version-by.ts';
import { Button, ConfirmDialog, Dialog, Input, toast } from '../ui/index.ts';
import { removeDraft, type StoredDraft } from './drafts.ts';
import { type EditorHandle, SourceEditor } from './editor/source-editor.tsx';
import { Notice } from './notice.tsx';
import { byteLength } from './text.ts';
import { type Base, useDraft, useOffers } from './use-draft.ts';

const NOTE_MAX = 2000;
/** What the editor on screen opened with. A new `id` makes a new editor. */
interface Pane {
  id: number;
  text: string;
}

/**
 * One document being edited. The text lives in the editor on screen, which is asked for it when
 * it is needed; here is what surrounds it: what is published meanwhile, saving and leaving. Its
 * draft is `useDraft`'s.
 */
export function DocumentEditor({
  artifact,
  meId,
  document: file,
  maxBytes,
  refusal,
  onLoad,
}: {
  artifact: ArtifactSummary;
  meId: string;
  document: VersionDocument;
  /** The most the server takes in one save. */
  maxBytes: number;
  /** Why the document may no longer be edited, since the editor opened; null while it may. */
  refusal: string | null;
  /** Opens version `n` in a fresh editor. */
  onLoad(n: number): void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const goTo = useGoTo();
  const artifactId = artifact.id;

  const editor = useRef<EditorHandle>(null);
  const [pane, setPane] = useState<Pane>({ id: 0, text: file.content });
  const draft = useDraft(meId, artifactId, file, () => editor.current?.read() ?? null);
  const { base, dirty, size } = draft;
  const { offers, answered: nextOffer, stop: stopOffers } = useOffers(meId, artifactId, file);
  const offer = offers?.[0];
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState<'discard' | 'load' | 'saveOver' | null>(null);
  /** The version `load` and `saveOver` ask about: never one that arrives while they are open. */
  const [about, setAbout] = useState<VersionSummary | null>(null);
  /** False once the person has gone elsewhere, which is before the next page takes this one's place. */
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);

  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (currentLocation.pathname === nextLocation.pathname) return false;
    const ask = draft.settle();
    here.current = ask;
    return ask;
  });

  // What is published meanwhile.
  const refetch = () => {
    void queryClient.invalidateQueries({ queryKey: qk.artifact(artifactId) });
    void queryClient.invalidateQueries({ queryKey: qk.versions(artifactId) });
  };
  useLiveEvents(memberBackend(artifactId).eventsPath, {
    onEvent: (event) => {
      if (event.type === 'version.published' || event.type === 'version.deleted') refetch();
    },
    onResync: refetch,
  });
  const current = artifact.current_version;
  const newer: VersionSummary | null = current !== null && current.id !== base.id ? current : null;
  // Our own save shows up here too, before its answer has taken us back to the review.
  const showNewer = newer !== null && !saving;

  /**
   * Saves on top of version `onTopOf`. Whatever goes wrong is said on the page, text and all, or
   * wherever the person has gone meanwhile.
   */
  const save = async (onTopOf: Base) => {
    if (editor.current === null || saving) return;
    draft.send(onTopOf.number);
    const text = editor.current.read();
    setProblem(null);
    if (byteLength(text) > maxBytes) return;
    setSaving(true);
    const saved = async (number: number) => {
      draft.forget();
      await refreshVersions(queryClient, artifactId).catch(() => undefined);
      toast.success(t('web.document.saved', { number }));
      if (here.current) goTo(reviewPath(artifactId), { replace: true });
    };
    try {
      const message = note.trim();
      const made = await saveDocument(artifactId, {
        expected_version_id: onTopOf.id,
        path: file.path,
        content: text,
        ...(message === '' ? {} : { message }),
      });
      await saved(made.version_number);
    } catch (error) {
      if (isApiError(error, 'bad_request') && error.details?.reason === 'unchanged') {
        // That version holds this text: an earlier save whose answer was lost made it.
        await saved(onTopOf.number);
        return;
      }
      if (!here.current) {
        toast.error(t('web.document.saveFailed', { reason: errorMessage(error, t) }));
        return;
      }
      setSaving(false);
      // Saving took the focus away; it goes back to the text once that can be reached again.
      setTimeout(() => editor.current?.focus());
      if (isApiError(error, 'version_conflict')) {
        // Reading the artifact again shows what was published, and what can be done about it.
        await queryClient.invalidateQueries({ queryKey: qk.artifact(artifactId) });
        const state = queryClient.getQueryState(qk.artifact(artifactId));
        if (state?.status !== 'error') return;
      }
      setProblem(
        isApiError(error) && error.status === 401
          ? t('web.document.signedOut')
          : isApiError(error) && error.status === 413 && error.code !== 'quota_exceeded'
            ? tooLarge(byteLength(text))
            : t('web.document.saveFailed', { reason: errorMessage(error, t) }),
      );
    }
  };
  const tooLarge = (bytes: number) =>
    t('web.document.tooLarge', { size: formatBytes(bytes), max: formatBytes(maxBytes) });
  const over = size > maxBytes;
  const canSave = dirty && !over && refusal === null && offers?.length === 0;
  const askAbout = (version: VersionSummary, what: 'load' | 'saveOver') => {
    setAbout(version);
    setAsking(what);
  };
  const pressSave = () => {
    if (!canSave || saving) return;
    if (newer) askAbout(newer, 'saveOver');
    else void save(base);
  };
  const cancel = () => {
    if (draft.settle()) setAsking('discard');
    else goTo(reviewPath(artifactId), { replace: true });
  };

  const restore = (offered: StoredDraft) => {
    // An editor holds one text: the other drafts stay where they are.
    stopOffers();
    if (draft.adopt(offered)) setPane({ id: pane.id + 1, text: offered.text });
  };

  const by = newer ? versionBy(t, newer, meId) : '';
  // The router asks once; the dialog closes by itself after either answer.
  const answered = useRef(false);

  return (
    <div className="flex h-dvh flex-col bg-canvas max-md:h-[calc(100dvh-var(--topbar-height))]">
      <header className="flex min-h-(--topbar-height) shrink-0 flex-wrap items-center gap-x-2 gap-y-1.5 border-border border-b bg-canvas px-3 py-1.5">
        <Heading>{artifact.name}</Heading>
        <Input
          value={note}
          onChange={(event) => setNote(event.target.value)}
          maxLength={NOTE_MAX}
          aria-label={t('web.document.note')}
          placeholder={t('web.document.notePlaceholder')}
          className="h-8 min-w-0 text-sm max-md:order-last md:w-56"
        />
        <Button variant="ghost" size="sm" disabled={saving} onClick={cancel}>
          {t('web.common.cancel')}
        </Button>
        <Button size="sm" disabled={!canSave} loading={saving} onClick={pressSave}>
          {t('web.common.save')}
        </Button>
      </header>

      {showNewer ? (
        <Notice
          tone="warning"
          actions={
            <>
              <Button asChild variant="secondary" size="sm">
                <a
                  href={reviewPath(artifactId, newer.number)}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t('web.document.newer.open', { number: newer.number })}
                </a>
              </Button>
              {refusal === null ? (
                <>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => (dirty ? askAbout(newer, 'load') : onLoad(newer.number))}
                  >
                    {t('web.document.newer.load', { number: newer.number })}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!canSave}
                    onClick={() => askAbout(newer, 'saveOver')}
                  >
                    {t('web.document.newer.saveOver')}
                  </Button>
                </>
              ) : null}
            </>
          }
        >
          {t('web.document.newer.notice', { number: newer.number, by })}
        </Notice>
      ) : null}
      {refusal === null ? null : (
        <Notice tone="danger">{t('web.document.blocked', { reason: refusal })}</Notice>
      )}
      {problem === null || over ? null : <Notice tone="danger">{problem}</Notice>}
      {over ? <Notice tone="danger">{tooLarge(size)}</Notice> : null}
      {draft.kept ? null : <Notice tone="warning">{t('web.document.draftLost')}</Notice>}
      {/* Nothing is typed that would not be in a save on its way, or go when a draft is restored. */}
      <div className="flex min-h-0 flex-1 flex-col" inert={saving || offers === null}>
        <SourceEditor
          key={pane.id}
          ref={editor}
          text={pane.text}
          label={t('web.document.sourceLabel')}
          onChange={(same) => draft.changed(same && pane.text === file.content)}
          onSave={pressSave}
        />
      </div>

      {offer ? (
        <Dialog
          key={offer.key}
          open
          onOpenChange={() => undefined}
          dismissible={false}
          // Not the first button, which throws the text away.
          initialFocus={restoreButton}
          title={t('web.document.draft.title')}
          description={t('web.document.draft.body', {
            number: offer.number,
            date: formatDate(offer.at),
          })}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            editor.current?.focus();
          }}
          footer={
            <>
              <Button
                variant="ghost"
                onClick={() => {
                  removeDraft(offer.key);
                  nextOffer();
                }}
              >
                {t('web.document.draft.discard')}
              </Button>
              <Button variant="secondary" onClick={nextOffer}>
                {t('web.document.draft.later')}
              </Button>
              <Button ref={restoreButton} onClick={() => restore(offer)}>
                {t('web.document.draft.restore')}
              </Button>
            </>
          }
        />
      ) : null}
      <ConfirmDialog
        open={asking === 'discard'}
        onOpenChange={(open) => setAsking(open ? 'discard' : null)}
        title={t('web.document.discard.title')}
        body={t('web.document.discard.body')}
        confirmLabel={t('web.document.discard.confirm')}
        tone="danger"
        onConfirm={() => {
          draft.forget();
          goTo(reviewPath(artifactId), { replace: true });
        }}
      />
      <ConfirmDialog
        open={asking === 'load'}
        onOpenChange={(open) => setAsking(open ? 'load' : null)}
        title={t('web.document.newer.loadTitle', { number: about?.number })}
        body={t('web.document.newer.loadBody', { number: about?.number })}
        confirmLabel={t('web.document.discard.confirm')}
        tone="danger"
        onConfirm={() => {
          if (about === null) return;
          draft.forget();
          onLoad(about.number);
        }}
      />
      <ConfirmDialog
        open={asking === 'saveOver'}
        onOpenChange={(open) => setAsking(open ? 'saveOver' : null)}
        title={t('web.document.newer.saveTitle', { number: about?.number })}
        body={t('web.document.newer.saveBody', { number: about?.number })}
        confirmLabel={t('web.document.newer.saveConfirm')}
        onConfirm={() => {
          // The dialog closes at once: the page itself says how the save goes.
          if (about !== null) void save(about);
        }}
      />
      <ConfirmDialog
        open={blocker.state === 'blocked'}
        onOpenChange={(open) => {
          if (!open && !answered.current) blocker.reset?.();
          answered.current = false;
        }}
        title={t('web.document.leave.title')}
        body={draft.kept ? t('web.document.leave.body') : t('web.document.leave.bodyLost')}
        confirmLabel={t('web.document.leave.confirm')}
        onConfirm={() => {
          answered.current = true;
          draft.leave();
          here.current = false;
          blocker.proceed?.();
        }}
      />
    </div>
  );
}

/** The document's name, the page's heading, which takes focus when the page is navigated to. */
function Heading({ children }: { children: string }) {
  const pending = useContext(HeadingFocusContext);
  const { pathname } = useLocation();
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (claimHeadingFocus(pending, pathname)) heading.current?.focus({ preventScroll: true });
  }, [pending, pathname]);
  return (
    <h1
      ref={heading}
      tabIndex={-1}
      title={children}
      className="min-w-0 flex-1 truncate font-semibold text-fg text-md outline-none"
    >
      {children}
    </h1>
  );
}
