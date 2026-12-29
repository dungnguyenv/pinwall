import { screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, test, vi } from 'vitest';
import type { VersionCleanupPreview } from '../../api/dto.ts';
import { fx } from '../../test/fixtures.ts';
import { renderRoute, setViewport } from '../../test/render.tsx';
import { reviewer, serveReview, versionOf } from '../../test/review.ts';
import { API, apiError, server } from '../../test/server.ts';
import { PERSONAL } from '../../test/spaces.ts';

const TIMEOUT = { timeout: 5000 };

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

async function openManageDialog(user: UserEvent): Promise<HTMLElement> {
  await user.click(await screen.findByRole('button', { name: /^Choose version/ }, TIMEOUT));
  const menu = await screen.findByRole('menu', {}, TIMEOUT);
  // Ensure version radio items do not nest interactive buttons inside them.
  for (const item of within(menu).getAllByRole('menuitemradio')) {
    expect(within(item).queryByRole('button')).toBeNull();
  }
  await user.click(within(menu).getByRole('menuitem', { name: 'Manage versions…' }));
  return screen.findByRole('dialog', { name: 'Manage versions' }, TIMEOUT);
}

function makePreview(
  numbers: number[],
  o: { openThreads?: number; activePinnedShares?: number; token?: string } = {},
): VersionCleanupPreview {
  const openThreads = o.openThreads ?? 0;
  const activePinnedShares = o.activePinnedShares ?? 0;
  const sorted = [...numbers].sort((a, b) => b - a);
  return {
    artifact_id: 'art_1',
    current_version_id: 'ver_4',
    current_version_number: 4,
    total_versions: 4,
    targets: sorted.map((n, i) => ({
      id: `ver_${n}`,
      number: n,
      title: `Version ${n}`,
      created_at: 1_700_000_000_000 + n * 1000,
      file_count: 1,
      total_bytes: 1024,
      open_thread_count: i === 0 ? openThreads : 0,
      resolved_thread_count: 0,
      active_pinned_share_count: i === 0 ? activePinnedShares : 0,
      total_pinned_share_count: i === 0 ? activePinnedShares : 0,
      publisher: { id: 'usr_1', name: 'Ada' },
    })),
    protected: [],
    impact: {
      version_count: sorted.length,
      quota_bytes: sorted.length * 1024,
      open_thread_count: openThreads,
      total_thread_count: openThreads,
      active_pinned_share_count: activePinnedShares,
      total_pinned_share_count: activePinnedShares,
    },
    next_cursor: null,
    confirmation_token: o.token ?? 'vc1.tok',
  };
}

test('multi-selects historical versions from the version menu, confirms impact and deletes them', async () => {
  const s = serveReview({ versions: [4, 3, 2, 1] });
  const calls: unknown[] = [];
  server.use(
    http.post(`${API}/artifacts/art_1/versions/cleanup-preview`, async ({ request }) => {
      const body = (await request.json()) as { numbers: number[] };
      return HttpResponse.json(
        makePreview(body.numbers, { openThreads: 2, activePinnedShares: 1 }),
      );
    }),
    http.post(`${API}/artifacts/art_1/versions/bulk-delete`, async ({ request }) => {
      const body = (await request.json()) as { numbers: number[] };
      calls.push(body);
      for (const n of body.numbers) s.remove(n);
      return HttpResponse.json({
        deleted_numbers: [...body.numbers].sort((a, b) => b - a),
        deleted_count: body.numbers.length,
        quota_bytes_freed: body.numbers.length * 1024,
        open_thread_count: 2,
        active_pinned_share_count: 1,
      });
    }),
  );

  const { user } = renderRoute('/a/art_1');
  const dialog = await openManageDialog(user);

  // Current version v4 is disabled; historical v2 and v1 can be selected without opening them first.
  const v4Box = within(dialog).getByRole('checkbox', { name: /v4/i });
  expect(v4Box).toBeDisabled();

  await user.click(within(dialog).getByRole('checkbox', { name: /v2/i }));
  await user.click(within(dialog).getByRole('checkbox', { name: /v1/i }));
  await user.click(within(dialog).getByRole('button', { name: 'Review deletion (2)' }));

  // Confirmation step shows version numbers, open comments and pinned shares warnings.
  await screen.findByText(/v2, v1/, {}, TIMEOUT);
  expect(within(dialog).getByText(/2 open comments/i)).toBeInTheDocument();
  expect(within(dialog).getByText(/1 active pinned share link/i)).toBeInTheDocument();

  // Delete button stays disabled until explicit confirmation checkbox is checked.
  const confirmBtn = within(dialog).getByRole('button', { name: 'Delete 2 versions' });
  expect(confirmBtn).toBeDisabled();

  await user.click(
    within(dialog).getByRole('checkbox', {
      name: /delete these versions along with their open comments and pinned share links/i,
    }),
  );
  expect(confirmBtn).toBeEnabled();

  await user.click(confirmBtn);
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument(), TIMEOUT);

  expect(calls).toEqual([
    {
      numbers: [2, 1],
      allow_open_comments: true,
      allow_pinned_shares: true,
      confirmation_token: 'vc1.tok',
    },
  ]);
  expect(s.versions.map((v) => v.number)).toEqual([4, 3]);
});

