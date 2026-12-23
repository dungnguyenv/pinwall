import { screen, waitFor, within } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, test } from 'vitest';
import type { ArtifactSummary } from '../../api/dto.ts';
import i18n from '../../i18n.ts';
import { fx } from '../../test/fixtures.ts';
import {
  artifactLink,
  serveArtifacts,
  serveFolders,
  serveSidebar,
  serveTags,
  tagCounts,
} from '../../test/library.ts';
import { renderRoute, setViewport } from '../../test/render.tsx';
import { API, server } from '../../test/server.ts';

const t = (key: string, o: Record<string, unknown> = {}) => i18n.t(key, o);

const TIMEOUT = { timeout: 5000 };
const me = fx.me({ id: 'usr_1' });
const launchSite = fx.project({ id: 'prj_2', name: 'Launch site' });

afterEach(() => localStorage.clear());

const pricing = fx.artifact({
  id: 'art_1',
  name: 'Pricing',
  project_id: 'prj_2',
  tags: ['beta', 'design', 'review', 'đồ án'],
});
const roadmap = fx.artifact({ id: 'art_2', name: 'Roadmap', project_id: 'prj_2', tags: ['ux'] });
const notes = fx.artifact({ id: 'art_3', name: 'Notes', project_id: 'prj_2' });

test('cards and rows show the first three tags, then how many more', async () => {
  serveSidebar({ projects: [launchSite] });
  serveArtifacts(() => HttpResponse.json(fx.page([pricing, roadmap, notes])));
  const { user } = renderRoute('/', { me });

  for (const view of ['Grid', 'List'] as const) {
    if (view === 'List') await user.click(await screen.findByRole('radio', { name: 'List' }));
    const card = await screen.findByRole('link', { name: artifactLink('Pricing') }, TIMEOUT);
    for (const tag of ['beta', 'design', 'review']) {
      expect(within(card).getByText(tag), `${tag} in ${view}`).toBeVisible();
    }
    expect(within(card).getByText('+1')).toBeVisible();
    expect(within(card).queryByText('đồ án')).not.toBeInTheDocument();
    // Every tag is in the link's name and in the title over the chips.
    expect(card).toHaveAccessibleName(/ Tags: beta, design, review, đồ án$/);
    expect(within(card).getByTitle('beta, design, review, đồ án')).toBeInTheDocument();

    const one = screen.getByRole('link', { name: artifactLink('Roadmap') });
    expect(within(one).getByText('ux')).toBeVisible();
    expect(within(one).queryByText(/^\+/)).not.toBeInTheDocument();
    // Without tags, nothing.
    const none = screen.getByRole('link', { name: artifactLink('Notes') });
    expect(none).not.toHaveAccessibleName(/Tags/);
  }
});

/** The tag filter's row, once it shows. */
const filterRow = () => screen.findByRole('radiogroup', { name: 'Filter by tag' }, TIMEOUT);

/** The names of the row's choices, in order. */
const choices = (row: HTMLElement) =>
  within(row)
    .getAllByRole('radio')
    .map((radio) => radio.getAttribute('aria-label') ?? radio.textContent);

/** Serves `items` from `GET /artifacts`, those with the tag asked for when there is one. */
function serveByTag(items: ArtifactSummary[]): string[] {
  return serveArtifacts((params) => {
    const tag = params.get('tag');
    return HttpResponse.json(fx.page(tag ? items.filter((a) => a.tags.includes(tag)) : items));
  });
}

