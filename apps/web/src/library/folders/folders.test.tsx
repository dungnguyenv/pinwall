import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { delay, HttpResponse, http } from 'msw';
import { afterEach, expect, test } from 'vitest';
import type { ArtifactSummary, Folder, Project, UpdateArtifactRequest } from '../../api/dto.ts';
import i18n from '../../i18n.ts';
import { fakeDrop, file } from '../../test/fake-entries.ts';
import { fx } from '../../test/fixtures.ts';
import { artifactLink, serveArtifacts, serveFolders, serveSidebar } from '../../test/library.ts';
import { formParts } from '../../test/multipart.ts';
import { renderRoute } from '../../test/render.tsx';
import { launchSite, reviewer, serveReview } from '../../test/review.ts';
import { API, apiError, server } from '../../test/server.ts';
import { fxShared, PERSONAL } from '../../test/spaces.ts';

const t = (key: string, o: Record<string, unknown> = {}) => i18n.t(key, o);
const TIMEOUT = { timeout: 5000 };
const me = fx.me({ id: 'usr_1' });

afterEach(() => localStorage.clear());

const designDocs = fx.folder({ id: 'fld_1', project_id: 'prj_2', name: 'Design docs' });
const sprint = fx.folder({ id: 'fld_2', project_id: 'prj_2', name: 'Sprint 2', artifact_count: 3 });

/**
 * Serves `project` with `folders` (which the folder routes change) and its
 * artifacts: those in a folder for `folder_id=fld_…`, `top` for `none`.
 * Records every folder write and artifact list query.
 */
