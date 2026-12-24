import { cleanup, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, test, vi } from 'vitest';
import type { ArtifactSummary, Folder, Project } from '../api/dto.ts';
import { fx } from '../test/fixtures.ts';
import {
  artifactLink,
  serveArtifacts,
  serveFolders,
  serveSidebar,
  serveTags,
  tagCounts,
} from '../test/library.ts';
import { renderRoute } from '../test/render.tsx';
import { API, server } from '../test/server.ts';
import { fxOwn, fxShared, PERSONAL } from '../test/spaces.ts';
import { artifactOpenModePrefKey, writeArtifactOpenMode } from './open-mode.ts';

const TIMEOUT = { timeout: 5000 };

const me = fx.me({ id: 'usr_1', name: 'Ada', role: 'member' });
const otherMember = fx.me({ id: 'usr_2', name: 'Grace', role: 'member' });
const admin = fx.me({ id: 'usr_9', name: 'Root', role: 'admin' });

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

const labelOf = (item: HTMLElement) =>
  item.querySelector('span:not([aria-hidden])')?.textContent ?? item.textContent;

function stubClipboard(writeText: (text: string) => Promise<void> = () => Promise.resolve()) {
  const spy = vi.fn(writeText);
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: spy },
  });
  return spy;
}

async function openArtifactMenu(user: UserEvent, artifactName: string): Promise<HTMLElement> {
  const trigger = await screen.findByRole(
    'button',
    { name: `More actions for ${artifactName}` },
    TIMEOUT,
  );
  await user.click(trigger);
  return screen.findByRole('menu', {}, TIMEOUT);
}

async function setView(user: UserEvent, view: 'Grid' | 'List') {
  const group = await screen.findByRole('radiogroup', { name: 'View' }, TIMEOUT);
  await user.click(within(group).getByRole('radio', { name: view }));
}

function serveLibrary(o: {
  projects?: Project[];
  artifacts: ArtifactSummary[];
  folders?: Record<string, Folder[]>;
}) {
  const projects = o.projects ?? [fx.project({ id: 'prj_1', name: 'Launch site' })];
  const requests: string[] = [];
  let items = [...o.artifacts];

  server.use(
    http.get(`${API}/projects/:id`, ({ params }) => {
      requests.push(`GET /projects/${String(params.id)}`);
      const found = projects.find((p) => p.id === params.id);
      return found ? HttpResponse.json(found) : new HttpResponse(null, { status: 404 });
    }),
    http.get(`${API}/artifacts/:id`, ({ params }) => {
      const id = String(params.id);
      requests.push(`GET /artifacts/${id}`);
      const found = items.find((item) => item.id === id);
      return found ? HttpResponse.json(found) : new HttpResponse(null, { status: 404 });
    }),
    http.patch(`${API}/artifacts/:id`, async ({ params, request }) => {
      requests.push(`PATCH /artifacts/${String(params.id)}`);
      const body = (await request.json()) as {
        project_id?: string;
        folder_id?: string | null;
        tags?: string[];
      };
      const idx = items.findIndex((item) => item.id === params.id);
      const current = items[idx];
      if (!current) return new HttpResponse(null, { status: 404 });
      const targetProjectId = body.project_id ?? current.project_id;
      const folder =
        body.folder_id === undefined
          ? current.folder
          : body.folder_id === null
            ? null
            : (() => {
                const f = o.folders?.[targetProjectId]?.find((x) => x.id === body.folder_id);
                return f ? { id: f.id, name: f.name } : null;
              })();
      const updated: ArtifactSummary = {
        ...current,
        project_id: targetProjectId,
        folder,
        tags: body.tags ?? current.tags,
      };
      items[idx] = updated;
      return HttpResponse.json(updated);
    }),
    http.delete(`${API}/artifacts/:id`, ({ params }) => {
      requests.push(`DELETE /artifacts/${String(params.id)}`);
      items = items.filter((item) => item.id !== params.id);
      return new HttpResponse(null, { status: 204 });
    }),
  );
  // Register sidebar/folders/tags after generic `:id` routes so `/artifacts/recent` matches first.
  serveSidebar({ projects });
  serveFolders(() => o.folders ?? {});
  serveTags(() => tagCounts(['design', 2]));
  serveArtifacts(() => HttpResponse.json(fx.page(items)));
  return { requests };
}