test('All artifacts filters by a tag of the row; the address keeps it', async () => {
  serveSidebar({ projects: [launchSite] });
  const tagRequests = serveTags(() => tagCounts(['ux', 2], ['beta', 1]));
  const lists = serveByTag([{ ...pricing, tags: ['beta', 'ux'] }, roadmap, notes]);
  const { user, router } = renderRoute('/', { me });

  const row = await filterRow();
  expect(choices(row)).toEqual(['All', 'ux (2)', 'beta (1)']);
  expect(within(row).getByRole('radio', { name: 'All' })).toBeChecked();
  expect(tagRequests).toEqual(['']);
  await screen.findByRole('link', { name: artifactLink('Notes') }, TIMEOUT);

  await user.click(within(row).getByRole('radio', { name: 'ux (2)' }));
  await waitFor(() => expect(router.state.location.search).toBe('?tag=ux'));
  expect(within(row).getByRole('radio', { name: 'ux (2)' })).toBeChecked();
  await waitFor(() =>
    expect(screen.queryByRole('link', { name: artifactLink('Notes') })).not.toBeInTheDocument(),
  );
  const list = screen.getByRole('list', { name: 'Artifacts tagged “ux”' });
  expect(within(list).getAllByRole('link')).toHaveLength(2);
  expect(lists).toContain('?tag=ux&limit=48');

  // Choosing it again clears it.
  await user.click(within(row).getByRole('radio', { name: 'ux (2)' }));
  await waitFor(() => expect(router.state.location.search).toBe(''));
  expect(within(row).getByRole('radio', { name: 'All' })).toBeChecked();
  expect(await screen.findByRole('link', { name: artifactLink('Notes') })).toBeVisible();

  // So does All; and Back brings the last filter back.
  await user.click(within(row).getByRole('radio', { name: 'beta (1)' }));
  await waitFor(() => expect(router.state.location.search).toBe('?tag=beta'));
  await user.click(within(row).getByRole('radio', { name: 'All' }));
  await waitFor(() => expect(router.state.location.search).toBe(''));
  await router.navigate(-1);
  await waitFor(() => expect(router.state.location.search).toBe('?tag=beta'));
  await waitFor(() => expect(within(row).getByRole('radio', { name: 'beta (1)' })).toBeChecked());
  expect(
    within(await screen.findByRole('list', { name: 'Artifacts tagged “beta”' })).getAllByRole(
      'link',
    ),
  ).toHaveLength(1);
});

test('without tags there is no row', async () => {
  serveSidebar({ projects: [launchSite] });
  serveTags(() => []);
  serveByTag([notes]);
  renderRoute('/', { me });
  await screen.findByRole('link', { name: artifactLink('Notes') }, TIMEOUT);
  expect(screen.queryByRole('radiogroup', { name: 'Filter by tag' })).not.toBeInTheDocument();
});

test('a tag in the address that nothing has shows the empty state, with a way out', async () => {
  serveSidebar({ projects: [launchSite] });
  serveTags(() => tagCounts(['ux', 1]));
  serveByTag([roadmap, notes]);
  const { user, router } = renderRoute('/?tag=%20Gone%20', { me });

  // As stored: trimmed and lower case. Chosen, though no artifact has it.
  const row = await filterRow();
  expect(choices(row)).toEqual(['All', 'gone', 'ux (1)']);
  expect(within(row).getByRole('radio', { name: 'gone' })).toBeChecked();
  expect(
    await screen.findByText(t('web.tags.emptyTitle', { tag: 'gone' }), {}, TIMEOUT),
  ).toBeVisible();
  await user.click(screen.getByRole('button', { name: t('web.tags.clear') }));
  await waitFor(() => expect(router.state.location.search).toBe(''));
  expect(await screen.findByRole('link', { name: artifactLink('Notes') })).toBeVisible();
});

test('a tag longer than any tag can be lists nothing, without asking', async () => {
  serveSidebar({ projects: [launchSite] });
  serveTags(() => tagCounts(['ux', 1]));
  const lists = serveByTag([roadmap, notes]);
  renderRoute(`/?tag=${'x'.repeat(41)}`, { me });
  expect(
    await screen.findByText(t('web.tags.emptyTitle', { tag: 'x'.repeat(41) }), {}, TIMEOUT),
  ).toBeVisible();
  expect(lists).toEqual([]);
});

const designDocs = fx.folder({ id: 'fld_1', project_id: 'prj_2', name: 'Design docs' });

