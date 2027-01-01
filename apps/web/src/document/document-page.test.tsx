import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { delay, HttpResponse, http } from 'msw';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type { LiveEvent, PublicConfig, SaveDocumentRequest } from '../api/dto.ts';
import { qk } from '../api/keys.ts';
import i18n from '../i18n.ts';
import { FakeEventSource } from '../test/fake-event-source.ts';
import { fx } from '../test/fixtures.ts';
import { serveArtifacts } from '../test/library.ts';
import { renderRoute, setViewport } from '../test/render.tsx';
import { launchSite, reviewer, serveReview } from '../test/review.ts';
import { API, apiError, server } from '../test/server.ts';
import { clearDrafts } from './drafts.ts';

const t = (key: string, o: Record<string, unknown> = {}) => i18n.t(key, o);

const TEXT = '\uFEFF# Plan\r\n\r\nFirst *draft*.\r\n\r\n<aside>Kept</aside>\r\n';
const EDIT = '/a/art_1/edit';
const KEY = 'pinwall:document-draft:usr_1:art_1:';

/** The text of every draft of the document kept for `person`. */
const kept = (person = 'usr_1'): string[] =>
  Object.keys(window.localStorage)
    .filter((key) => key.startsWith(KEY.replace('usr_1', person)))
    .map((key) => JSON.parse(window.localStorage.getItem(key) ?? '').text);

beforeEach(() => window.localStorage.clear());

interface DocumentServer extends ReturnType<typeof serveReview> {
  /** What was asked to be saved, in order. */
  saves: SaveDocumentRequest[];
  /** The content of each version. */
  contents: Record<number, string>;
  /** What the next save answers instead of saving; used once. */
  refuse: (() => Response) | null;
}

/** The review of "Pricing", as a Markdown document at version 3, with the two document routes. */
function serveDocument(content = TEXT): DocumentServer {
  const review = serveReview();
  const state = Object.assign(review, {
    saves: [] as SaveDocumentRequest[],
    contents: { 3: content } as Record<number, string>,
    refuse: null as DocumentServer['refuse'],
  });
  server.use(
    http.get(`${API}/artifacts/art_1`, () =>
      HttpResponse.json({ ...state.artifact, kind: 'markdown' }),
    ),
    http.get(`${API}/artifacts/art_1/versions/:n/document`, ({ params }) => {
      const n = Number(params.n);
      return HttpResponse.json({
        version_id: `ver_${n}`,
        version_number: n,
        path: 'README.md',
        content: state.contents[n] ?? '',
      });
    }),
    http.post(`${API}/artifacts/art_1/document`, async ({ request }) => {
      const body = (await request.json()) as SaveDocumentRequest;
      state.saves.push(body);
      const refused = state.refuse?.();
      state.refuse = null;
      if (refused) return refused;
      const current = state.artifact.current_version;
      if (current?.id !== body.expected_version_id) {
        return apiError(409, 'version_conflict', 'There is a newer version.');
      }
      const n = (current?.number ?? 0) + 1;
      state.contents[n] = body.content;
      state.publish(n);
      return HttpResponse.json(
        {
          artifact_id: 'art_1',
          version_id: `ver_${n}`,
          version_number: n,
          kind: 'markdown',
          entry_path: 'README.md',
          file_count: 1,
          total_bytes: body.content.length,
          review_url: 'http://localhost/a/art_1',
          raw_url: 'http://localhost/a/art_1/raw',
          warnings: [],
        },
        { status: 201 },
      );
    }),
  );
  return state;
}

const open = (o: { path?: string; config?: Partial<PublicConfig> } = {}) =>
  renderRoute(o.path ?? EDIT, { me: reviewer, config: o.config });

const source = () =>
  screen.findByRole<HTMLTextAreaElement>('textbox', { name: t('web.document.sourceLabel') });
const button = (key: string, o?: Record<string, unknown>) =>
  screen.getByRole('button', { name: t(key, o) });
const save = () => button('web.common.save');

/** Changes one word of the document. */
async function change(from = 'First', to = 'Second') {
  const field = await source();
  fireEvent.change(field, { target: { value: field.value.replace(from, to) } });
  return field;
}

/** A version by someone else arrives, with its live event. */
function publishNewer(state: DocumentServer, content = 'Theirs\n') {
  state.contents[4] = content;
  state.publish(4);
  const [version] = state.versions;
  if (version) {
    state.versions[0] = {
      ...version,
      created_by: 'usr_9',
      source: 'inline',
      publisher: { id: 'usr_9', name: 'Linh' },
    };
    state.artifact = { ...state.artifact, current_version: state.versions[0] };
  }
}
/** An event on the artifact's live stream. */
const live = (event: LiveEvent) =>
  act(() =>
    FakeEventSource.instances
      .filter((stream) => stream.url.includes('art_1'))
      .at(-1)
      ?.emit(event.type, JSON.stringify(event)),
  );
