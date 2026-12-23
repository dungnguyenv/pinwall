import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { expect, test, vi } from 'vitest';
import type { ArtifactSummary } from '../../api/dto.ts';
import { createQueryClient } from '../../api/query-client.ts';
import i18n from '../../i18n.ts';
import { fx } from '../../test/fixtures.ts';
import { API, apiError, server } from '../../test/server.ts';
import { LinksDialog } from './links-dialog.tsx';

const t = (key: string, o: Record<string, unknown> = {}) => i18n.t(key, o);
const TIMEOUT = { timeout: 5000 };
const UNAVAILABLE = (name: string) => t('web.externalAction.webhookUnavailable', { name });

const A = { label: 'Design doc', url: 'https://docs.example.test/d/42' };
const B = { label: 'Dashboard', url: 'https://grafana.example.test/d/7' };
const many = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ label: `L${i + 1}`, url: `https://x.test/${i + 1}` }));
const MULTICA = { name: 'multica', title: 'Multica autopilot' };

function show(artifact: ArtifactSummary) {
  const onClose = vi.fn();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <LinksDialog artifact={artifact} onClose={onClose} />
    </QueryClientProvider>,
  );
  return onClose;
}

/** Serves the webhooks in scope and records what the artifact route is sent. */
function setup(artifact: ArtifactSummary, webhooks: { name: string; title: string }[] = []) {
  const seen = { lists: [] as (string | null)[], patches: [] as unknown[] };
  server.use(
    http.get(`${API}/webhooks`, ({ request }) => {
      seen.lists.push(new URL(request.url).searchParams.get('project_id'));
      return HttpResponse.json({ items: webhooks });
    }),
    http.patch(`${API}/artifacts/${artifact.id}`, async ({ request }) => {
      seen.patches.push(await request.json());
      return HttpResponse.json(artifact);
    }),
  );
  const user = userEvent.setup();
  return { user, seen, onClose: show(artifact) };
}

const labelOf = (n: number) =>
  screen.getByRole('textbox', { name: t('web.links.labelOf', { number: n }) });
const urlOf = (n: number) =>
  screen.getByRole('textbox', { name: t('web.links.urlOf', { number: n }) });
const labels = () =>
  screen
    .getAllByRole<HTMLInputElement>('textbox', { name: /^Label of link/ })
    .map((input) => input.value);
const add = () => screen.getByRole('button', { name: t('web.links.add') });
const remove = (n: number) =>
  screen.getByRole('button', { name: t('web.links.remove', { number: n }) });
const save = () => screen.getByRole('button', { name: t('web.common.save') });
const webhookSelect = () => screen.queryByRole('combobox', { name: t('web.links.webhook') });
const findWebhookSelect = () =>
  screen.findByRole('combobox', { name: t('web.links.webhook') }, TIMEOUT);

test('starts with one empty row, and adds and removes rows', async () => {
  const { user } = setup(fx.artifact());
  expect(labels()).toEqual(['']);

  await user.type(labelOf(1), 'one');
  await user.click(add());
  expect(labelOf(2)).toHaveFocus();
  await user.keyboard('two');
  await user.click(add());
  await user.keyboard('three');
  expect(labels()).toEqual(['one', 'two', 'three']);

  await user.click(remove(2));
  expect(labels()).toEqual(['one', 'three']);
  expect(labelOf(2)).toHaveFocus();
  await user.click(remove(2));
  expect(add()).toHaveFocus();
  expect(labels()).toEqual(['one']);
});

test('saves several links in order', async () => {
  const { user, seen, onClose } = setup(fx.artifact());
  await user.type(labelOf(1), A.label);
  await user.type(urlOf(1), A.url);
  await user.click(add());
  await user.type(labelOf(2), B.label);
  await user.type(urlOf(2), B.url);
  // A row left empty is nothing.
  await user.click(add());
  await user.click(save());

  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(seen.patches).toEqual([{ external_links: [A, B] }]);
});

test('an unfinished or bad row says so and sends nothing', async () => {
  const { user, seen, onClose } = setup(fx.artifact());
  await user.type(labelOf(1), 'Only a label');
  await user.click(add());
  await user.type(urlOf(2), 'https://example.test/');
  await user.click(add());
  await user.type(labelOf(3), 'FTP');
  await user.type(urlOf(3), 'ftp://example.test/x');
  await user.click(save());

  const urlError = t('web.externalAction.urlInvalid');
  expect(urlOf(1)).toHaveAccessibleDescription(urlError);
  expect(labelOf(2)).toHaveAccessibleDescription(t('web.links.labelRequired'));
  expect(urlOf(3)).toHaveAccessibleDescription(urlError);
  for (const fine of [labelOf(1), urlOf(2), labelOf(3)]) expect(fine).toBeValid();
  // The row may be scrolled out of sight of the Save button: the focus brings it back.
  expect(urlOf(1)).toHaveFocus();
  expect(seen.patches).toEqual([]);
  expect(onClose).not.toHaveBeenCalled();
});

test('saving without a change sends nothing', async () => {
  const { user, seen, onClose } = setup(fx.artifact({ external_action: A, external_links: [B] }));
  expect(labels()).toEqual([A.label, B.label]);
  await user.type(labelOf(1), ' ');
  await user.type(labelOf(2), ' ');
  await user.click(save());

  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(seen.patches).toEqual([]);
});

test('ten links are the most', async () => {
  const { user } = setup(fx.artifact({ external_links: many(9) }));
  expect(add()).toBeEnabled();
  await user.click(add());
  expect(add()).toBeDisabled();
});