test('cards and rows separate the semantic link from the menu button, keep accessible names, and never navigate on menu clicks', async () => {
  serveLibrary({
    artifacts: [
      fx.artifact({
        id: 'art_1',
        name: 'Pricing',
        project_id: 'prj_1',
        created_by: me.id,
        open_thread_count: 2,
        share_link_count: 1,
      }),
    ],
  });
  const { user, router } = renderRoute('/', { me });

  for (const view of ['Grid', 'List'] as const) {
    await setView(user, view);
    const link = await screen.findByRole('link', { name: artifactLink('Pricing') }, TIMEOUT);
    const trigger = screen.getByRole('button', { name: 'More actions for Pricing' });

    // Interactive controls are siblings, never nested.
    expect(link.contains(trigger)).toBe(false);
    expect(trigger.contains(link)).toBe(false);
    expect(link).toHaveAttribute('href', '/a/art_1');
    expect(link).toHaveAccessibleName(/^Pricing Launch site v1 · .*HTML 2 comments Shared$/);

    // Opening and dismissing the menu does not trigger card/row navigation.
    const menu = await openArtifactMenu(user, 'Pricing');
    expect(router.state.location.pathname).toBe('/');
    expect(within(menu).getAllByRole('menuitem').map(labelOf)).toEqual([
      'Open standalone',
      'Copy review link',
      'Move…',
      'Edit tags…',
      'Delete artifact…',
    ]);
    expect(within(menu).getAllByRole('separator')).toHaveLength(2);
    expect(within(menu).queryByRole('menuitem', { name: /raw/i })).not.toBeInTheDocument();
    expect(within(menu).queryByRole('menuitem', { name: /share/i })).not.toBeInTheDocument();
    expect(within(menu).queryByRole('menuitem', { name: /storage/i })).not.toBeInTheDocument();

    const standalone = within(menu).getByRole('menuitem', { name: 'Open standalone' });
    expect(standalone).toHaveAttribute('href', '/a/art_1/run');
    expect(standalone).toHaveAttribute('target', '_blank');
    expect(standalone.getAttribute('rel')).toContain('noopener');
    expect(standalone.getAttribute('rel')).toContain('noreferrer');
    expect(within(menu).getByRole('menuitem', { name: 'Delete artifact…' }).className).toContain(
      'text-danger',
    );

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument(), TIMEOUT);
    expect(router.state.location.pathname).toBe('/');
  }
});

test('copy review link copies the latest /a/:id URL without creating a share link', async () => {
  const { requests } = serveLibrary({
    artifacts: [
      fx.artifact({
        id: 'art_1',
        name: 'Pricing',
        current_version: fx.version({ number: 4 }),
      }),
    ],
  });
  const { user, router } = renderRoute('/', { me });
  const writeText = stubClipboard();

  const menu = await openArtifactMenu(user, 'Pricing');
  await user.click(within(menu).getByRole('menuitem', { name: 'Copy review link' }));

  await waitFor(() => expect(writeText).toHaveBeenCalledWith('http://localhost:3000/a/art_1'));
  expect(await screen.findByText('Link copied', {}, TIMEOUT)).toBeInTheDocument();
  expect(router.state.location.pathname).toBe('/');
  expect(requests.filter((r) => r.includes('share'))).toEqual([]);
});