const announce = () =>
  live({ type: 'version.published', artifact_id: 'art_1', version_id: 'ver_4', number: 4 });

describe('editing', () => {
  test('shows the document as Markdown, and has nothing to save yet', async () => {
    serveDocument();
    open();
    expect((await source()).value).toBe('# Plan\n\nFirst *draft*.\n\n<aside>Kept</aside>\n');
    expect(save()).toBeDisabled();
    expect(document.title).toContain('Pricing');
  });

  test('a change is saved with every other byte as it was, and the note', async () => {
    const state = serveDocument();
    const { user, router } = open();
    await change();
    await user.type(screen.getByRole('textbox', { name: t('web.document.note') }), 'Second try');
    await user.click(save());
    await waitFor(() => expect(router.state.location.pathname).toBe('/a/art_1'));
    expect(state.saves).toEqual([
      {
        expected_version_id: 'ver_3',
        path: 'README.md',
        content: TEXT.replace('First', 'Second'),
        message: 'Second try',
      },
    ]);
    expect(await screen.findByText(t('web.document.saved', { number: 4 }))).toBeInTheDocument();
    expect(kept()).toEqual([]);
  });

  test('a change that is undone leaves nothing to save and no draft', async () => {
    serveDocument();
    open();
    await change();
    await waitFor(() => expect(kept()).toHaveLength(1));
    await change('Second', 'First');
    await waitFor(() => expect(kept()).toEqual([]));
    expect(save()).toBeDisabled();
  });

  test('Ctrl+S saves', async () => {
    const state = serveDocument();
    open();
    const field = await change();
    expect(fireEvent.keyDown(field, { key: 's', ctrlKey: true })).toBe(false);
    await waitFor(() => expect(state.saves).toHaveLength(1));
  });
});

