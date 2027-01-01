import { z } from 'zod';
import { readText, storedKeys, writeText } from '../lib/storage.ts';

/** The most drafts kept of one document; a new one takes the place of the oldest. */
const MAX_DRAFTS = 5;

/** Text a person has not saved yet, kept in this browser. */
const Draft = z.object({
  /** The version it was written on. */
  version_id: z.string(),
  number: z.number().int(),
  /** When it was last changed, epoch ms. */
  at: z.number(),
  text: z.string(),
  /** It was sent to be saved on top of this version, and no answer says that it was. */
  sent: z.number().int().optional(),
});
export type Draft = z.infer<typeof Draft>;
export type StoredDraft = Draft & { key: string };

/** Per person, as two may share a browser, and per editor, as two tabs may show one document. */
const personPrefix = (meId: string) => `pinwall:document-draft:${meId}:`;
const prefixOf = (meId: string, artifactId: string) => `${personPrefix(meId)}${artifactId}:`;
/** Written for a moment to tell every tab that this person's drafts are being deleted. */
const clearedKey = (meId: string) => `pinwall:document-drafts-cleared:${meId}`;

/** Where a new editor keeps its draft. */
export function newDraftKey(meId: string, artifactId: string): string {
  // Not `randomUUID`, which only a secure context has.
  const [a, b] = crypto.getRandomValues(new Uint32Array(2));
  return `${prefixOf(meId, artifactId)}${a?.toString(36)}${b?.toString(36)}`;
}

/** Every draft of the document, the latest first. One that cannot be read is left out. */
export function readDrafts(meId: string, artifactId: string): StoredDraft[] {
  return draftsUnder(prefixOf(meId, artifactId));
}

/** Whether this browser keeps a draft of any document for this person. */
export function hasDrafts(meId: string): boolean {
  return draftsUnder(personPrefix(meId)).length > 0;
}

function draftsUnder(prefix: string): StoredDraft[] {
  return storedKeys(prefix)
    .flatMap((key) => {
      try {
        return [{ ...Draft.parse(JSON.parse(readText(key) ?? '')), key }];
      } catch {
        return [];
      }
    })
    .sort((a, b) => b.at - a.at);
}

/** Keeps `draft`; false when the browser would not, for want of room or because it is not let. */
export function writeDraft(key: string, draft: Draft): boolean {
  const value = JSON.stringify(draft);
  writeText(key, value);
  return readText(key) === value;
}

export function removeDraft(key: string): void {
  writeText(key, null);
}

/**
 * Makes room for the new draft `own`: takes away the oldest others over the most that are kept.
 * Only for an editor whose person has answered every draft it found, and restored none: what goes
 * was offered to them, and they left it.
 */
export function pruneDrafts(meId: string, artifactId: string, own: string): void {
  const others = readDrafts(meId, artifactId).filter((draft) => draft.key !== own);
  for (const { key } of others.slice(MAX_DRAFTS - 1)) removeDraft(key);
}

/**
 * Deletes every draft of this person, who has signed out. The editors open in this tab and in the
 * others are told first (`watchCleared`), as one whose draft goes away stores it again.
 */
export function clearDrafts(meId: string): void {
  const keys = storedKeys(personPrefix(meId));
  // Emptied before they are removed: that makes room for the word to the other tabs.
  for (const key of keys) writeText(key, '');
  const cleared = clearedKey(meId);
  writeText(cleared, '1');
  writeText(cleared, null);
  // The browser tells the other tabs only.
  window.dispatchEvent(new StorageEvent('storage', { key: cleared, newValue: '1' }));
  for (const key of keys) removeDraft(key);
}

/** Calls `onCleared` when this person's drafts are deleted, in any tab. Returns how to stop. */
export function watchCleared(meId: string, onCleared: () => void): () => void {
  return watchKey(clearedKey(meId), (value) => value !== null && onCleared());
}

/** Calls `onRemoved` when another tab removes the draft at `key`. Returns how to stop. */
export function watchRemoved(key: string, onRemoved: () => void): () => void {
  return watchKey(key, (value) => value === null && onRemoved());
}

function watchKey(key: string, onChange: (value: string | null) => void): () => void {
  const hear = (event: StorageEvent) => {
    if (event.key === key) onChange(event.newValue);
  };
  window.addEventListener('storage', hear);
  return () => window.removeEventListener('storage', hear);
}
