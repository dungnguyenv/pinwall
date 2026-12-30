import { screen, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { beforeEach, expect, test } from 'vitest';
import { serveSidebar } from '../../test/library.ts';
import { renderRoute } from '../../test/render.tsx';
import { API, server } from '../../test/server.ts';

beforeEach(() => serveSidebar());

const settingsNav = () => screen.findByRole('navigation', { name: 'Settings sections' });

test('the link shows only when the admin set up MCP tools', async () => {
  renderRoute('/settings/profile');
  expect(
    within(await settingsNav()).queryByRole('link', { name: 'Connected pages' }),
  ).not.toBeInTheDocument();
});

test('lists approvals, revokes one, and names a page that is gone without its name', async () => {
  let items = [
    {
      artifact_id: 'art_1',
      artifact_name: 'Sprint board',
      publishers: ['usr_1'],
      capabilities: ['mcp:Linear/list_issues', 'mcp:Linear/get_issue'],
      created_at: Date.UTC(2026, 11, 1),
    },
    {
      artifact_id: 'art_2',
      artifact_name: null,
      publishers: ['usr_2'],
      capabilities: ['mcp:GitHub/list_pulls'],
      created_at: Date.UTC(2026, 11, 2),
    },
  ];
  const deleted: string[] = [];
  server.use(
    http.get(`${API}/me/grants`, () => HttpResponse.json({ items })),
    http.delete(`${API}/me/grants/:id`, ({ params }) => {
      deleted.push(String(params.id));
      items = items.filter((item) => item.artifact_id !== params.id);
      return new HttpResponse(null, { status: 204 });
    }),
  );
  const { user } = renderRoute('/settings/connected-pages', { config: { mcp_tools: true } });
  expect(
    within(await settingsNav()).getByRole('link', { name: 'Connected pages' }),
  ).toBeInTheDocument();
  const list = await screen.findByRole('list', { name: 'Connected pages' });
  expect(within(list).getByText('Sprint board')).toBeInTheDocument();
  expect(within(list).getByText('Linear: list_issues, Linear: get_issue')).toBeInTheDocument();
  expect(within(list).getByText('A page you can no longer open')).toBeInTheDocument();

  await user.click(within(list).getByRole('button', { name: 'Revoke Sprint board' }));
  const dialog = within(await screen.findByRole('alertdialog', { name: 'Revoke this page?' }));
  await user.click(dialog.getByRole('button', { name: 'Revoke' }));
  expect(await screen.findByText('Revoked.')).toBeInTheDocument();
  expect(deleted).toEqual(['art_1']);
  expect(within(list).queryByText('Sprint board')).not.toBeInTheDocument();
});