function serveProjectWithFolders(
  project: Project,
  o: { folders?: Folder[]; top?: ArtifactSummary[]; inFolder?: ArtifactSummary[] } = {},
) {
  const state = {
    folders: o.folders ?? [designDocs],
    writes: [] as string[],
    bodies: [] as unknown[],
  };
  serveSidebar({ projects: [project] });
  serveFolders(() => ({ [project.id]: state.folders }));
  const lists = serveArtifacts((params) =>
    HttpResponse.json(
      fx.page(params.get('folder_id') === 'none' ? (o.top ?? []) : (o.inFolder ?? [])),
    ),
  );
  server.use(
    http.get(`${API}/projects/${project.id}`, () => HttpResponse.json(project)),
    http.post(`${API}/projects/${project.id}/folders`, async ({ request }) => {
      const body = (await request.json()) as { name: string };
      state.writes.push(`POST ${body.name}`);
      if (state.folders.some((f) => f.name.toLowerCase() === body.name.toLowerCase())) {
        return apiError(409, 'conflict', 'This project already has a folder with this name.', {
          field: 'name',
        });
      }
      const made = fx.folder({ id: 'fld_new', project_id: project.id, name: body.name });
      state.folders = [...state.folders, made];
      return HttpResponse.json(made, { status: 201 });
    }),
    http.patch(`${API}/folders/:id`, async ({ params, request }) => {
      const body = (await request.json()) as { name: string };
      state.writes.push(`PATCH ${params.id} ${body.name}`);
      state.folders = state.folders.map((f) =>
        f.id === params.id ? { ...f, name: body.name } : f,
      );
      return HttpResponse.json(state.folders.find((f) => f.id === params.id));
    }),
    http.delete(`${API}/folders/:id`, ({ params }) => {
      state.writes.push(`DELETE ${params.id}`);
      state.folders = state.folders.filter((f) => f.id !== params.id);
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return { state, lists };
}

const pricing = fx.artifact({ id: 'art_1', name: 'Pricing', project_id: 'prj_2' });

test('the project page shows its folders first, then the artifacts at its top', async () => {
  const { lists } = serveProjectWithFolders(launchSite, {
    folders: [designDocs, sprint],
    top: [pricing],
  });
  const { user } = renderRoute('/projects/prj_2', { me });

  const folders = await screen.findByRole('list', { name: 'Folders' }, TIMEOUT);
  const links = within(folders).getAllByRole('link');
  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    '/projects/prj_2/folders/fld_1',
    '/projects/prj_2/folders/fld_2',
  ]);
  expect(links[0]).toHaveAccessibleName('Design docs 0 artifacts');
  expect(links[1]).toHaveAccessibleName('Sprint 2 3 artifacts');
  const artifacts = screen.getByRole('list', { name: 'Artifacts' });
  expect(within(artifacts).getByRole('link', { name: artifactLink('Pricing') })).toBeVisible();
  expect(lists).toEqual(['?project_id=prj_2&folder_id=none&limit=48']);

  // The list view shows them as rows, still before the artifacts.
  await user.click(screen.getByRole('radio', { name: 'List' }));
  expect(within(screen.getByRole('list', { name: 'Folders' })).getAllByRole('link')).toHaveLength(
    2,
  );
});

test('a project with only folders shows no empty state at its top', async () => {
  serveProjectWithFolders(launchSite, { folders: [designDocs] });
  renderRoute('/projects/prj_2', { me });
  await screen.findByRole('list', { name: 'Folders' }, TIMEOUT);
  expect(screen.queryByText(t('web.project.emptyTitle'))).not.toBeInTheDocument();
  expect(screen.queryByRole('list', { name: 'Artifacts' })).not.toBeInTheDocument();
});

test('a new folder needs a name without a slash, once per project', async () => {
  const { state } = serveProjectWithFolders(launchSite);
  const { user } = renderRoute('/projects/prj_2', { me });
  await user.click(await screen.findByRole('button', { name: 'New folder' }, TIMEOUT));
  const dialog = await screen.findByRole('dialog', { name: 'New folder' });
  const name = within(dialog).getByRole('textbox', { name: 'Name' });
  const create = within(dialog).getByRole('button', { name: 'Create folder' });

  await user.click(create);
  expect(within(dialog).getByRole('alert')).toHaveTextContent(t('web.folder.nameRequired'));
  await user.type(name, 'a/b');
  await user.click(create);
  expect(within(dialog).getByRole('alert')).toHaveTextContent(t('web.folder.nameSlash'));
  expect(state.writes).toEqual([]);

  await user.clear(name);
  await user.type(name, 'design DOCS');
  await user.click(create);
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(t('web.folder.nameTaken'));
  expect(name).toHaveFocus();

  await user.clear(name);
  await user.type(name, '  Ảnh  ');
  await user.click(create);
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  expect(state.writes).toEqual(['POST design DOCS', 'POST Ảnh']);
  expect(await screen.findByText(t('web.folder.created', { name: 'Ảnh' }))).toBeInTheDocument();
  const folders = screen.getByRole('list', { name: 'Folders' });
  expect(await within(folders).findByRole('link', { name: /^Ảnh/ })).toBeVisible();
});

test('a viewer sees the folders but no folder controls', async () => {
  const shared = fxShared('viewer', { id: 'prj_2', name: 'Launch site' });
  serveProjectWithFolders(shared, { inFolder: [pricing] });
  const { user } = renderRoute('/projects/prj_2', { me, config: PERSONAL });
  const folders = await screen.findByRole('list', { name: 'Folders' }, TIMEOUT);
  expect(screen.queryByRole('button', { name: 'New folder' })).not.toBeInTheDocument();

  await user.click(within(folders).getByRole('link', { name: /^Design docs/ }));
  expect(await screen.findByRole('heading', { level: 1, name: 'Design docs' })).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Folder options' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Upload' })).not.toBeInTheDocument();
});

