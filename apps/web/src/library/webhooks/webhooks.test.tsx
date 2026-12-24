import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { UserEvent } from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { expect, test } from 'vitest';
import { ProjectWebhook, type PublicConfig } from '../../api/dto.ts';
import i18n from '../../i18n.ts';
import { fx } from '../../test/fixtures.ts';
import { serveArtifacts, serveSidebar } from '../../test/library.ts';
import { renderRoute } from '../../test/render.tsx';
import { API, apiError, server } from '../../test/server.ts';
import type { Call } from '../../test/settings.ts';
import { fxOwn, fxShared, PERSONAL } from '../../test/spaces.ts';
import { newDraft, readDraft } from './request-draft.ts';

const t = (key: string, o: Record<string, unknown> = {}) => i18n.t(key, o);
const w = (key: string, o: Record<string, unknown> = {}) => t(`web.projectWebhooks.${key}`, o);
const ON: Partial<PublicConfig> = { ...PERSONAL, project_webhooks: true };
const URL_1 = 'https://agent.example.com/run';

const fxWebhook = (o: Partial<ProjectWebhook> = {}) =>
  ProjectWebhook.parse({
    name: 'wh-0123456789abcdefghjk',
    title: 'My agent',
    method: 'POST',
    host: 'agent.example.com',
    available: true,
    created_at: 1,
    updated_at: 1,
    ...o,
  });

/** Serves the project page of `project` and its webhooks; `refuse` answers every save. */
function serve(
  webhooks: ProjectWebhook[] = [],
  { project = fxOwn({ id: 'prj_1', name: 'Launch' }), refuse = null as Response | null } = {},
): Call[] {
  let items = webhooks;
  const calls: Call[] = [];
  const base = `${API}/projects/prj_1/webhooks`;
  const record = async (request: Request) => {
    const text = await request.text();
    const path = new URL(request.url).pathname.replace(/^.*\/webhooks/, '');
    calls.push({ method: request.method, path, body: text ? JSON.parse(text) : undefined });
  };
  serveSidebar({ projects: [project] });
  serveArtifacts(() => HttpResponse.json(fx.page([])));
  server.use(
    http.get(`${API}/projects/prj_1`, () => HttpResponse.json(project)),
    http.get(base, () => HttpResponse.json({ items })),
    http.post(base, async ({ request }) => {
      await record(request);
      if (refuse) return refuse.clone();
      const made = fxWebhook({ name: 'wh-new', title: 'Added' });
      items = [...items, made];
      return HttpResponse.json(made, { status: 201 });
    }),
    http.patch(`${base}/:name`, async ({ request, params }) => {
      await record(request);
      if (refuse) return refuse.clone();
      items = items.map((item) => (item.name === params.name ? { ...item, title: 'Saved' } : item));
      return HttpResponse.json(items.find((item) => item.name === params.name));
    }),
    http.delete(`${base}/:name`, async ({ request, params }) => {
      await record(request);
      items = items.filter((item) => item.name !== params.name);
      return new HttpResponse(null, { status: 204 });
    }),
  );
  return calls;
}

const openMenu = async (user: UserEvent) =>
  user.click(await screen.findByRole('button', { name: t('web.project.menu') }));

async function openWebhooks(user: UserEvent): Promise<HTMLElement> {
  await openMenu(user);
  await user.click(await screen.findByRole('menuitem', { name: w('menu') }));
  return screen.findByRole('dialog', { name: w('title', { project: 'Launch' }) });
}

async function openForm(user: UserEvent): Promise<HTMLElement> {
  const dialog = await openWebhooks(user);
  await user.click(await within(dialog).findByRole('button', { name: w('add') }));
  return screen.findByRole('dialog', { name: w('addTitle') });
}

const box = (dialog: HTMLElement, name: string) => within(dialog).getByRole('textbox', { name });
/** By the start of its name, which ends in "optional". */
const isBody = (name: string) => name.startsWith(w('body'));
const bodyBox = (dialog: HTMLElement) => within(dialog).getByRole('textbox', { name: isBody });
const save = (user: UserEvent, dialog: HTMLElement) =>
  user.click(within(dialog).getByRole('button', { name: t('web.common.save') }));

test('the menu has Webhooks for the owner, where the admin allows it', async () => {
  serve();
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  await openMenu(user);
  expect(await screen.findByRole('menuitem', { name: w('menu') })).toBeInTheDocument();

  cleanup();
  serve();
  const off = renderRoute('/projects/prj_1', { config: PERSONAL });
  await openMenu(off.user);
  expect(
    await screen.findByRole('menuitem', { name: t('web.project.rename') }),
  ).toBeInTheDocument();
  expect(screen.queryByRole('menuitem', { name: w('menu') })).not.toBeInTheDocument();

  cleanup();
  serve([], { project: fxShared('editor', { id: 'prj_1', name: 'Launch' }) });
  renderRoute('/projects/prj_1', { config: ON });
  await screen.findByRole('heading', { level: 1, name: 'Launch' });
  await screen.findByRole('button', { name: t('web.members.button') });
  expect(screen.queryByRole('button', { name: t('web.project.menu') })).not.toBeInTheDocument();
});