test('cancelling closes without deleting, and stale 409 shows retry in dialog', async () => {
  serveReview({ versions: [3, 2, 1] });
  let deleted = false;
  let attempt = 0;
  server.use(
    http.post(`${API}/artifacts/art_1/versions/cleanup-preview`, async ({ request }) => {
      const body = (await request.json()) as { numbers: number[] };
      attempt += 1;
      return HttpResponse.json(makePreview(body.numbers, { token: `vc1.tok${attempt}` }));
    }),
    http.post(`${API}/artifacts/art_1/versions/bulk-delete`, async ({ request }) => {
      const body = (await request.json()) as { confirmation_token: string };
      if (body.confirmation_token === 'vc1.tok1') {
        return apiError(409, 'conflict', 'The artifact changed since this preview.');
      }
      deleted = true;
      return HttpResponse.json({
        deleted_numbers: [1],
        deleted_count: 1,
        quota_bytes_freed: 1024,
        open_thread_count: 0,
        active_pinned_share_count: 0,
      });
    }),
  );

  const { user } = renderRoute('/a/art_1');
  const dialog = await openManageDialog(user);

  await user.click(within(dialog).getByRole('checkbox', { name: /v1/i }));
  await user.click(within(dialog).getByRole('button', { name: 'Review deletion (1)' }));
  await within(dialog).findByRole('button', { name: 'Delete 1 version' }, TIMEOUT);

  // First execute hits 409 stale conflict.
  await user.click(within(dialog).getByRole('button', { name: 'Delete 1 version' }));
  await within(dialog).findByText(
    'The versions or their impact changed. Refresh the preview before deleting.',
    {},
    TIMEOUT,
  );
  expect(within(dialog).getByRole('button', { name: 'Delete 1 version' })).toBeDisabled();
  expect(deleted).toBe(false);

  // Clicking Refresh preview fetches a fresh confirmation token; then cancel closes safely.
  await user.click(within(dialog).getByRole('button', { name: 'Refresh preview' }));
  await waitFor(() => expect(attempt).toBe(2), TIMEOUT);
  await waitFor(
    () => expect(within(dialog).getByRole('button', { name: 'Delete 1 version' })).toBeEnabled(),
    TIMEOUT,
  );
  await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument(), TIMEOUT);
  expect(deleted).toBe(false);
});