describe('a newer version', () => {
  test('keeps the text, names who published it, and can be saved over after asking', async () => {
    const state = serveDocument();
    const { user, router } = open();
    const field = await change();
    publishNewer(state);
    announce();
    const by = t('web.review.versionBy.named.inline', { name: 'Linh' });
    const notice = await screen.findByText(t('web.document.newer.notice', { number: 4, by }));
    expect(notice.closest('[role="alert"]')).not.toBeNull();
    expect(field.value).toContain('Second');
    expect(
      screen.getByRole('link', { name: t('web.document.newer.open', { number: 4 }) }),
    ).toHaveAttribute('href', '/a/art_1/v/4');

    await user.click(button('web.document.newer.saveOver'));
    const dialog = await screen.findByRole('alertdialog');
    expect(state.saves).toHaveLength(0);
    await user.click(
      within(dialog).getByRole('button', { name: t('web.document.newer.saveConfirm') }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/a/art_1'));
    expect(state.saves).toMatchObject([
      { expected_version_id: 'ver_4', content: TEXT.replace('First', 'Second') },
    ]);
  });

  test('the one asked about is the one saved over, whatever comes while the dialog is open', async () => {
    const state = serveDocument();
    const { user } = open();
    await change();
    publishNewer(state);
    announce();
    await user.click(await screen.findByRole('button', { name: t('web.document.newer.saveOver') }));
    const dialog = await screen.findByRole('alertdialog');
    state.contents[5] = 'Unseen\n';
    act(() => state.publish(5));
    live({ type: 'version.published', artifact_id: 'art_1', version_id: 'ver_5', number: 5 });
    await waitFor(() =>
      expect(
        screen.getByRole('link', {
          name: t('web.document.newer.open', { number: 5 }),
          hidden: true,
        }),
      ).toBeInTheDocument(),
    );
    expect(dialog).toHaveAccessibleName(t('web.document.newer.saveTitle', { number: 4 }));
    await user.click(
      within(dialog).getByRole('button', { name: t('web.document.newer.saveConfirm') }),
    );
    await waitFor(() => expect(state.saves).toMatchObject([{ expected_version_id: 'ver_4' }]));
    expect(state.artifact.current_version?.number).toBe(5);
    expect((await source()).value).toContain('Second');
  });

  test('found only when saving: nothing is published and the text stays', async () => {
    const state = serveDocument();
    const { user } = open();
    const field = await change();
    publishNewer(state);
    await user.click(save());
    await screen.findByRole('button', { name: t('web.document.newer.saveOver') });
    expect(state.saves).toHaveLength(1);
    expect(state.artifact.current_version?.number).toBe(4);
    expect(field).toBeInTheDocument();
    expect(field.value).toContain('Second');
    // Saving again asks first, too.
    await user.click(save());
    expect(await screen.findByRole('alertdialog')).toHaveAccessibleName(
      t('web.document.newer.saveTitle', { number: 4 }),
    );
    expect(state.saves).toHaveLength(1);
  });

  test('can be loaded instead, which asks and drops the changes', async () => {
    const state = serveDocument();
    const { user } = open();
    await change();
    await waitFor(() => expect(kept()).toHaveLength(1));
    publishNewer(state);
    announce();
    await user.click(
      await screen.findByRole('button', { name: t('web.document.newer.load', { number: 4 }) }),
    );
    const dialog = await screen.findByRole('alertdialog');
    await user.click(
      within(dialog).getByRole('button', { name: t('web.document.discard.confirm') }),
    );
    await waitFor(async () => expect((await source()).value).toBe('Theirs\n'));
    expect(kept()).toEqual([]);
    expect(save()).toBeDisabled();
  });

  test('is loaded at once while nothing was written', async () => {
    const state = serveDocument();
    const { user } = open();
    await source();
    publishNewer(state);
    announce();
    await user.click(
      await screen.findByRole('button', { name: t('web.document.newer.load', { number: 4 }) }),
    );
    await waitFor(async () => expect((await source()).value).toBe('Theirs\n'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('a save that fails keeps the text', () => {
  test.each([
    ['the session ended', 401, 'unauthorized', 'web.document.signedOut'],
    ['too large for the server', 413, 'payload_too_large', 'web.document.tooLarge'],
    ['refused content', 400, 'invalid_request', 'web.document.saveFailed'],
    ['the server is down', 503, 'unavailable', 'web.document.saveFailed'],
  ])('%s', async (_name, status, code, key) => {
    const state = serveDocument();
    const { user, router } = open();
    const field = await change();
    state.refuse = () => apiError(status, code, 'Use an upload URL.');
    await user.click(save());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(
      t(key, { reason: 'Use an upload URL.', size: '53 bytes', max: '2 MB' }),
    );
    expect(router.state.location.pathname).toBe(EDIT);
    expect(field.value).toContain('Second');
    await user.click(save());
    await waitFor(() => expect(router.state.location.pathname).toBe('/a/art_1'));
    expect(state.saves).toHaveLength(2);
  });
});

/** A draft left behind by another editor of the document. */
const draft = (
  number: number,
  text: string,
  o: { id?: string; at?: number; sent?: number } = {},
) => {
  const { id = 'x', at = Date.UTC(2026, 10, 2), sent } = o;
  window.localStorage.setItem(
    KEY + id,
    JSON.stringify({ version_id: `ver_${number}`, number, at, text, sent }),
  );
};
const offered = () => screen.findByRole('dialog', { name: t('web.document.draft.title') });

test('saved, though the answer was lost: saving again says it is saved', async () => {
  const state = serveDocument();
  const { user, router } = open();
  await change();
  state.refuse = () => {
    publishNewer(state, TEXT.replace('First', 'Second'));
    return HttpResponse.error();
  };
  await user.click(save());
  await screen.findByRole('alert');
  announce();
  const over = await screen.findByRole('button', { name: t('web.document.newer.saveOver') });
  state.refuse = () => apiError(400, 'bad_request', 'Nothing.', { reason: 'unchanged' });
  await user.click(over);
  await user.click(
    await screen.findByRole('button', { name: t('web.document.newer.saveConfirm') }),
  );
  await waitFor(() => expect(router.state.location.pathname).toBe('/a/art_1'));
  expect(await screen.findByText(t('web.document.saved', { number: 4 }))).toBeInTheDocument();
  expect(kept()).toEqual([]);
});

describe('leaving while a save is on its way', () => {
  async function leaveDuringSave() {
    const state = serveDocument();
    serveArtifacts(() => HttpResponse.json(fx.page([])));
    let answer = (_response?: Response) => {};
    server.use(
      http.post(
        `${API}/artifacts/art_1/document`,
        () => new Promise<Response | undefined>((resolve) => (answer = resolve)),
        { once: true },
      ),
    );
    const { user, router } = open();
    await change();
    await user.click(save());
    act(() => void router.navigate('/projects/prj_2'));
    await user.click(await screen.findByRole('button', { name: t('web.document.leave.confirm') }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/projects/prj_2'));
    return { state, router, answer: (response?: Response) => act(async () => answer(response)) };
  }

  test('saved: it says so, stays where the person went, and drops the draft', async () => {
    const { router, answer } = await leaveDuringSave();
    await answer();
    expect(await screen.findByText(t('web.document.saved', { number: 4 }))).toBeInTheDocument();
    expect(router.state.location.pathname).toBe('/projects/prj_2');
    expect(kept()).toEqual([]);
  });

  test('not saved: it says so, and the draft stays', async () => {
    const { answer } = await leaveDuringSave();
    await answer(apiError(503, 'unavailable', 'Down.'));
    expect(
      await screen.findByText(t('web.document.saveFailed', { reason: 'Down.' })),
    ).toBeInTheDocument();
    expect(kept()).toHaveLength(1);
  });
});

describe('drafts', () => {
  test('unsaved text is kept, and offered on return', async () => {
    serveDocument();
    draft(3, TEXT.replace('First', 'Kept'));
    const { user } = open();
    const dialog = await screen.findByRole('dialog', { name: t('web.document.draft.title') });
    // Enter must not throw the text away.
    expect(
      within(dialog).getByRole('button', { name: t('web.document.draft.restore') }),
    ).toHaveFocus();
    expect(dialog).toHaveTextContent('v3');
    await user.click(within(dialog).getByRole('button', { name: t('web.document.draft.restore') }));
    expect((await source()).value).toContain('Kept *draft*.');
    expect(save()).toBeEnabled();
  });

  test('or thrown away', async () => {
    serveDocument();
    draft(3, 'Kept\n');
    const { user } = open();
    await user.click(await screen.findByRole('button', { name: t('web.document.draft.discard') }));
    expect((await source()).value).toContain('First *draft*.');
    expect(kept()).toEqual([]);
    expect(save()).toBeDisabled();
  });

  test('of an older version, it comes back with the notice that there is a newer one', async () => {
    const state = serveDocument();
    draft(2, 'Older\n');
    const { user } = open();
    await user.click(await screen.findByRole('button', { name: t('web.document.draft.restore') }));
    expect((await source()).value).toContain('Older');
    expect(
      screen.getByRole('button', { name: t('web.document.newer.load', { number: 3 }) }),
    ).toBeInTheDocument();
    await user.click(save());
    expect(await screen.findByRole('alertdialog')).toBeInTheDocument();
    expect(state.saves).toHaveLength(0);
  });

  test('another person’s, or one that cannot be read, is not offered', async () => {
    serveDocument();
    window.localStorage.setItem(`${KEY}x`, '{');
    window.localStorage.setItem(
      `${KEY.replace('usr_1', 'usr_2')}x`,
      JSON.stringify({ version_id: 'ver_3', number: 3, at: 1, text: 'Not mine' }),
    );
    open();
    await source();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('two editors of one document each keep their own', async () => {
    serveDocument();
    draft(3, 'Of another tab\n');
    const { user } = open();
    await user.click(
      within(await offered()).getByRole('button', { name: t('web.document.draft.later') }),
    );
    await change();
    await waitFor(() => expect(kept()).toHaveLength(2));
    await user.click(save());
    await screen.findByText(t('web.document.saved', { number: 4 }));
    expect(kept()).toEqual(['Of another tab\n']);
  });

  test('all of them are offered, the latest first, and one restored is kept as this editor’s', async () => {
    serveDocument();
    draft(3, 'Older\n', { id: 'a', at: 1 });
    draft(3, 'Latest\n', { id: 'b', at: 2 });
    const { user } = open();
    await user.click(
      within(await offered()).getByRole('button', { name: t('web.document.draft.discard') }),
    );
    expect(kept()).toEqual(['Older\n']);
    await user.click(
      within(await offered()).getByRole('button', { name: t('web.document.draft.restore') }),
    );
    expect((await source()).value).toBe('Older\n');
    expect(kept()).toEqual(['Older\n']);
    expect(window.localStorage.getItem(`${KEY}a`)).toBeNull();
  });

  test('after one is restored the others wait, untouched, for the next time', async () => {
    serveDocument();
    // One more than are kept: a tab that was open all along can have added it.
    const others = ['1\n', '2\n', '3\n', '4\n', '5\n'];
    others.forEach((text, at) => {
      draft(3, text, { id: `${at}`, at });
    });
    draft(3, 'Latest\n', { id: 'x', at: 9 });
    const { user, router } = open();
    await user.click(
      within(await offered()).getByRole('button', { name: t('web.document.draft.restore') }),
    );
    expect((await source()).value).toBe('Latest\n');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(kept().sort()).toEqual([...others, 'Latest\n']);
    await change('Latest', 'Changed');
    await waitFor(() => expect(kept().sort()).toEqual([...others, 'Changed\n']));

    await user.click(save());
    await waitFor(() =>
      expect(screen.queryByRole('textbox', { name: t('web.document.sourceLabel') })).toBeNull(),
    );
    expect(kept().sort()).toEqual(others);
    act(() => void router.navigate(EDIT));
    await user.click(
      within(await offered()).getByRole('button', { name: t('web.document.draft.restore') }),
    );
    expect((await source()).value).toBe('5\n');
  });

  test('restored while the browser has no room, and saved, it is not offered again', async () => {
    const state = serveDocument();
    draft(3, 'Old\n');
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    onTestFinished(() => full.mockRestore());
    const { user } = open();
    await user.click(
      within(await offered()).getByRole('button', { name: t('web.document.draft.restore') }),
    );
    await change('Old', 'Newer');
    expect(kept()).toEqual(['Old\n']);
    await user.click(save());
    await screen.findByText(t('web.document.saved', { number: 4 }));
    expect(state.saves[0]?.content).toBe('Newer\n');
    expect(kept()).toEqual([]);
  });

  test('only the last five are kept', async () => {
    serveDocument();
    for (let n = 1; n <= 5; n++) draft(3, `${n}\n`, { id: `${n}`, at: n });
    const { user } = open();
    for (let n = 1; n <= 5; n++) {
      await user.click(
        within(await offered()).getByRole('button', { name: t('web.document.draft.later') }),
      );
    }
    await change();
    await waitFor(() => expect(kept()).toContain(TEXT.replace('First', 'Second')));
    expect(kept()).toHaveLength(5);
    expect(kept()).not.toContain('1\n');
  });

  test('one that was saved, though the answer never came, is not offered', async () => {
    const state = serveDocument();
    state.contents[2] = 'Mine\n';
    draft(1, 'Mine\n', { sent: 1 });
    open();
    await waitFor(() => expect(kept()).toEqual([]));
    await waitFor(async () => expect((await source()).closest('[inert]')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('one that was sent but not saved is offered', async () => {
    const state = serveDocument();
    state.contents[2] = 'Theirs\n';
    draft(1, 'Mine\n', { sent: 1 });
    open();
    expect(await offered()).toHaveTextContent('v1');
  });

  test('a save marks it as sent until the text changes again', async () => {
    const state = serveDocument();
    const { user } = open();
    await change();
    state.refuse = () => apiError(503, 'unavailable', '');
    await user.click(save());
    await screen.findByRole('alert');
    const sent = () =>
      Object.keys(window.localStorage)
        .filter((key) => key.startsWith(KEY))
        .map((key) => JSON.parse(window.localStorage.getItem(key) ?? '').sent);
    expect(sent()).toEqual([3]);
    await change('Second', 'Third');
    await waitFor(() => expect(sent()).toEqual([undefined]));
  });
});

/** Serves signing out; the mock is called for each request, and may answer it. */
function serveSignOut() {
  const out = vi.fn<() => Response | undefined>();
  server.use(
    http.post(`${API}/auth/sign-out`, () => out() ?? new HttpResponse(null, { status: 204 })),
  );
  return out;
}
/** Chooses Sign out in the account menu, and returns the question it asks. */
async function pressSignOut(user: ReturnType<typeof open>['user']) {
  await user.click(screen.getByRole('button', { name: reviewer.name }));
  await user.click(await screen.findByRole('menuitem', { name: t('web.account.signOut') }));
  return within(
    await screen.findByRole('alertdialog', { name: t('web.account.signOutUnsaved.title') }),
  );
}

describe('signing out', () => {
  const confirm = async (user: ReturnType<typeof open>['user']) =>
    user.click((await pressSignOut(user)).getByRole('button', { name: t('web.account.signOut') }));

  test('says there are drafts, and deletes every one of this person once confirmed', async () => {
    const out = serveSignOut();
    serveDocument();
    window.localStorage.setItem(
      'pinwall:document-draft:usr_1:art_2:x',
      JSON.stringify({ version_id: 'ver_9', number: 1, at: 1, text: 'Of another document' }),
    );
    window.localStorage.setItem(
      `${KEY.replace('usr_1', 'usr_2')}x`,
      JSON.stringify({ version_id: 'ver_3', number: 3, at: 1, text: 'Not mine' }),
    );
    const { user, router } = open();
    await change();
    await user.click(
      (await pressSignOut(user)).getByRole('button', { name: t('web.common.cancel') }),
    );
    expect(out).not.toHaveBeenCalled();
    expect(kept()).toEqual([TEXT.replace('First', 'Second')]);

    await confirm(user);
    await waitFor(() => expect(router.state.location.pathname).toBe('/signin'));
    await act(() => delay(50));
    expect(router.state.location.search).toBe('');
    expect(Object.keys(window.localStorage).filter((key) => key.includes(':usr_1'))).toEqual([]);
    expect(kept('usr_2')).toEqual(['Not mine']);
  });

  test('asks away from the editor, too', async () => {
    const out = serveSignOut();
    serveDocument();
    serveArtifacts(() => HttpResponse.json(fx.page([])));
    draft(3, 'Kept\n');
    const { user, router } = open({ path: '/projects/prj_2' });
    await screen.findByRole('button', { name: reviewer.name });
    await confirm(user);
    await waitFor(() => expect(router.state.location.pathname).toBe('/signin'));
    expect(out).toHaveBeenCalledOnce();
    expect(kept()).toEqual([]);
  });

  test('that fails deletes nothing', async () => {
    serveSignOut().mockReturnValue(apiError(503, 'unavailable', 'Down.'));
    serveDocument();
    const { user, router } = open();
    await change();
    await confirm(user);
    expect(await screen.findByText('Down.')).toBeInTheDocument();
    expect(router.state.location.pathname).toBe(EDIT);
    expect(kept()).toEqual([TEXT.replace('First', 'Second')]);
    await change('Second', 'Third');
    await waitFor(() => expect(kept()).toEqual([TEXT.replace('First', 'Third')]));
  });

  test('without drafts does not ask', async () => {
    serveSignOut();
    serveDocument();
    const { user, router } = open();
    await source();
    await user.click(screen.getByRole('button', { name: reviewer.name }));
    await user.click(await screen.findByRole('menuitem', { name: t('web.account.signOut') }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/signin'));
  });

  test('in another tab closes this editor, and its text is not kept', async () => {
    serveDocument();
    const { router } = open();
    await change();
    await waitFor(() => expect(kept()).toHaveLength(1));
    act(() => clearDrafts('usr_1'));
    await waitFor(() => expect(router.state.location.pathname).toBe('/signin'));
    expect(kept()).toEqual([]);
  });
});

describe('when the browser keeps no drafts', () => {
  async function unkept() {
    const state = serveDocument();
    const page = open();
    await source();
    const full = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    onTestFinished(() => full.mockRestore());
    return { state, ...page };
  }

  test('says so', async () => {
    await unkept();
    await change();
    expect(await screen.findByText(t('web.document.draftLost'))).toBeInTheDocument();
  });

  test('Sign out asks first', async () => {
    const out = serveSignOut();
    const { user, router } = await unkept();
    await change();
    await user.click(
      (await pressSignOut(user)).getByRole('button', { name: t('web.common.cancel') }),
    );
    expect(out).not.toHaveBeenCalled();
    expect((await source()).value).toContain('Second');
    await user.click(
      (await pressSignOut(user)).getByRole('button', { name: t('web.account.signOut') }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/signin'));
    expect(out).toHaveBeenCalledOnce();
  });

  test.each(['a request of the page', 'the check of who is signed in'])(
    'a session that ends keeps the editor open: %s',
    async (what) => {
      const { queryClient, router } = await unkept();
      await change();
      const ended = () => apiError(401, 'unauthorized', 'Sign in to continue.');
      server.use(http.get(`${API}/me`, ended), http.get(`${API}/artifacts/art_1`, ended));
      const queryKey = what === 'a request of the page' ? qk.artifact('art_1') : qk.me;
      await act(() => queryClient.invalidateQueries({ queryKey }));
      await act(() => delay(50));
      expect(router.state.location.pathname).toBe(EDIT);
      expect((await source()).value).toContain('Second');
    },
  );
});

test('with a draft kept, a session that ends goes to sign in, and back to the draft', async () => {
  serveDocument();
  const { queryClient, router } = open();
  await change();
  server.use(http.get(`${API}/me`, () => apiError(401, 'unauthorized', '')));
  await act(() => queryClient.invalidateQueries({ queryKey: qk.me }));
  await waitFor(() => expect(router.state.location.pathname).toBe('/signin'));
  expect(kept()).toEqual([TEXT.replace('First', 'Second')]);
});

test('when another person signs in, the text stays with the first, and the editor starts anew', async () => {
  serveDocument();
  const { queryClient } = open();
  await change();
  act(() => queryClient.setQueryData(qk.me, { ...reviewer, id: 'usr_2', name: 'Linh' }));
  await waitFor(async () => expect((await source()).value).toContain('First'));
  expect(kept()).toEqual([TEXT.replace('First', 'Second')]);
  expect(kept('usr_2')).toEqual([]);
  expect(save()).toBeDisabled();
});

describe('what changes while the editor is open', () => {
  test('a version that is not Markdown: the text stays, and cannot be saved', async () => {
    const state = serveDocument();
    open();
    const field = await change();
    publishNewer(state);
    server.use(
      http.get(`${API}/artifacts/art_1`, () =>
        HttpResponse.json({ ...state.artifact, kind: 'html' }),
      ),
    );
    announce();
    expect(
      await screen.findByText(t('web.document.blocked', { reason: t('web.document.notMarkdown') })),
    ).toBeInTheDocument();
    expect(field).toBeInTheDocument();
    expect(field.value).toContain('Second');
    expect(save()).toBeDisabled();
    for (const key of ['load', 'saveOver']) {
      const name = t(`web.document.newer.${key}`, { number: 4 });
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    fireEvent.keyDown(field, { key: 's', ctrlKey: true });
    expect(state.saves).toEqual([]);
  });

  test('the right to publish is lost, and comes back', async () => {
    serveDocument();
    let role = 'editor';
    server.use(http.get(`${API}/projects/prj_2`, () => HttpResponse.json({ ...launchSite, role })));
    const { queryClient } = open({ config: { visibility: 'personal' } });
    const field = await change();
    const blocked = t('web.document.blocked', { reason: t('web.document.noAccess') });
    role = 'viewer';
    await act(() => queryClient.invalidateQueries({ queryKey: qk.project('prj_2') }));
    expect(await screen.findByText(blocked)).toBeInTheDocument();
    expect(field).toBeInTheDocument();
    expect(save()).toBeDisabled();
    role = 'editor';
    await act(() => queryClient.invalidateQueries({ queryKey: qk.project('prj_2') }));
    await waitFor(() => expect(screen.queryByText(blocked)).toBeNull());
    expect(save()).toBeEnabled();
  });
});

describe('a draft of a document that can no longer be edited', () => {
  test.each([
    ['not Markdown', () => serveReview()],
    [
      'deleted',
      () => {
        serveDocument();
        server.use(http.get(`${API}/artifacts/art_1`, () => apiError(410, 'gone', 'Deleted.')));
      },
    ],
    [
      'refused by the server',
      () => {
        serveDocument();
        server.use(
          http.get(`${API}/artifacts/art_1/versions/:n/document`, () =>
            apiError(400, 'bad_request', 'Not text.'),
          ),
        );
      },
    ],
  ])('%s: its text is shown to copy, and can be thrown away', async (_name, serve) => {
    serve();
    draft(3, 'Kept\n');
    const { user } = open();
    const field = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: /v3/ });
    expect(field.value).toBe('Kept\n');
    expect(field).toHaveAttribute('readonly');
    await user.click(button('web.common.copy'));
    expect(await window.navigator.clipboard.readText()).toBe('Kept\n');
    await user.click(button('web.document.draft.discard'));
    expect(kept()).toEqual([]);
    expect(field).not.toBeInTheDocument();
  });
});

describe('leaving', () => {
  test('asks with unsaved changes, keeps them as a draft, and can be called off', async () => {
    serveDocument();
    const { user, router } = open();
    await change();
    act(() => void router.navigate('/'));
    let dialog = await screen.findByRole('alertdialog', { name: t('web.document.leave.title') });
    await user.click(within(dialog).getByRole('button', { name: t('web.common.cancel') }));
    expect(router.state.location.pathname).toBe(EDIT);
    expect((await source()).value).toContain('Second');

    act(() => void router.navigate('/a/art_1'));
    dialog = await screen.findByRole('alertdialog', { name: t('web.document.leave.title') });
    await user.click(within(dialog).getByRole('button', { name: t('web.document.leave.confirm') }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/a/art_1'));
    expect(kept()).toEqual([TEXT.replace('First', 'Second')]);
  });

  test('closing the tab asks only with unsaved changes', async () => {
    serveDocument();
    open();
    await source();
    const close = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    expect(close()).toBe(false);
    await change();
    expect(close()).toBe(true);
    expect(kept()).toEqual([TEXT.replace('First', 'Second')]);
  });

  test('Cancel goes back at once, or asks before it discards changes', async () => {
    serveDocument();
    const { user, router } = open();
    await change();
    await user.click(button('web.common.cancel'));
    const dialog = await screen.findByRole('alertdialog', {
      name: t('web.document.discard.title'),
    });
    await user.click(
      within(dialog).getByRole('button', { name: t('web.document.discard.confirm') }),
    );
    await waitFor(() => expect(router.state.location.pathname).toBe('/a/art_1'));
    expect(kept()).toEqual([]);
  });
});

describe('size', () => {
  const limited = { limits: { ...fx.config().limits, max_inline_bytes: 100 } };

  test('over what can be saved, it is not opened', async () => {
    serveDocument('a'.repeat(101));
    open({ config: limited });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      t('web.document.tooLargeToOpen', { size: '101 bytes', max: '100 bytes' }),
    );
    expect(screen.getByRole('link', { name: t('web.document.backToReview') })).toHaveAttribute(
      'href',
      '/a/art_1',
    );
  });

  test('typing past it says so and holds Save back', async () => {
    serveDocument();
    open({ config: limited });
    await change('First', 'x'.repeat(100));
    expect(await screen.findByRole('alert')).toHaveTextContent('100 bytes');
    expect(save()).toBeDisabled();
    await change('x'.repeat(100), 'y');
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(save()).toBeEnabled();
  });
});

describe('a document that cannot be opened', () => {
  const answer = (respond: () => Response) =>
    server.use(http.get(`${API}/artifacts/art_1/versions/:n/document`, respond));

  test('refused by the server: its words, and a way back', async () => {
    serveDocument();
    answer(() => apiError(400, 'bad_request', 'It is 6 MB.', { reason: 'too_large' }));
    open();
    expect(await screen.findByRole('alert')).toHaveTextContent('It is 6 MB.');
    expect(screen.getByRole('link', { name: t('web.document.backToReview') })).toBeInTheDocument();
  });

  test('a busy server is asked again twice before the page says so, with Retry', async () => {
    serveDocument();
    let reads = 0;
    let busy = true;
    server.use(
      http.get(`${API}/artifacts/art_1/versions/:n/document`, () => {
        reads++;
        if (busy) {
          return apiError(429, 'rate_limited', 'Busy: read_file', { retry_after_seconds: 0.01 });
        }
        return undefined;
      }),
    );
    const { user } = open();
    expect(await screen.findByRole('alert')).toHaveTextContent(t('web.document.busy'));
    expect(reads).toBe(3);
    busy = false;
    await user.click(screen.getByRole('button', { name: t('web.common.retry') }));
    expect(await source()).toBeInTheDocument();
  });

  test('a viewer is told, and the document is not asked for', async () => {
    const state = serveDocument();
    server.use(
      http.get(`${API}/projects/prj_2`, () => HttpResponse.json({ ...launchSite, role: 'viewer' })),
    );
    open({ config: { visibility: 'personal' } });
    expect(await screen.findByRole('alert')).toHaveTextContent(t('web.document.noAccess'));
    expect(state.requests.some((request) => request.includes('/document'))).toBe(false);
  });
});

describe('the way in', () => {
  const link = () => screen.queryByRole('link', { name: t('web.document.edit') });
  const ready = () => screen.findByRole('heading', { name: 'Pricing' });

  test('Edit on the review page opens the editor', async () => {
    serveDocument();
    const { user, router } = open({ path: '/a/art_1' });
    await ready();
    await user.click(await screen.findByRole('link', { name: t('web.document.edit') }));
    expect(router.state.location.pathname).toBe(EDIT);
    expect(await source()).toBeInTheDocument();
  });

  test('not on an older version', async () => {
    serveDocument();
    open({ path: '/a/art_1/v/2' });
    await ready();
    expect(link()).toBeNull();
  });

  test('not on an HTML artifact', async () => {
    serveReview();
    open({ path: '/a/art_1' });
    await ready();
    expect(link()).toBeNull();
  });

  test('not for a viewer', async () => {
    serveDocument();
    server.use(
      http.get(`${API}/projects/prj_2`, () => HttpResponse.json({ ...launchSite, role: 'viewer' })),
    );
    open({ path: '/a/art_1', config: { visibility: 'personal' } });
    await ready();
    await waitFor(() => expect(screen.getByText(launchSite.name)).toBeInTheDocument());
    expect(link()).toBeNull();
  });

  test.each([390, 800])('at %i px wide it is in the menu', async (width) => {
    setViewport(width);
    serveDocument();
    const { user, router } = open({ path: '/a/art_1' });
    await ready();
    expect(link()).toBeNull();
    await user.click(screen.getByRole('button', { name: t('web.review.more') }));
    await user.click(await screen.findByRole('menuitem', { name: t('web.document.edit') }));
    expect(router.state.location.pathname).toBe(EDIT);
  });
});
