import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { getDocument } from '../api/documents.ts';
import type { VersionDocument } from '../api/dto.ts';
import { watchText } from '../lib/text-at-risk.ts';
import {
  newDraftKey,
  pruneDrafts,
  readDrafts,
  removeDraft,
  type StoredDraft,
  watchCleared,
  watchRemoved,
  writeDraft,
} from './drafts.ts';
import { byteLength } from './text.ts';

/** How long after the last change the text is kept as a draft and measured. */
const SETTLE_MS = 400;

/** The version a text was written on. */
export interface Base {
  id: string;
  number: number;
}

export interface DraftControls {
  /** The version the text was written on: the one read, or an older one a draft was for. */
  base: Base;
  /** The text differs from what was read. */
  dirty: boolean;
  /** The text in bytes, as last measured. */
  size: number;
  /** False once the browser would not keep the text. */
  kept: boolean;
  /** The text may have changed; `same` when it is certainly what was read. */
  changed(same: boolean): void;
  /** Keeps the text now, and says whether there is any that is not saved. */
  settle(): boolean;
  /** `settle`, for a text that is about to be saved on top of version `n`. */
  send(n: number): void;
  /** The person has decided to go: nothing asks or keeps a draft from then on. */
  leave(): void;
  /** `leave`, with the text saved or thrown away: its draft goes too. */
  forget(): void;
  /**
   * Goes on from a draft another editor left, which becomes this one's. False, with nothing
   * changed, when this editor has text of its own, whose draft it would replace.
   */
  adopt(draft: StoredDraft): boolean;
}

/**
 * The draft of one editor: whether its text differs from the version it opened, and a copy of
 * the text in this browser for as long as it does. `read` gives the text on screen, or null while
 * there is none. An editor writes its own draft only, and stores it again when another tab, which
 * was offered it, takes it over or throws it away. Once the person signs out, it keeps nothing.
 */
export function useDraft(
  meId: string,
  artifactId: string,
  file: VersionDocument,
  read: () => string | null,
): DraftControls {
  const [key] = useState(() => newDraftKey(meId, artifactId));
  const [base, setBase] = useState<Base>({ id: file.version_id, number: file.version_number });
  const [dirty, setDirty] = useState(false);
  const [size, setSize] = useState(() => byteLength(file.content));
  const [kept, setKept] = useState(true);
  // What the handlers that run between a change and the render after it go by.
  const now = useRef<{
    unsaved: boolean;
    kept: boolean;
    left: boolean;
    /** The older drafts have made room for this one. */
    pruned?: boolean;
    sent?: number | undefined;
    /** The draft gone on from, while its text is not in this editor's own: there was no room. */
    adopted?: StoredDraft | undefined;
  }>({ unsaved: false, kept: true, left: false });
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const removeAdopted = () => {
    const { adopted } = now.current;
    now.current.adopted = undefined;
    if (adopted === undefined) return;
    // Its own editor may be open still, and have written there since.
    const stored = readDrafts(meId, artifactId).find((draft) => draft.key === adopted.key);
    if (stored?.text === adopted.text) removeDraft(adopted.key);
  };

  const settle = (): boolean => {
    clearTimeout(timer.current);
    const state = now.current;
    if (state.left) return false;
    const text = state.unsaved ? read() : null;
    if (text === null) return state.unsaved;
    state.unsaved = text !== file.content;
    if (state.unsaved) {
      const { sent } = state;
      const draft = { version_id: base.id, number: base.number, at: Date.now(), text, sent };
      state.kept = writeDraft(key, draft);
      if (state.kept) removeAdopted();
      if (!state.pruned) pruneDrafts(meId, artifactId, key);
      state.pruned = true;
    } else {
      removeDraft(key);
      state.kept = true;
    }
    setDirty(state.unsaved);
    setSize(byteLength(text));
    setKept(state.kept);
    return state.unsaved;
  };

  const latest = useRef(settle);
  useLayoutEffect(() => {
    latest.current = settle;
  });
  // The last words are kept whichever way the page goes away. A layout effect: when the page is
  // taken down, it is cleaned up while the editor can still be asked for its text.
  useLayoutEffect(() => () => void latest.current(), []);
  useEffect(() => {
    const ask = (event: BeforeUnloadEvent) => {
      if (latest.current()) event.preventDefault();
    };
    window.addEventListener('beforeunload', ask);
    const unwatch = watchText(() => latest.current() && !now.current.kept);
    return () => {
      window.removeEventListener('beforeunload', ask);
      unwatch();
    };
  }, []);

  const leave = () => {
    clearTimeout(timer.current);
    now.current.left = true;
  };

  const forget = () => {
    leave();
    removeDraft(key);
    removeAdopted();
  };
  const latestForget = useRef(forget);
  useLayoutEffect(() => {
    latestForget.current = forget;
  });
  useEffect(() => {
    const unwatchRemoved = watchRemoved(key, () => void latest.current());
    const unwatchCleared = watchCleared(meId, () => latestForget.current());
    return () => {
      unwatchRemoved();
      unwatchCleared();
    };
  }, [key, meId]);

  return {
    base,
    dirty,
    size,
    kept,
    changed: (same) => {
      // A change that was undone has a draft to take away, so it settles too.
      now.current.unsaved = true;
      now.current.sent = undefined;
      setDirty(!same);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => latest.current(), SETTLE_MS);
    },
    settle: () => latest.current(),
    send: (n) => {
      now.current.sent = n;
      latest.current();
    },
    leave,
    forget,
    adopt: (adopted) => {
      if (now.current.unsaved || now.current.left) return false;
      const { key: _from, ...draft } = adopted;
      const kept = writeDraft(key, draft);
      // It takes the place of the draft it was, so no other has to make room.
      now.current = { unsaved: true, kept, left: false, pruned: true, sent: draft.sent, adopted };
      if (kept) removeAdopted();
      setBase({ id: draft.version_id, number: draft.number });
      setDirty(true);
      setSize(byteLength(draft.text));
      setKept(kept);
      return true;
    },
  };
}

/** Whether `draft` was saved after all, though its editor never heard. */
async function wasSaved(artifactId: string, { sent, text }: StoredDraft): Promise<boolean> {
  if (sent === undefined) return false;
  // The save made the next version, or a newer one was in its way.
  const next = await getDocument(artifactId, sent + 1).catch(() => null);
  return next?.content === text;
}

/**
 * The drafts other editors left of this document, for the person to answer one at a time, the
 * latest first; null while it is still being found out which of them were saved after all. `stop`
 * leaves the rest for the next time the document is opened.
 */
export function useOffers(
  meId: string,
  artifactId: string,
  file: VersionDocument,
): { offers: StoredDraft[] | null; answered(): void; stop(): void } {
  const [found] = useState(() =>
    readDrafts(meId, artifactId).filter((draft) => draft.text !== file.content),
  );
  const [offers, setOffers] = useState(() =>
    found.some((draft) => draft.sent !== undefined) ? null : found,
  );
  useEffect(() => {
    let gone = false;
    if (!found.some((draft) => draft.sent !== undefined)) return;
    void Promise.all(found.map((draft) => wasSaved(artifactId, draft))).then((saved) => {
      found.forEach((draft, i) => {
        if (saved[i]) removeDraft(draft.key);
      });
      if (!gone) setOffers(found.filter((_, i) => !saved[i]));
    });
    return () => {
      gone = true;
    };
  }, [artifactId, found]);
  const answered = useCallback(() => setOffers((left) => left?.slice(1) ?? null), []);
  const stop = useCallback(() => setOffers([]), []);
  return { offers, answered, stop };
}