test('the folder page shows where it is, its artifacts, and renames the folder', async () => {
  const { state, lists } = serveProjectWithFolders(launchSite, {
    folders: [{ ...designDocs, artifact_count: 1 }],
    inFolder: [pricing],
  });
  const { user } = renderRoute('/projects/prj_2/folders/fld_1', { me });

  expect(
    await screen.findByRole('heading', { level: 1, name: 'Design docs' }, TIMEOUT),
  ).toBeVisible();
  const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
  expect(within(breadcrumb).getByRole('link', { name: 'Launch site' })).toHaveAttribute(
    'href',
    '/projects/prj_2',
  );
  expect(within(breadcrumb).getByText('Design docs')).toHaveAttribute('aria-current', 'page');
  expect(screen.getByText('1 artifact · in Launch site')).toBeVisible();
  expect(
    within(screen.getByRole('list', { name: 'Artifacts' })).getByRole('link', {
      name: artifactLink('Pricing'),
    }),
  ).toBeVisible();
  expect(lists).toEqual(['?project_id=prj_2&folder_id=fld_1&limit=48']);
  await waitFor(() => expect(document.title).toBe('Design docs · Pinwall'));

  await user.click(screen.getByRole('button', { name: 'Folder options' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Rename' }));
  const dialog = await screen.findByRole('dialog', { name: 'Rename folder' });
  const name = within(dialog).getByRole('textbox', { name: 'Name' });
  expect(name).toHaveValue('Design docs');
  await user.clear(name);
  await user.type(name, 'Thiết kế');
  await user.click(within(dialog).getByRole('button', { name: 'Save' }));
  expect(await screen.findByRole('heading', { level: 1, name: 'Thiết kế' }, TIMEOUT)).toBeVisible();
  expect(state.writes).toEqual(['PATCH fld_1 Thiết kế']);
});

test('deleting a folder says what moves, then goes to the project', async () => {
  const { state } = serveProjectWithFolders(launchSite, {
    folders: [{ ...designDocs, artifact_count: 2 }],
  });
  const { user, router } = renderRoute('/projects/prj_2/folders/fld_1', { me });
  await screen.findByRole('heading', { level: 1, name: 'Design docs' }, TIMEOUT);

  await user.click(screen.getByRole('button', { name: 'Folder options' }));
  await user.click(await screen.findByRole('menuitem', { name: 'Delete folder' }));
  const dialog = await screen.findByRole('alertdialog', { name: 'Delete “Design docs”?' });
  expect(dialog).toHaveTextContent(
    'Its 2 artifacts move to the top of Launch site. No artifact is deleted.',
  );
  await user.click(within(dialog).getByRole('button', { name: 'Delete folder' }));

  await waitFor(() => expect(router.state.location.pathname).toBe('/projects/prj_2'));
  expect(state.writes).toEqual(['DELETE fld_1']);
  expect(
    await screen.findByText(t('web.folder.deleted', { name: 'Design docs' })),
  ).toBeInTheDocument();
});

test('a folder that is not there says so and leads back to the project', async () => {
  serveProjectWithFolders(launchSite);
  renderRoute('/projects/prj_2/folders/fld_gone', { me });
  expect(
    await screen.findByRole('heading', { level: 1, name: t('web.folder.unavailable') }, TIMEOUT),
  ).toBeVisible();
  expect(screen.getByRole('link', { name: 'Go to Launch site' })).toHaveAttribute(
    'href',
    '/projects/prj_2',
  );
});

test('files dropped on a folder page are published into that folder', async () => {
  serveProjectWithFolders(launchSite);
  const targets: string[] = [];
  server.use(
    http.post(`${API}/publish/upload`, async ({ request }) => {
      const parts = await formParts(request);
      targets.push(parts.find(([name]) => name === 'target')?.[1] ?? '');
      return HttpResponse.json(
        {
          artifact_id: 'art_1',
          version_id: 'ver_1',
          version_number: 1,
          kind: 'html',
          entry_path: 'index.html',
          file_count: 1,
          total_bytes: 10,
          review_url: 'http://localhost:3000/a/art_1',
          raw_url: 'http://localhost:3000/a/art_1/v/1/raw',
          warnings: [],
        },
        { status: 201 },
      );
    }),
    http.get(`${API}/artifacts/art_1`, () => HttpResponse.json(pricing)),
  );
  const { queryClient } = renderRoute('/projects/prj_2/folders/fld_1', { me });
  expect(await screen.findByText(t('web.folder.emptyTitle'), {}, TIMEOUT)).toBeVisible();

  const dt = fakeDrop([file('index.html')]);
  fireEvent.dragEnter(document.body, { dataTransfer: dt });
  fireEvent.dragOver(document.body, { dataTransfer: dt });
  fireEvent.drop(document.body, { dataTransfer: dt });

  expect(await screen.findByText('Published “Pricing” v1', {}, TIMEOUT)).toBeInTheDocument();
  // By id, so a rename meanwhile does not send the files to a new folder of the old name.
  expect(targets).toEqual(['{"project_id":"prj_2","folder_id":"fld_1"}']);
  // The publish refreshes the project, its folders and lists. Those requests end here, while
  // their handlers are still in place, rather than land in the next test without one.
  await waitFor(() => expect(queryClient.isFetching()).toBe(0), TIMEOUT);
});

test.each(['Grid', 'List'])(
  'All artifacts in the %s view says which folder an artifact is in',
  async (view) => {
    serveSidebar({ projects: [launchSite] });
    serveArtifacts(() =>
      HttpResponse.json(
        fx.page([
          { ...pricing, folder: { id: 'fld_1', name: 'Design docs' } },
          fx.artifact({ id: 'art_2', name: 'Roadmap', project_id: 'prj_2' }),
        ]),
      ),
    );
    const { user } = renderRoute('/', { me });
    await user.click(await screen.findByRole('radio', { name: view }, TIMEOUT));
    const list = screen.getByRole('list', { name: /artifacts/i });
    expect(within(list).getByRole('link', { name: artifactLink('Pricing') })).toHaveTextContent(
      'Launch site / Design docs v1',
    );
    expect(within(list).getByRole('link', { name: artifactLink('Roadmap') })).toHaveTextContent(
      'Launch site v1',
    );
  },
);

/** The accessible text of a menu item: its label, without the icon and the key hint. */
const labelOf = (item: HTMLElement) =>
  item.querySelector('span:not([aria-hidden])')?.textContent ?? item.textContent;

async function openMoveDialog(user: UserEvent): Promise<HTMLElement> {
  await user.click(await screen.findByRole('button', { name: 'More actions' }, TIMEOUT));
  const menu = await screen.findByRole('menu', {}, TIMEOUT);
  const item = within(menu)
    .getAllByRole('menuitem')
    .find((i) => labelOf(i) === 'Move…');
  if (!item) throw new Error('No Move… in the menu');
  await user.click(item);
  return screen.findByRole('dialog', { name: 'Move artifact' }, TIMEOUT);
}

test('the review menu moves an artifact into a folder and back to the top', async () => {
  const s = serveReview();
  serveFolders(() => ({ prj_2: [designDocs, sprint] }));
  const patches: UpdateArtifactRequest[] = [];
  server.use(
    http.patch(`${API}/artifacts/art_1`, async ({ request }) => {
      const body = (await request.json()) as UpdateArtifactRequest;
      patches.push(body);
      const folder = [designDocs, sprint].find((f) => f.id === body.folder_id);
      s.artifact = { ...s.artifact, folder: folder ? { id: folder.id, name: folder.name } : null };
      return HttpResponse.json(s.artifact);
    }),
  );
  const { user } = renderRoute('/a/art_1', { me: reviewer });
  await screen.findByTitle('Pricing, v3', {}, TIMEOUT);

  let dialog = await openMoveDialog(user);
  expect(dialog).toHaveTextContent('Choose where “Pricing” goes. It is in Launch site now.');
  // There is no other project to choose.
  expect(within(dialog).queryByRole('combobox')).not.toBeInTheDocument();
  const choices = within(dialog).getAllByRole('radio');
  expect(choices.map((radio) => radio.closest('label')?.textContent)).toEqual([
    'Top of the project',
    'Design docs',
    'Sprint 2',
  ]);
  expect(within(dialog).getByRole('radio', { name: 'Top of the project' })).toBeChecked();
  await user.click(within(dialog).getByRole('radio', { name: 'Sprint 2' }));
  await user.click(within(dialog).getByRole('button', { name: 'Move' }));
  expect(await screen.findByText('Moved to “Sprint 2”', {}, TIMEOUT)).toBeInTheDocument();
  expect(patches).toEqual([{ folder_id: 'fld_2' }]);

  // The top bar says where it is now.
  const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
  expect(await within(breadcrumb).findByRole('link', { name: 'Sprint 2' })).toHaveAttribute(
    'href',
    '/projects/prj_2/folders/fld_2',
  );

  dialog = await openMoveDialog(user);
  expect(within(dialog).getByRole('radio', { name: 'Sprint 2' })).toBeChecked();
  await user.click(within(dialog).getByRole('radio', { name: 'Top of the project' }));
  await user.click(within(dialog).getByRole('button', { name: 'Move' }));
  expect(
    await screen.findByText('Moved to the top of Launch site', {}, TIMEOUT),
  ).toBeInTheDocument();
  expect(patches).toEqual([{ folder_id: 'fld_2' }, { folder_id: null }]);
  await waitFor(() =>
    expect(within(breadcrumb).queryByRole('link', { name: 'Sprint 2' })).not.toBeInTheDocument(),
  );
});

test.each([
  ['editor', true, true],
  ['editor', false, false],
  ['viewer', false, false],
] as const)(
  'in personal mode, an %s with can_manage %s is offered the move: %s',
  async (role, canManage, offered) => {
    const s = serveReview();
    const project = fxShared(role, { id: 'prj_2', name: 'Launch site' });
    server.use(http.get(`${API}/projects/prj_2`, () => HttpResponse.json(project)));
    s.artifact = { ...s.artifact, can_manage: canManage };
    const { user } = renderRoute('/a/art_1', { me: reviewer, config: PERSONAL });
    await screen.findByTitle('Pricing, v3', {}, TIMEOUT);
    // The role is known once the project is read: the breadcrumb then links to it.
    const breadcrumb = await screen.findByRole('navigation', { name: 'Breadcrumb' }, TIMEOUT);
    await within(breadcrumb).findByRole('link', { name: 'Launch site' }, TIMEOUT);
    await user.click(screen.getByRole('button', { name: 'More actions' }));
    const menu = await screen.findByRole('menu', {}, TIMEOUT);
    expect(within(menu).getAllByRole('menuitem').map(labelOf).includes('Move…')).toBe(offered);
  },
);

/** Serves the review of Pricing, in Launch site, and the projects around it. */
function serveMove(current: Project, others: Project[], folders: Record<string, Folder[]>) {
  const s = serveReview();
  s.artifact = { ...s.artifact, can_manage: true };
  const projects = [current, ...others];
  serveFolders(() => folders);
  const patches: UpdateArtifactRequest[] = [];
  // Once it moved, what refreshes takes a while, as over a real network: the dialog must last.
  const slow = () => (patches.length > 0 ? delay(150) : undefined);
  server.use(
    http.get(`${API}/projects`, async () => {
      await slow();
      return HttpResponse.json(fx.page(projects));
    }),
    http.get(`${API}/projects/:id`, async ({ params }) => {
      await slow();
      const project = projects.find((p) => p.id === params.id);
      return project ? HttpResponse.json(project) : apiError(404, 'not_found', 'No such project.');
    }),
    http.patch(`${API}/artifacts/art_1`, async ({ request }) => {
      const body = (await request.json()) as UpdateArtifactRequest;
      patches.push(body);
      const project_id = body.project_id ?? s.artifact.project_id;
      const folder = (folders[project_id] ?? []).find((f) => f.id === body.folder_id);
      s.artifact = {
        ...s.artifact,
        project_id,
        folder: folder ? { id: folder.id, name: folder.name } : null,
      };
      return HttpResponse.json(s.artifact);
    }),
  );
  return { s, patches };
}

async function chooseProject(user: UserEvent, dialog: HTMLElement, name: string) {
  await user.click(await within(dialog).findByRole('combobox', { name: 'Project' }, TIMEOUT));
  await user.click(await screen.findByRole('option', { name }, TIMEOUT));
}

const quixx = fx.project({ id: 'prj_3', name: 'Quixx' });
const plans = fx.folder({ id: 'fld_3', project_id: 'prj_3', name: 'Plans' });

test('the review menu moves an artifact to another project, at the top or in a folder', async () => {
  const { s, patches } = serveMove(launchSite, [quixx], { prj_2: [designDocs], prj_3: [plans] });
  s.artifact = { ...s.artifact, folder: { id: 'fld_1', name: 'Design docs' } };
  const { user } = renderRoute('/a/art_1', { me: reviewer });
  await screen.findByTitle('Pricing, v3', {}, TIMEOUT);

  let dialog = await openMoveDialog(user);
  expect(await within(dialog).findByRole('radio', { name: 'Design docs' })).toBeChecked();
  await chooseProject(user, dialog, 'Quixx');
  // The folders are the chosen project's, and it starts at the top of it.
  expect(await within(dialog).findByRole('radio', { name: 'Plans' }, TIMEOUT)).not.toBeChecked();
  expect(within(dialog).queryByRole('radio', { name: 'Design docs' })).not.toBeInTheDocument();
  expect(within(dialog).getByRole('radio', { name: 'Top of the project' })).toBeChecked();
  expect(dialog).toHaveTextContent('Who can see it follows Quixx.');
  // Back to its own project: where it is.
  await chooseProject(user, dialog, 'Launch site');
  expect(await within(dialog).findByRole('radio', { name: 'Design docs' }, TIMEOUT)).toBeChecked();
  expect(dialog).not.toHaveTextContent('Who can see it follows');

  await chooseProject(user, dialog, 'Quixx');
  await within(dialog).findByRole('radio', { name: 'Plans' }, TIMEOUT);
  await user.click(within(dialog).getByRole('button', { name: 'Move' }));
  expect(await screen.findByText('Moved to the top of Quixx', {}, TIMEOUT)).toBeInTheDocument();
  expect(patches).toEqual([{ project_id: 'prj_3', folder_id: null }]);
  const breadcrumb = screen.getByRole('navigation', { name: 'Breadcrumb' });
  expect(await within(breadcrumb).findByRole('link', { name: 'Quixx' }, TIMEOUT)).toBeVisible();

  s.artifact = { ...s.artifact, project_id: 'prj_3' };
  dialog = await openMoveDialog(user);
  await chooseProject(user, dialog, 'Launch site');
  await user.click(await within(dialog).findByRole('radio', { name: 'Design docs' }, TIMEOUT));
  await user.click(within(dialog).getByRole('button', { name: 'Move' }));
  expect(
    await screen.findByText('Moved to “Design docs” in Launch site', {}, TIMEOUT),
  ).toBeInTheDocument();
  expect(patches[1]).toEqual({ project_id: 'prj_2', folder_id: 'fld_1' });
});

test('in personal mode, only projects of the same owner one may publish in are offered', async () => {
  const current = fxShared('editor', { id: 'prj_2', name: 'Launch site' });
  const { patches } = serveMove(
    current,
    [
      fxShared('editor', { id: 'prj_3', name: 'Quixx' }),
      fxShared('viewer', { id: 'prj_4', name: 'Only viewed' }),
      fx.project({
        id: 'prj_5',
        name: 'My own',
        role: 'owner',
        owner: { id: reviewer.id, name: reviewer.name },
      }),
    ],
    {},
  );
  const { user } = renderRoute('/a/art_1', { me: reviewer, config: PERSONAL });
  await screen.findByTitle('Pricing, v3', {}, TIMEOUT);
  const breadcrumb = await screen.findByRole('navigation', { name: 'Breadcrumb' }, TIMEOUT);
  await within(breadcrumb).findByRole('link', { name: 'Launch site' }, TIMEOUT);

  const dialog = await openMoveDialog(user);
  await user.click(await within(dialog).findByRole('combobox', { name: 'Project' }, TIMEOUT));
  expect((await screen.findAllByRole('option')).map((o) => o.textContent)).toEqual([
    'Launch site',
    'Quixx',
  ]);
  await user.click(screen.getByRole('option', { name: 'Quixx' }));
  await within(dialog).findByRole('radio', { name: 'Top of the project' }, TIMEOUT);
  await user.click(within(dialog).getByRole('button', { name: 'Move' }));
  // The role in the new project is known at once, so the menu and its toast stay.
  expect(await screen.findByText('Moved to the top of Quixx', {}, TIMEOUT)).toBeInTheDocument();
  expect(patches).toEqual([{ project_id: 'prj_3', folder_id: null }]);
  await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
});