test('move, edit tags, and delete with confirmation stay on the current list and filters', async () => {
  const project = fx.project({ id: 'prj_1', name: 'Launch site' });
  const folder = fx.folder({ id: 'fld_1', project_id: 'prj_1', name: 'Mocks' });
  const { requests } = serveLibrary({
    projects: [project],
    folders: { prj_1: [folder] },
    artifacts: [
      fx.artifact({
        id: 'art_1',
        name: 'Pricing',
        project_id: 'prj_1',
        created_by: me.id,
        tags: ['design'],
      }),
    ],
  });

  const { user, router } = renderRoute('/?tag=design', { me });
  await screen.findByRole('link', { name: artifactLink('Pricing') }, TIMEOUT);

  // Move…
  await user.click(
    within(await openArtifactMenu(user, 'Pricing')).getByRole('menuitem', { name: 'Move…' }),
  );
  const moveDialog = await screen.findByRole('dialog', { name: 'Move artifact' }, TIMEOUT);
  await user.click(await within(moveDialog).findByRole('radio', { name: 'Mocks' }, TIMEOUT));
  await user.click(within(moveDialog).getByRole('button', { name: 'Move' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument(), TIMEOUT);
  expect(requests).toContain('PATCH /artifacts/art_1');
  expect(router.state.location.pathname).toBe('/');
  expect(router.state.location.search).toBe('?tag=design');

  // Edit tags…
  await user.click(
    within(await openArtifactMenu(user, 'Pricing')).getByRole('menuitem', { name: 'Edit tags…' }),
  );
  const tagsDialog = await screen.findByRole('dialog', { name: 'Edit tags' }, TIMEOUT);
  await user.type(within(tagsDialog).getByRole('combobox'), 'billing{Enter}');
  await user.click(within(tagsDialog).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument(), TIMEOUT);
  expect(router.state.location.pathname).toBe('/');
  expect(router.state.location.search).toBe('?tag=design');

  // Delete artifact… asks for confirmation first; cancel does not delete; confirm deletes and stays.
  await user.click(
    within(await openArtifactMenu(user, 'Pricing')).getByRole('menuitem', {
      name: 'Delete artifact…',
    }),
  );
  const confirm = await screen.findByRole('alertdialog', { name: 'Delete “Pricing”?' }, TIMEOUT);
  expect(requests.filter((r) => r.startsWith('DELETE'))).toEqual([]);

  await user.click(within(confirm).getByRole('button', { name: 'Cancel' }));
  await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument(), TIMEOUT);
  expect(requests.filter((r) => r.startsWith('DELETE'))).toEqual([]);
  expect(router.state.location.pathname).toBe('/');

  await user.click(
    within(await openArtifactMenu(user, 'Pricing')).getByRole('menuitem', {
      name: 'Delete artifact…',
    }),
  );
  const confirmAgain = await screen.findByRole(
    'alertdialog',
    { name: 'Delete “Pricing”?' },
    TIMEOUT,
  );
  await user.click(within(confirmAgain).getByRole('button', { name: 'Delete artifact' }));
  await waitFor(() => expect(requests).toContain('DELETE /artifacts/art_1'), TIMEOUT);
  expect(await screen.findByText('“Pricing” was deleted.', {}, TIMEOUT)).toBeInTheDocument();
  expect(router.state.location.pathname).toBe('/');
  expect(router.state.location.search).toBe('?tag=design');
});

test('menu works in project, folder and search pages too', async () => {
  const project = fx.project({ id: 'prj_1', name: 'Launch site' });
  const folder = fx.folder({ id: 'fld_1', project_id: 'prj_1', name: 'Mocks' });
  const artifact = fx.artifact({
    id: 'art_1',
    name: 'Pricing',
    project_id: 'prj_1',
    folder: { id: 'fld_1', name: 'Mocks' },
    created_by: me.id,
  });

  for (const path of ['/projects/prj_1', '/projects/prj_1/folders/fld_1', '/search?q=pricing']) {
    serveLibrary({
      projects: [project],
      folders: { prj_1: [folder] },
      artifacts: [artifact],
    });
    const { user } = renderRoute(path, { me });
    const menu = await openArtifactMenu(user, 'Pricing');
    expect(within(menu).getByRole('menuitem', { name: 'Open standalone' })).toBeInTheDocument();
    expect(within(menu).getByRole('menuitem', { name: 'Copy review link' })).toBeInTheDocument();
    cleanup();
  }
});

test('enforces rights, hides standalone for Markdown, hides empty menus, and does not prefetch per card', async () => {
  const ownProject = fxOwn({ id: 'prj_own', name: 'Mine' });
  const viewerProject = fxShared('viewer', { id: 'prj_view', name: 'Read only' });
  const editorProject = fxShared('editor', { id: 'prj_edit', name: 'Shared edit' });

  const { requests } = serveLibrary({
    projects: [ownProject, viewerProject, editorProject],
    artifacts: [
      fx.artifact({
        id: 'art_view_html',
        name: 'Viewer HTML',
        project_id: 'prj_view',
        kind: 'html',
      }),
      fx.artifact({
        id: 'art_view_md',
        name: 'Viewer MD',
        project_id: 'prj_view',
        kind: 'markdown',
        current_version: fx.version({ entry_path: 'README.md' }),
      }),
      fx.artifact({
        id: 'art_view_empty',
        name: 'Viewer Empty',
        project_id: 'prj_view',
        current_version: null,
      }),
      fx.artifact({
        id: 'art_edit_other',
        name: 'Editor Other',
        project_id: 'prj_edit',
        can_manage: false,
      }),
      fx.artifact({
        id: 'art_edit_mine',
        name: 'Editor Mine',
        project_id: 'prj_edit',
        can_manage: true,
      }),
      fx.artifact({
        id: 'art_own_empty',
        name: 'Owner Empty',
        project_id: 'prj_own',
        current_version: null,
      }),
    ],
  });

  const { user } = renderRoute('/', { me, config: PERSONAL });
  await screen.findByRole('link', { name: artifactLink('Viewer HTML') }, TIMEOUT);

  // Zero per-card project, folder, or artifact detail prefetch requests.
  expect(requests.filter((r) => r.startsWith('GET /projects/'))).toEqual([]);
  expect(requests.filter((r) => r.startsWith('GET /artifacts/'))).toEqual([]);

  // Versionless artifact for viewer has no available actions, so no menu trigger is rendered.
  expect(
    screen.queryByRole('button', { name: 'More actions for Viewer Empty' }),
  ).not.toBeInTheDocument();

  // Viewer HTML: only Open standalone + Copy review link, no separators.
  let menu = await openArtifactMenu(user, 'Viewer HTML');
  expect(within(menu).getAllByRole('menuitem').map(labelOf)).toEqual([
    'Open standalone',
    'Copy review link',
  ]);
  expect(within(menu).queryAllByRole('separator')).toHaveLength(0);
  await user.keyboard('{Escape}');

  // Viewer Markdown: only Copy review link, no standalone, no separators.
  menu = await openArtifactMenu(user, 'Viewer MD');
  expect(within(menu).getAllByRole('menuitem').map(labelOf)).toEqual(['Copy review link']);
  expect(within(menu).queryAllByRole('separator')).toHaveLength(0);
  await user.keyboard('{Escape}');

  // Editor without can_manage cannot move/retag/delete.
  menu = await openArtifactMenu(user, 'Editor Other');
  expect(within(menu).getAllByRole('menuitem').map(labelOf)).toEqual([
    'Open standalone',
    'Copy review link',
  ]);
  await user.keyboard('{Escape}');

  // Editor with can_manage gets all five items across three groups.
  menu = await openArtifactMenu(user, 'Editor Mine');
  expect(within(menu).getAllByRole('menuitem').map(labelOf)).toEqual([
    'Open standalone',
    'Copy review link',
    'Move…',
    'Edit tags…',
    'Delete artifact…',
  ]);
  expect(within(menu).getAllByRole('separator')).toHaveLength(2);
  await user.keyboard('{Escape}');

  // Versionless artifact for owner has no primary group, so no leading separator.
  menu = await openArtifactMenu(user, 'Owner Empty');
  expect(within(menu).getAllByRole('menuitem').map(labelOf)).toEqual([
    'Move…',
    'Edit tags…',
    'Delete artifact…',
  ]);
  expect(within(menu).getAllByRole('separator')).toHaveLength(1);
  await user.keyboard('{Escape}');
  cleanup();

  // Team mode: non-publisher member gets Move + Edit tags but not Delete; admin gets Delete.
  serveLibrary({
    artifacts: [fx.artifact({ id: 'art_t1', name: 'Team Page', created_by: me.id })],
  });
  const nonPub = renderRoute('/', { me: otherMember });
  menu = await openArtifactMenu(nonPub.user, 'Team Page');
  expect(within(menu).getAllByRole('menuitem').map(labelOf)).toEqual([
    'Open standalone',
    'Copy review link',
    'Move…',
    'Edit tags…',
  ]);
  expect(within(menu).getAllByRole('separator')).toHaveLength(1);
  cleanup();

  serveLibrary({
    artifacts: [fx.artifact({ id: 'art_t1', name: 'Team Page', created_by: me.id })],
  });
  const adm = renderRoute('/', { me: admin });
  menu = await openArtifactMenu(adm.user, 'Team Page');
  expect(within(menu).getAllByRole('menuitem').map(labelOf)).toContain('Delete artifact…');
});

test('standalone default swaps the card link and first menu item, stays isolated, and syncs across tabs', async () => {
  writeArtifactOpenMode(me.id, 'art_html', 'standalone');
  writeArtifactOpenMode(me.id, 'art_md', 'standalone');
  serveLibrary({
    artifacts: [
      fx.artifact({ id: 'art_html', name: 'Interactive App', kind: 'html' }),
      fx.artifact({
        id: 'art_md',
        name: 'Design Doc',
        kind: 'markdown',
        current_version: fx.version({ entry_path: 'README.md' }),
      }),
    ],
  });
  const { user } = renderRoute('/', { me });
  const writeText = stubClipboard();

  // HTML artifact with standalone default: card links to /run, menu swaps to Open in review.
  const htmlLink = await screen.findByRole(
    'link',
    { name: artifactLink('Interactive App') },
    TIMEOUT,
  );
  expect(htmlLink).toHaveAttribute('href', '/a/art_html/run');

  let menu = await openArtifactMenu(user, 'Interactive App');
  const openInReview = within(menu).getByRole('menuitem', { name: 'Open in review' });
  expect(openInReview).toHaveAttribute('href', '/a/art_html');
  expect(openInReview).not.toHaveAttribute('target', '_blank');
  expect(within(menu).queryByRole('menuitem', { name: 'Open standalone' })).not.toBeInTheDocument();

  // Copy review link still copies /a/:id.
  await user.click(within(menu).getByRole('menuitem', { name: 'Copy review link' }));
  await waitFor(() => expect(writeText).toHaveBeenCalledWith('http://localhost:3000/a/art_html'));

  // Markdown never links to /run even if localStorage has a stray preference.
  const mdLink = screen.getByRole('link', { name: artifactLink('Design Doc') });
  expect(mdLink).toHaveAttribute('href', '/a/art_md');

  // Another tab switches the preference back to review; focus event updates the list without reload.
  localStorage.setItem(artifactOpenModePrefKey(me.id, 'art_html'), 'review');
  window.dispatchEvent(new Event('focus'));
  await waitFor(() => expect(htmlLink).toHaveAttribute('href', '/a/art_html'));

  menu = await openArtifactMenu(user, 'Interactive App');
  expect(within(menu).getByRole('menuitem', { name: 'Open standalone' })).toHaveAttribute(
    'href',
    '/a/art_html/run',
  );
});

test('keyboard Enter opens the menu and Escape restores focus after closing menu or dialog', async () => {
  serveLibrary({
    artifacts: [fx.artifact({ id: 'art_1', name: 'Pricing', created_by: me.id })],
  });
  const { user, router } = renderRoute('/', { me });
  const trigger = await screen.findByRole('button', { name: 'More actions for Pricing' }, TIMEOUT);

  trigger.focus();
  expect(trigger).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(await screen.findByRole('menu', {}, TIMEOUT)).toBeVisible();

  // Escape closes menu and returns focus to trigger.
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument(), TIMEOUT);
  expect(trigger).toHaveFocus();

  // Opening a dialog from the menu and pressing Escape returns focus to trigger without navigating.
  await user.keyboard('{Enter}');
  const reopened = await screen.findByRole('menu', {}, TIMEOUT);
  await user.click(within(reopened).getByRole('menuitem', { name: 'Edit tags…' }));
  await screen.findByRole('dialog', { name: 'Edit tags' }, TIMEOUT);
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument(), TIMEOUT);
  expect(trigger).toHaveFocus();
  expect(router.state.location.pathname).toBe('/');
});

