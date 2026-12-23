import { PERSONAL_STORAGE_USER_HEADER } from '@pinwall/shared';
import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { expect, test } from 'vitest';
import type { UserPersonalStorageSummary } from '../../api/dto.ts';
import { serveSidebar } from '../../test/library.ts';
import { renderRoute } from '../../test/render.tsx';
import { API, server } from '../../test/server.ts';

const TIMEOUT = { timeout: 5000 };

test('shows total personal storage usage, redacts inaccessible artifacts, revokes access and clears own data after confirmation', async () => {
  let summary: UserPersonalStorageSummary = {
    total_bytes: 3072,
    max_total_bytes: 100 * 1024 * 1024,
    total_keys: 4,
    artifact_count: 2,
    items: [
      {
        artifact_id: 'art_1',
        artifact_name: 'Interactive Quiz',
        project_id: 'prj_1',
        project_name: 'Coursework',
        accessible: true,
        entry_count: 3,
        used_bytes: 2048,
        max_bytes: 5 * 1024 * 1024,
        updated_at: 1_700_000_000_000,
        granted_version_id: 'ver_2',
        granted_version_number: 2,
        current_version_id: 'ver_2',
        current_version_number: 2,
        granted_for_current: true,
      },
      {
        artifact_id: 'art_hidden',
        artifact_name: null,
        project_id: null,
        project_name: null,
        accessible: false,
        entry_count: 1,
        used_bytes: 1024,
        max_bytes: 5 * 1024 * 1024,
        updated_at: 1_699_000_000_000,
        granted_version_id: null,
        granted_version_number: null,
        current_version_id: null,
        current_version_number: null,
        granted_for_current: false,
      },
    ],
  };

  let revokedId: string | null = null;
  let clearedId: string | null = null;

  serveSidebar();
  server.use(
    http.get(`${API}/me/personal-storage`, ({ request }) => {
      expect(request.headers.get(PERSONAL_STORAGE_USER_HEADER)).toBe('usr_0000000000000000000a');
      return HttpResponse.json(summary);
    }),
    http.delete(`${API}/artifacts/:id/personal-storage/grant`, ({ params, request }) => {
      expect(request.headers.get(PERSONAL_STORAGE_USER_HEADER)).toBe('usr_0000000000000000000a');
      revokedId = String(params.id);
      summary = {
        ...summary,
        items: summary.items.map((item) =>
          item.artifact_id === revokedId
            ? {
                ...item,
                granted_version_id: null,
                granted_version_number: null,
                granted_for_current: false,
              }
            : item,
        ),
      };
      return new HttpResponse(null, { status: 204 });
    }),
    http.delete(`${API}/artifacts/:id/personal-storage`, ({ params, request }) => {
      expect(request.headers.get(PERSONAL_STORAGE_USER_HEADER)).toBe('usr_0000000000000000000a');
      clearedId = String(params.id);
      summary = {
        ...summary,
        total_bytes: 2048,
        total_keys: 3,
        artifact_count: 1,
        items: summary.items.filter((item) => item.artifact_id !== clearedId),
      };
      return HttpResponse.json({ deleted_keys: 1, freed_bytes: 1024 });
    }),
  );

  const { user } = renderRoute('/settings/storage');

  await screen.findByRole('link', { name: 'Interactive Quiz' }, TIMEOUT);
  expect(screen.getByText('Artifact no longer accessible')).toBeInTheDocument();
  expect(screen.getByText('Allowed (v2)')).toBeInTheDocument();

  // Revoke access on art_1.
  await user.click(screen.getByRole('button', { name: 'Revoke access' }));
  await waitFor(() => expect(revokedId).toBe('art_1'), TIMEOUT);

  // Clear own data on the inaccessible artifact after confirmation.
  const clearButtons = screen.getAllByRole('button', { name: 'Clear my data…' });
  const lastClear = clearButtons[1];
  if (!lastClear) throw new Error('Expected second clear button');
  await user.click(lastClear);

  const dialog = await screen.findByRole('alertdialog', {}, TIMEOUT);
  await user.click(within(dialog).getByRole('button', { name: 'Clear my data' }));
  await waitFor(() => expect(clearedId).toBe('art_hidden'), TIMEOUT);
  await waitFor(
    () => expect(screen.queryByText('Artifact no longer accessible')).not.toBeInTheDocument(),
    TIMEOUT,
  );
});