test('on the project page a tag lists the whole project, folders hidden, places shown', async () => {
  serveSidebar({ projects: [launchSite] });
  server.use(http.get(`${API}/projects/prj_2`, () => HttpResponse.json(launchSite)));
  serveFolders(() => ({ prj_2: [{ ...designDocs, artifact_count: 1 }] }));
  const tagRequests = serveTags(() => tagCounts(['ux', 2]));
  const inFolder = { ...pricing, tags: ['ux'], folder: { id: 'fld_1', name: 'Design docs' } };
  const top = { ...roadmap, tags: ['ux'] };
  const lists = serveArtifacts((params) =>
    HttpResponse.json(
      fx.page(
        params.get('tag') === 'ux'
          ? [inFolder, top]
          : params.get('folder_id') === 'none'
            ? [top, notes]
            : [],
      ),
    ),
  );
  const { user, router } = renderRoute('/projects/prj_2', { me });

  const row = await filterRow();
  expect(screen.getByRole('list', { name: 'Folders' })).toBeVisible();
  expect(tagRequests).toEqual(['?project_id=prj_2']);
  await user.click(within(row).getByRole('radio', { name: 'ux (2)' }));
  await waitFor(() => expect(router.state.location.search).toBe('?tag=ux'));

  const list = await screen.findByRole('list', { name: 'Artifacts tagged “ux”' }, TIMEOUT);
  expect(screen.queryByRole('list', { name: 'Folders' })).not.toBeInTheDocument();
  expect(lists).toContain('?project_id=prj_2&tag=ux&limit=48');
  // Each card says where it sits: in a folder, or at the top of the project.
  expect(within(list).getByRole('link', { name: artifactLink('Pricing') })).toHaveTextContent(
    'Launch site / Design docs v1',
  );
  expect(within(list).getByRole('link', { name: artifactLink('Roadmap') })).toHaveTextContent(
    'Launch site v1',
  );

  // Clearing it brings the folders back.
  await user.click(within(row).getByRole('radio', { name: 'All' }));
  expect(await screen.findByRole('list', { name: 'Folders' }, TIMEOUT)).toBeVisible();
});

test('the folder page filters within its folder', async () => {
  serveSidebar({ projects: [launchSite] });
  server.use(http.get(`${API}/projects/prj_2`, () => HttpResponse.json(launchSite)));
  serveFolders(() => ({ prj_2: [{ ...designDocs, artifact_count: 2 }] }));
  const tagRequests = serveTags(() => tagCounts(['ux', 1]));
  const lists = serveArtifacts(() => HttpResponse.json(fx.page([{ ...pricing, tags: ['ux'] }])));
  const { user } = renderRoute('/projects/prj_2/folders/fld_1?tag=ux', { me });

  const row = await filterRow();
  expect(within(row).getByRole('radio', { name: 'ux (1)' })).toBeChecked();
  expect(tagRequests).toEqual(['?project_id=prj_2&folder_id=fld_1']);
  expect(await screen.findByRole('list', { name: 'Artifacts tagged “ux”' }, TIMEOUT)).toBeVisible();
  expect(lists).toEqual(['?project_id=prj_2&folder_id=fld_1&tag=ux&limit=48']);
  await user.click(within(row).getByRole('radio', { name: 'All' }));
  await waitFor(() => expect(lists.at(-1)).toBe('?project_id=prj_2&folder_id=fld_1&limit=48'));
});

test('many tags: a phone scrolls the row, a wider screen shows twelve until asked', async () => {
  const many = Array.from({ length: 20 }, (_, i): [string, number] => [
    `tag ${String(i).padStart(2, '0')}`,
    20 - i,
  ]);
  serveSidebar({ projects: [launchSite] });
  serveTags(() => tagCounts(...many));
  serveByTag([notes]);

  const { user } = renderRoute('/?tag=tag%2015', { me });
  let row = await filterRow();
  // All, the first twelve, and the chosen one past them.
  expect(choices(row)).toHaveLength(14);
  expect(within(row).getByRole('radio', { name: 'tag 15 (5)' })).toBeChecked();
  await user.click(screen.getByRole('button', { name: t('web.tags.showAll', { count: 20 }) }));
  expect(choices(row)).toHaveLength(21);
  await user.click(screen.getByRole('button', { name: t('web.tags.showFewer') }));
  expect(choices(row)).toHaveLength(14);

  setViewport(390);
  row = await filterRow();
  expect(choices(row)).toHaveLength(21);
  expect(screen.queryByRole('button', { name: t('web.tags.showFewer') })).not.toBeInTheDocument();
});