test('loads more pages in the dialog, enforces personal editor per-version rights, and works on phone viewport', async () => {
  setViewport(390);
  const editor = fx.me({ id: 'usr_editor', name: 'Editor', role: 'member' });
  serveReview({ versions: [3, 2, 1] });
  server.use(
    http.get(`${API}/projects/prj_2`, () =>
      HttpResponse.json(fx.project({ id: 'prj_2', name: 'Launch site', role: 'editor' })),
    ),
    http.get(`${API}/artifacts/art_1`, () =>
      HttpResponse.json(
        fx.artifact({
          id: 'art_1',
          project_id: 'prj_2',
          can_manage: false,
          current_version: { ...versionOf(3), is_current: true, created_by: 'usr_owner' },
        }),
      ),
    ),
    http.get(`${API}/artifacts/art_1/versions`, ({ request }) => {
      const cursor = new URL(request.url).searchParams.get('cursor');
      if (!cursor) {
        return HttpResponse.json({
          items: [
            { ...versionOf(3), is_current: true, created_by: 'usr_owner' },
            { ...versionOf(2), is_current: false, created_by: 'usr_editor' },
          ],
          next_cursor: 'page2',
        });
      }
      return HttpResponse.json({
        items: [{ ...versionOf(1), is_current: false, created_by: 'usr_owner' }],
        next_cursor: null,
      });
    }),
  );

  const { user } = renderRoute('/a/art_1', { config: PERSONAL, me: editor });
  const dialog = await openManageDialog(user);

  // Editor can select v2 (their own), cannot select v3 (current).
  expect(within(dialog).getByRole('checkbox', { name: /v2/i })).toBeEnabled();
  expect(within(dialog).getByRole('checkbox', { name: /v3/i })).toBeDisabled();

  // Load more brings in v1 (published by owner), which must be disabled for editor.
  await user.click(within(dialog).getByRole('button', { name: 'Load more' }));
  const v1Box = await within(dialog).findByRole('checkbox', { name: /v1/i }, TIMEOUT);
  expect(v1Box).toBeDisabled();
});

test('selects only the loaded historical versions and clears the selection', async () => {
  serveReview({ versions: [5, 4, 2, 1], versionPage: 3 });
  const { user } = renderRoute('/a/art_1');
  const dialog = within(await openManageDialog(user));
  await user.click(dialog.getByRole('button', { name: 'Select all loaded (2)' }));
  expect(dialog.getByRole('checkbox', { name: /v4/i })).toBeChecked();
  expect(dialog.getByRole('checkbox', { name: /v2/i })).toBeChecked();
  await user.click(dialog.getByRole('button', { name: 'Load more' }));
  expect(await dialog.findByRole('checkbox', { name: /v1/i }, TIMEOUT)).not.toBeChecked();
  await user.click(dialog.getByRole('button', { name: 'Clear selection' }));
  expect(dialog.getByRole('button', { name: 'Review deletion (0)' })).toBeDisabled();
});

test('selects all at the limit, then fills from the oldest loaded versions after paging', async () => {
  serveReview({ versions: Array.from({ length: 102 }, (_, i) => i + 1), versionPage: 101 });
  const { user } = renderRoute('/a/art_1');
  const dialog = within(await openManageDialog(user));
  await user.click(dialog.getByRole('button', { name: 'Select all loaded (100)' }));
  expect(dialog.getByRole('button', { name: 'Review deletion (100)' })).toBeEnabled();
  await user.click(dialog.getByRole('button', { name: 'Load more' }));
  const oldestRow = (await dialog.findByText('v1', {}, TIMEOUT)).closest('li');
  const oldest = within(oldestRow as HTMLElement).getByRole('checkbox');
  expect(oldest).toBeDisabled();
  expect(dialog.getByRole('button', { name: 'Selection limit reached' })).toBeDisabled();
  await user.click(dialog.getByRole('button', { name: 'Clear selection' }));
  const newest = within(dialog.getByText('v101').closest('li') as HTMLElement).getByRole(
    'checkbox',
  );
  await user.click(dialog.getByRole('button', { name: 'Select oldest 100' }));
  expect(oldest).toBeChecked();
  expect(newest).not.toBeChecked();
  expect(dialog.getByRole('button', { name: 'Review deletion (100)' })).toBeEnabled();

  await user.click(dialog.getByRole('button', { name: 'Clear selection' }));
  await user.click(newest);
  await user.click(oldest);
  await user.click(dialog.getByRole('button', { name: 'Add oldest (98)' }));
  expect(newest).toBeChecked();
  expect(oldest).toBeChecked();
  expect(
    within(dialog.getByText('v100').closest('li') as HTMLElement).getByRole('checkbox'),
  ).not.toBeChecked();
  expect(dialog.getByRole('button', { name: 'Review deletion (100)' })).toBeEnabled();
});