test('the list shows title, method and host, and says when one is not available', async () => {
  serve([fxWebhook(), fxWebhook({ name: 'wh-2', title: 'Old', available: false })]);
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  const dialog = await openWebhooks(user);
  const list = await within(dialog).findByRole('list', { name: w('listLabel') });
  const [first, second] = within(list).getAllByRole('listitem') as HTMLElement[];
  expect(first).toHaveTextContent('My agent');
  expect(first).toHaveTextContent('POST · agent.example.com');
  expect(first).not.toHaveTextContent(w('unavailable'));
  expect(second).toHaveTextContent(w('unavailable'));
});

test('a project with ten cannot get another', async () => {
  serve(Array.from({ length: 10 }, (_, i) => fxWebhook({ name: `wh-${i}` })));
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  const dialog = await openWebhooks(user);
  expect(await within(dialog).findByRole('button', { name: w('add') })).toBeDisabled();
  expect(within(dialog).getByText(w('full', { max: 10 }))).toBeInTheDocument();
});

test('adding sends the title and the request, then shows the list again', async () => {
  const calls = serve();
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  const dialog = await openForm(user);
  await waitFor(() => expect(box(dialog, w('name'))).toHaveFocus());

  await user.type(box(dialog, w('name')), ' My agent ');
  await user.type(box(dialog, w('url')), URL_1);
  await user.click(within(dialog).getByRole('button', { name: w('headerAdd') }));
  const name = box(dialog, w('headerName', { number: 1 }));
  expect(name).toHaveFocus();
  await user.type(name, 'Authorization');
  await user.type(box(dialog, w('headerValue', { number: 1 })), 'Bearer x');
  // A second row left blank does not count.
  await user.click(within(dialog).getByRole('button', { name: w('headerAdd') }));
  await save(user, dialog);

  await waitFor(() =>
    expect(calls).toEqual([
      {
        method: 'POST',
        path: '',
        body: {
          title: 'My agent',
          request: {
            method: 'POST',
            url: URL_1,
            headers: { Authorization: 'Bearer x' },
            body: {
              artifact_id: '{{artifact.id}}',
              artifact_name: '{{artifact.name}}',
              review_url: '{{review_url}}',
              version: '{{version.number}}',
            },
          },
        },
      },
    ]),
  );
  const list = await screen.findByRole('list', { name: w('listLabel') });
  expect(await within(list).findByText('Added')).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('button', { name: w('add') })).toHaveFocus());
});

test('what is wrong shows at its field and nothing is sent', async () => {
  const calls = serve();
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  const dialog = await openForm(user);
  await user.type(box(dialog, w('url')), 'http://agent.example.com');
  await user.click(within(dialog).getByRole('button', { name: w('headerAdd') }));
  await user.type(box(dialog, w('headerValue', { number: 1 })), 'Bearer x');
  fireEvent.change(bodyBox(dialog), { target: { value: '{"a": ' } });
  await save(user, dialog);

  expect(box(dialog, w('name'))).toHaveAccessibleDescription(w('titleRequired'));
  expect(box(dialog, w('name'))).toHaveFocus();
  expect(box(dialog, w('url'))).toHaveAccessibleDescription(w('urlInvalid'));
  expect(box(dialog, w('headerName', { number: 1 }))).toHaveAccessibleDescription(
    w('headerIncomplete'),
  );
  expect(bodyBox(dialog)).toHaveAccessibleDescription(expect.stringContaining(w('bodyInvalid')));
  expect(calls).toEqual([]);
});

test("the server's refusal shows at the part it is about", async () => {
  const message = 'The admin of this Pinwall does not allow webhooks to agent.example.com.';
  serve([], { refuse: apiError(400, 'validation_failed', message, { field: 'url' }) });
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  const dialog = await openForm(user);
  await user.type(box(dialog, w('name')), 'My agent');
  await user.type(box(dialog, w('url')), URL_1);
  await save(user, dialog);
  await waitFor(() => expect(box(dialog, w('url'))).toHaveAccessibleDescription(message));
  expect(box(dialog, w('url'))).toHaveValue(URL_1);
});

test('a refusal about no field shows in the form', async () => {
  serve([], { refuse: apiError(409, 'conflict', 'A project can have 10 webhooks.') });
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  const dialog = await openForm(user);
  await user.type(box(dialog, w('name')), 'My agent');
  await user.type(box(dialog, w('url')), URL_1);
  await save(user, dialog);
  expect(await within(dialog).findByRole('alert')).toHaveTextContent(
    'A project can have 10 webhooks.',
  );
});