test('eleven links set elsewhere all show, and one must go before saving', async () => {
  const [first, ...rest] = many(11);
  const { user, seen, onClose } = setup(
    fx.artifact({ external_action: first, external_links: rest }),
  );
  expect(labels()).toHaveLength(11);
  await user.type(labelOf(2), '!');
  await user.click(save());
  expect(screen.getByRole('alert')).toHaveTextContent(t('web.links.tooMany', { max: 10 }));
  expect(seen.patches).toEqual([]);

  await user.click(remove(11));
  await user.click(save());
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(seen.patches).toEqual([
    { external_links: [{ ...rest[0], label: 'L2!' }, ...rest.slice(1, 9)] },
  ]);
});

test('with no webhooks in scope only links show', async () => {
  const { seen } = setup(fx.artifact({ project_id: 'prj_7' }));
  await waitFor(() => expect(seen.lists).toEqual(['prj_7']));
  expect(screen.getByRole('dialog', { name: t('web.links.title') })).toBeVisible();
  expect(webhookSelect()).not.toBeInTheDocument();
});

test('a 404 from the webhook list leaves only links', async () => {
  let reads = 0;
  server.use(
    http.get(`${API}/webhooks`, () => {
      reads += 1;
      return apiError(404, 'not_found', 'Not found.');
    }),
  );
  show(fx.artifact());
  await waitFor(() => expect(reads).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(labelOf(1)).toBeVisible();
  expect(webhookSelect()).not.toBeInTheDocument();
});

test('a webhook is added beside the links', async () => {
  const { user, seen, onClose } = setup(fx.artifact({ external_action: A, external_links: [B] }), [
    MULTICA,
    { name: 'notify-team', title: 'Tell the team' },
  ]);
  const select = await findWebhookSelect();
  expect(screen.getByRole('dialog', { name: t('web.links.titleWithWebhook') })).toBeInTheDocument();
  expect(select).toHaveTextContent(t('web.links.noWebhook'));
  await user.click(select);
  await user.click(await screen.findByRole('option', { name: 'Tell the team' }));

  // The button needs a label of its own.
  await user.click(save());
  const label = screen.getByRole('textbox', { name: t('web.externalAction.label') });
  expect(label).toHaveAccessibleDescription(t('web.externalAction.labelRequired'));
  expect(label).toHaveFocus();
  expect(seen.patches).toEqual([]);

  await user.type(label, 'Send it');
  await user.click(save());
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(seen.patches).toEqual([
    { external_action: { label: 'Send it', webhook: 'notify-team' }, external_links: [A, B] },
  ]);
});

const GONE = { label: 'Ask', webhook: 'gone', available: false };

test('an unavailable webhook does not block editing a link', async () => {
  const { user, seen, onClose } = setup(
    fx.artifact({ external_action: GONE, external_links: [A] }),
    [MULTICA],
  );
  const select = await findWebhookSelect();
  await waitFor(() => expect(select).toHaveTextContent(UNAVAILABLE('gone')));
  await user.clear(labelOf(1));
  await user.type(labelOf(1), 'Spec');
  await user.click(save());

  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(seen.patches).toEqual([{ external_links: [{ ...A, label: 'Spec' }] }]);
});

test('an unavailable webhook can be taken off, even with no webhooks in scope', async () => {
  const { user, seen, onClose } = setup(fx.artifact({ external_action: GONE }));
  const select = await findWebhookSelect();
  await waitFor(() => expect(select).toHaveTextContent(UNAVAILABLE('gone')));
  await user.click(select);
  await user.click(await screen.findByRole('option', { name: t('web.links.noWebhook') }));
  await user.click(save());

  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(seen.patches).toEqual([{ external_action: null }]);
});

test('a refused save keeps the dialog and what was typed', async () => {
  const { user, onClose } = setup(fx.artifact());
  server.use(
    http.patch(`${API}/artifacts/:id`, () => apiError(403, 'forbidden', 'You may not do that.')),
  );
  await user.type(labelOf(1), A.label);
  await user.type(urlOf(1), A.url);
  await user.click(save());

  expect(await screen.findByRole('alert')).toHaveTextContent('You may not do that.');
  expect(labels()).toEqual([A.label]);
  expect(onClose).not.toHaveBeenCalled();
});

const STORED = { label: 'Ask', webhook: 'multica', available: true };

test('a stored webhook is shown by name, then by title once the list is read', async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.get(`${API}/webhooks`, async () => {
      await gate;
      return HttpResponse.json({ items: [MULTICA] });
    }),
  );
  show(fx.artifact({ external_action: STORED }));

  const select = await findWebhookSelect();
  expect(select).toHaveTextContent('multica');
  expect(select).not.toHaveTextContent(UNAVAILABLE('multica'));
  expect(screen.getByRole('textbox', { name: t('web.externalAction.label') })).toHaveValue('Ask');

  release();
  await waitFor(() => expect(select).toHaveTextContent(MULTICA.title));
});

test('a stored webhook is not called unavailable when the list cannot be read', async () => {
  let reads = 0;
  server.use(
    http.get(`${API}/webhooks`, () => {
      reads += 1;
      return apiError(500, 'internal', 'Boom.');
    }),
  );
  show(fx.artifact({ external_action: STORED }));

  const select = await findWebhookSelect();
  await waitFor(() => expect(reads).toBeGreaterThan(0));
  // Give the failed read time to settle, then check the name is still plain.
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(select).toHaveTextContent('multica');
  expect(select).not.toHaveTextContent(UNAVAILABLE('multica'));
});