test('hides the manager for a team member who cannot delete even when more pages exist', async () => {
  serveReview({ versions: [3, 2, 1], versionPage: 2 });
  const { user } = renderRoute('/a/art_1', { me: fx.me({ id: 'usr_other', role: 'member' }) });
  await user.click(await screen.findByRole('button', { name: /^Choose version/ }, TIMEOUT));
  const menu = within(await screen.findByRole('menu', {}, TIMEOUT));
  await menu.findByRole('menuitemradio', { name: /^v2/ }, TIMEOUT);
  expect(menu.queryByRole('menuitem', { name: 'Manage versions…' })).toBeNull();
});

test('hides manage versions entry for viewers without delete rights', async () => {
  serveReview({ versions: [2, 1] });
  server.use(
    http.get(`${API}/projects/prj_2`, () =>
      HttpResponse.json(fx.project({ id: 'prj_2', name: 'Launch site', role: 'viewer' })),
    ),
  );

  const { user } = renderRoute('/a/art_1', { config: PERSONAL, me: reviewer });
  await user.click(await screen.findByRole('button', { name: /^Choose version/ }, TIMEOUT));
  const menu = await screen.findByRole('menu', {}, TIMEOUT);
  expect(within(menu).queryByRole('menuitem', { name: 'Manage versions…' })).toBeNull();
});

test('navigates back to the latest version when the currently viewed historical version is deleted', async () => {
  const s = serveReview({ versions: [3, 2, 1] });
  server.use(
    http.post(`${API}/artifacts/art_1/versions/cleanup-preview`, async ({ request }) => {
      const body = (await request.json()) as { numbers: number[] };
      return HttpResponse.json(makePreview(body.numbers));
    }),
    http.post(`${API}/artifacts/art_1/versions/bulk-delete`, async ({ request }) => {
      const body = (await request.json()) as { numbers: number[] };
      for (const n of body.numbers) s.remove(n);
      return HttpResponse.json({
        deleted_numbers: body.numbers,
        deleted_count: body.numbers.length,
        quota_bytes_freed: 1024,
        open_thread_count: 0,
        active_pinned_share_count: 0,
      });
    }),
  );

  const { user, router } = renderRoute('/a/art_1/v/2');
  const dialog = await openManageDialog(user);
  await user.click(within(dialog).getByRole('checkbox', { name: /v2/i }));
  await user.click(within(dialog).getByRole('button', { name: 'Review deletion (1)' }));
  await user.click(
    await within(dialog).findByRole('button', { name: 'Delete 1 version' }, TIMEOUT),
  );
  await waitFor(() => expect(router.state.location.pathname).toBe('/a/art_1'), TIMEOUT);
});

test.each([
  ['a storage limit', { bytes: 1_000_000, artifacts: null }],
  ['no storage limit', { bytes: null, artifacts: null }],
  ['no quota at all', undefined],
])('with %s, the confirmation shows the size of the selected versions', async (_name, limits) => {
  serveReview({ versions: [3, 2, 1] });
  server.use(
    http.post(`${API}/artifacts/art_1/versions/cleanup-preview`, () =>
      HttpResponse.json(makePreview([2, 1])),
    ),
  );
  const { user } = renderRoute('/a/art_1', { me: { ...reviewer, limits } });
  const dialog = await openManageDialog(user);
  await user.click(within(dialog).getByRole('checkbox', { name: /v2/i }));
  await user.click(within(dialog).getByRole('checkbox', { name: /v1/i }));
  await user.click(within(dialog).getByRole('button', { name: 'Review deletion (2)' }));
  expect(
    await within(dialog).findByText('Total size of these versions: 2 kB.', {}, TIMEOUT),
  ).toBeVisible();
});