test('GET has no body', async () => {
  const calls = serve();
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  const dialog = await openForm(user);
  await user.type(box(dialog, w('name')), 'Ping');
  await user.type(box(dialog, w('url')), URL_1);
  await user.click(within(dialog).getByRole('combobox', { name: w('method') }));
  await user.click(await screen.findByRole('option', { name: 'GET' }));
  expect(within(dialog).queryByRole('textbox', { name: isBody })).not.toBeInTheDocument();
  await save(user, dialog);
  await waitFor(() =>
    expect(calls).toMatchObject([
      { body: { title: 'Ping', request: { method: 'GET', url: URL_1 } } },
    ]),
  );
  expect(calls[0]?.body).not.toHaveProperty('request.body');
});

test('editing sends only the title, or the whole request once it is replaced', async () => {
  const calls = serve([fxWebhook()]);
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  const dialog = await openWebhooks(user);
  const edit = async (title: string) => {
    await user.click(await screen.findByRole('button', { name: w('edit', { title }) }));
    return screen.findByRole('dialog', { name: w('editTitle', { title }) });
  };
  await within(dialog).findByRole('list', { name: w('listLabel') });
  let form = await edit('My agent');
  expect(within(form).queryByRole('textbox', { name: w('url') })).not.toBeInTheDocument();
  await user.clear(box(form, w('name')));
  await user.type(box(form, w('name')), 'Saved');
  await save(user, form);
  await waitFor(() => expect(calls).toHaveLength(1));

  form = await edit('Saved');
  await user.click(within(form).getByRole('switch', { name: w('replace') }));
  expect(box(form, w('url'))).toHaveValue('');
  await user.type(box(form, w('url')), URL_1);
  fireEvent.change(bodyBox(form), { target: { value: '' } });
  await save(user, form);
  await waitFor(() => expect(calls).toHaveLength(2));
  const path = `/${fxWebhook().name}`;
  expect(calls).toEqual([
    { method: 'PATCH', path, body: { title: 'Saved' } },
    { method: 'PATCH', path, body: { request: { method: 'POST', url: URL_1 } } },
  ]);
});

test('a header added after switching the replacement off and on is a row of its own', async () => {
  serve([fxWebhook()]);
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  const dialog = await openWebhooks(user);
  await user.click(
    await within(dialog).findByRole('button', { name: w('edit', { title: 'My agent' }) }),
  );
  const form = await screen.findByRole('dialog', { name: w('editTitle', { title: 'My agent' }) });
  const replace = within(form).getByRole('switch', { name: w('replace') });
  const addHeader = () => user.click(within(form).getByRole('button', { name: w('headerAdd') }));
  await user.click(replace);
  await addHeader();
  await addHeader();
  await user.type(box(form, w('headerName', { number: 2 })), 'X-Kept');
  await user.click(within(form).getByRole('button', { name: w('headerRemove', { number: 1 }) }));
  await user.click(replace);
  await user.click(replace);
  await addHeader();
  await user.type(box(form, w('headerName', { number: 2 })), 'X-New');
  expect(box(form, w('headerName', { number: 1 }))).toHaveValue('X-Kept');
});

test('the dialog stays open while a save runs, so that a refusal is seen', async () => {
  serve();
  let answer = (_: Response) => {};
  server.use(
    http.post(
      `${API}/projects/prj_1/webhooks`,
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    ),
  );
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  const dialog = await openForm(user);
  await user.type(box(dialog, w('name')), 'My agent');
  await user.type(box(dialog, w('url')), URL_1);
  await save(user, dialog);
  await waitFor(() =>
    expect(within(dialog).getByRole('button', { name: t('web.common.cancel') })).toBeDisabled(),
  );
  await user.keyboard('{Escape}');
  answer(apiError(400, 'bad_request', 'Not this header.', { field: 'headers' }));
  expect(await within(dialog).findByRole('alert')).toHaveTextContent('Not this header.');
  expect(box(dialog, w('url'))).toHaveValue(URL_1);
});

test('removing asks first', async () => {
  const calls = serve([fxWebhook()]);
  const { user } = renderRoute('/projects/prj_1', { config: ON });
  const dialog = await openWebhooks(user);
  await user.click(
    await within(dialog).findByRole('button', { name: w('remove', { title: 'My agent' }) }),
  );
  const confirm = await screen.findByRole('alertdialog', {
    name: w('removeTitle', { title: 'My agent' }),
  });
  expect(calls).toEqual([]);
  await user.click(within(confirm).getByRole('button', { name: w('removeConfirm') }));
  expect(await screen.findByText(w('empty'))).toBeInTheDocument();
  expect(calls).toMatchObject([{ method: 'DELETE', path: `/${fxWebhook().name}` }]);
});

test('header names that differ only in case are the same header', () => {
  const headers = ['X-Key', 'x-key'].map((name, key) => ({ key, name, value: 'v' }));
  expect(readDraft({ ...newDraft(), url: URL_1, headers })).toEqual({
    problems: { headers: 'web.projectWebhooks.headerTwice' },
  });
});
