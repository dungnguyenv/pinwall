import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { VersionDocument } from '../api/dto.ts';
import { clearDrafts, newDraftKey, readDrafts, removeDraft, writeDraft } from './drafts.ts';
import { useDraft } from './use-draft.ts';

const file: VersionDocument = {
  version_id: 'ver_3',
  version_number: 3,
  path: 'README.md',
  content: 'Published\n',
};

beforeEach(() => window.localStorage.clear());

/** A draft another editor left. */
function left(text: string, at: number) {
  const draft = { version_id: 'ver_3', number: 3, at, text };
  const key = newDraftKey('usr_1', 'art_1');
  writeDraft(key, draft);
  return { ...draft, key };
}
const kept = () => readDrafts('usr_1', 'art_1').map((draft) => draft.text);

test('a draft is not taken over in place of another', () => {
  const [first, second] = [left('First\n', 2), left('Second\n', 1)];
  const { result } = renderHook(() => useDraft('usr_1', 'art_1', file, () => 'First\n'));
  act(() => expect(result.current.adopt(first)).toBe(true));
  act(() => expect(result.current.adopt(second)).toBe(false));
  expect(kept()).toEqual(['First\n', 'Second\n']);
});

test('nor in place of text that was typed, kept yet or not', () => {
  const other = left('Other\n', 1);
  const { result } = renderHook(() => useDraft('usr_1', 'art_1', file, () => 'Typed\n'));
  act(() => result.current.changed(false));
  act(() => expect(result.current.adopt(other)).toBe(false));
  act(() => void result.current.settle());
  act(() => result.current.leave());
  act(() => expect(result.current.adopt(other)).toBe(false));
  expect(kept()).toEqual(['Typed\n', 'Other\n']);
});

describe('taken over while the browser has no room', () => {
  /** An editor that has gone on from `Old` with `text` on screen; `makeRoom` lets it write. */
  function adoptWhenFull() {
    const old = left('Old\n', 1);
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    onTestFinished(() => full.mockRestore());
    const screen = { text: 'Old\n' };
    const { result } = renderHook(() => useDraft('usr_1', 'art_1', file, () => screen.text));
    act(() => expect(result.current.adopt(old)).toBe(true));
    expect(result.current.kept).toBe(false);
    const type = (text: string) => {
      screen.text = text;
      act(() => {
        result.current.changed(false);
        result.current.settle();
      });
    };
    return { old, result, type, makeRoom: () => full.mockRestore() };
  }

  test('the old draft stays for as long as it is the only one, then gives way', () => {
    const { result, type, makeRoom } = adoptWhenFull();
    type('Newer\n');
    expect(kept()).toEqual(['Old\n']);
    makeRoom();
    type('Newest\n');
    expect(result.current.kept).toBe(true);
    expect(kept()).toEqual(['Newest\n']);
  });

  test('saved or thrown away, it goes too', () => {
    const { result, type } = adoptWhenFull();
    type('Newer\n');
    act(() => result.current.forget());
    expect(kept()).toEqual([]);
  });

  test('left without saving, it stays', () => {
    const { result, type } = adoptWhenFull();
    type('Newer\n');
    act(() => result.current.leave());
    expect(kept()).toEqual(['Old\n']);
  });

  test('what its own editor, still open, has written there since is not touched', () => {
    const { old, result, type, makeRoom } = adoptWhenFull();
    makeRoom();
    writeDraft(old.key, { ...old, text: 'Of the other tab\n' });
    type('Newer\n');
    act(() => result.current.forget());
    expect(kept()).toEqual(['Of the other tab\n']);
  });
});

describe('while another tab has the document open too', () => {
  /** An editor with `Typed` on screen, kept as a draft. */
  function typed() {
    const { result, unmount } = renderHook(() => useDraft('usr_1', 'art_1', file, () => 'Typed\n'));
    act(() => {
      result.current.changed(false);
      result.current.settle();
    });
    const key = readDrafts('usr_1', 'art_1')[0]?.key ?? '';
    /** The other tab removes this editor's draft, which the browser tells this one. */
    const removedElsewhere = () => {
      removeDraft(key);
      act(() => void window.dispatchEvent(new StorageEvent('storage', { key, newValue: null })));
    };
    return { result, unmount, removedElsewhere };
  }

  test('a draft the other tab takes over or throws away is stored again', () => {
    const { removedElsewhere } = typed();
    removedElsewhere();
    expect(kept()).toEqual(['Typed\n']);
    removedElsewhere();
    expect(kept()).toEqual(['Typed\n']);
  });

  test('but not once its text was saved or thrown away here', () => {
    const { result, removedElsewhere } = typed();
    act(() => result.current.forget());
    removedElsewhere();
    expect(kept()).toEqual([]);
  });

  test('nor after the person signed out, whatever the editor does then', () => {
    const { result, unmount, removedElsewhere } = typed();
    act(() => clearDrafts('usr_1'));
    removedElsewhere();
    act(() => result.current.changed(false));
    expect(result.current.settle()).toBe(false);
    unmount();
    expect(kept()).toEqual([]);
  });

  test('another person signing out changes nothing', () => {
    typed();
    act(() => clearDrafts('usr_2'));
    expect(kept()).toEqual(['Typed\n']);
  });
});