test('archived project page keeps accurate rights without calling active projects list', async () => {
  const archivedProject = fxOwn({
    id: 'prj_arch',
    name: 'Archived launch',
    archived_at: Date.now() - 10_000,
  });
  const { requests } = serveLibrary({
    projects: [archivedProject],
    artifacts: [
      fx.artifact({
        id: 'art_arch',
        name: 'Old page',
        project_id: 'prj_arch',
        created_by: me.id,
      }),
    ],
  });
  // Active projects list does not include archived projects.
  serveSidebar({ projects: [] });

  const { user } = renderRoute('/projects/prj_arch', { me, config: PERSONAL });
  const menu = await openArtifactMenu(user, 'Old page');
  expect(within(menu).getAllByRole('menuitem').map(labelOf)).toEqual([
    'Open standalone',
    'Copy review link',
    'Move…',
    'Edit tags…',
    'Delete artifact…',
  ]);
  // ProjectPage fetched its own project once; no extra per-card fetches happened.
  expect(requests.filter((r) => r === 'GET /projects/prj_arch')).toHaveLength(1);
});

test('PDF and other single non-HTML files omit Open standalone and stay on review links even when kind is html', async () => {
  writeArtifactOpenMode(me.id, 'art_pdf', 'standalone');
  writeArtifactOpenMode(me.id, 'art_csv', 'standalone');
  writeArtifactOpenMode(me.id, 'art_htm', 'standalone');
  serveLibrary({
    artifacts: [
      fx.artifact({
        id: 'art_pdf',
        name: 'Quarterly Report',
        kind: 'html',
        created_by: me.id,
        current_version: fx.version({ entry_path: 'docs/report.PDF' }),
      }),
      fx.artifact({
        id: 'art_csv',
        name: 'Metrics Export',
        kind: 'html',
        created_by: me.id,
        current_version: fx.version({ entry_path: 'data.csv' }),
      }),
      fx.artifact({
        id: 'art_htm',
        name: 'Legacy Widget',
        kind: 'html',
        created_by: me.id,
        current_version: fx.version({ entry_path: 'widget/INDEX.HTM' }),
      }),
    ],
  });

  const { user } = renderRoute('/', { me });

  const pdfLink = await screen.findByRole(
    'link',
    { name: artifactLink('Quarterly Report') },
    TIMEOUT,
  );
  expect(pdfLink).toHaveAttribute('href', '/a/art_pdf');
  let menu = await openArtifactMenu(user, 'Quarterly Report');
  expect(within(menu).getAllByRole('menuitem').map(labelOf)).toEqual([
    'Copy review link',
    'Move…',
    'Edit tags…',
    'Delete artifact…',
  ]);
  await user.keyboard('{Escape}');

  const csvLink = screen.getByRole('link', { name: artifactLink('Metrics Export') });
  expect(csvLink).toHaveAttribute('href', '/a/art_csv');
  menu = await openArtifactMenu(user, 'Metrics Export');
  expect(within(menu).getAllByRole('menuitem').map(labelOf)).toEqual([
    'Copy review link',
    'Move…',
    'Edit tags…',
    'Delete artifact…',
  ]);
  await user.keyboard('{Escape}');

  // Uppercase .HTM is a real HTML entry, so standalone default applies and menu swaps to Open in review.
  const htmLink = screen.getByRole('link', { name: artifactLink('Legacy Widget') });
  expect(htmLink).toHaveAttribute('href', '/a/art_htm/run');
  menu = await openArtifactMenu(user, 'Legacy Widget');
  expect(within(menu).getByRole('menuitem', { name: 'Open in review' })).toHaveAttribute(
    'href',
    '/a/art_htm',
  );
});
