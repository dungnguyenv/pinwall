import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { HttpResponse, http } from 'msw';
import { expect, test, vi } from 'vitest';
import type { ArtifactSummary } from '../../api/dto.ts';
import { createQueryClient } from '../../api/query-client.ts';
import i18n from '../../i18n.ts';
import { fx } from '../../test/fixtures.ts';
import { API, server } from '../../test/server.ts';
import { ExternalActionDialog } from './external-action-dialog.tsx';

const t = (key: string, o: Record<string, unknown> = {}) => i18n.t(key, o);
const TIMEOUT = { timeout: 5000 };

/** Serves the webhooks in scope and records what the artifact route is sent. */
function setup(artifact: ArtifactSummary, webhooks: { name: string; title: string }[]) {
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
  const onClose = vi.fn();
  const user = userEvent.setup();
  const queryClient = createQueryClient();
  render(
    <QueryClientProvider client={queryClient}>
      <ExternalActionDialog artifact={artifact} onClose={onClose} />
    </QueryClientProvider>,
  );
  return { user, seen, onClose };
}

const kindGroup = () => screen.queryByRole('radiogroup', { name: t('web.externalAction.title') });
const kind = (key: string) => screen.getByRole('radio', { name: t(key) });
const urlField = () => screen.queryByRole('textbox', { name: t('web.externalAction.url') });
const webhookSelect = () =>
  screen.queryByRole('combobox', { name: t('web.externalAction.webhook') });

test('with no webhooks in scope the dialog is as in 1.8', async () => {
  const { seen } = setup(fx.artifact({ project_id: 'prj_7' }), []);

  expect(await screen.findByRole('textbox', { name: t('web.externalAction.url') })).toBeVisible();
  await waitFor(() => expect(seen.lists).toEqual(['prj_7']));
  expect(kindGroup()).not.toBeInTheDocument();
  expect(webhookSelect()).not.toBeInTheDocument();
});

test('choosing a webhook saves its name', async () => {
  const { user, seen, onClose } = setup(fx.artifact(), [
    { name: 'multica', title: 'Request update' },
    { name: 'notify-team', title: 'Tell the team' },
  ]);

  await user.click(
    await screen.findByRole('radio', { name: t('web.externalAction.kindWebhook') }, TIMEOUT),
  );
  expect(kind('web.externalAction.kindWebhook')).toBeChecked();
  expect(urlField()).not.toBeInTheDocument();

  await user.type(screen.getByRole('textbox', { name: t('web.externalAction.label') }), 'Send it');
  await user.click(screen.getByRole('combobox', { name: t('web.externalAction.webhook') }));
  await user.click(await screen.findByRole('option', { name: 'Tell the team' }));
  await user.click(screen.getByRole('button', { name: t('web.externalAction.save') }));

  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(seen.patches).toEqual([{ external_action: { label: 'Send it', webhook: 'notify-team' } }]);
});

test('a link is still saved as a link when webhooks exist', async () => {
  const { user, seen } = setup(fx.artifact(), [{ name: 'multica', title: 'Request update' }]);

  await screen.findByRole('radio', { name: t('web.externalAction.kindLink') }, TIMEOUT);
  expect(kind('web.externalAction.kindLink')).toBeChecked();
  await user.type(screen.getByRole('textbox', { name: t('web.externalAction.label') }), 'Open');
  await user.type(
    screen.getByRole('textbox', { name: t('web.externalAction.url') }),
    'https://example.com/x',
  );
  await user.click(screen.getByRole('button', { name: t('web.externalAction.save') }));

  await waitFor(() =>
    expect(seen.patches).toEqual([
      { external_action: { label: 'Open', url: 'https://example.com/x' } },
    ]),
  );
});

test('a stored webhook opens selected', async () => {
  setup(fx.artifact({ external_action: { label: 'Ask', webhook: 'multica', available: true } }), [
    { name: 'multica', title: 'Request update' },
  ]);

  const select = await screen.findByRole(
    'combobox',
    { name: t('web.externalAction.webhook') },
    TIMEOUT,
  );
  expect(kind('web.externalAction.kindWebhook')).toBeChecked();
  expect(urlField()).not.toBeInTheDocument();
  await waitFor(() => expect(select).toHaveTextContent('Request update'));
  expect(screen.getByRole('textbox', { name: t('web.externalAction.label') })).toHaveValue('Ask');
});

test('an unavailable webhook opens selected and named as unavailable', async () => {
  const { user, seen, onClose } = setup(
    fx.artifact({ external_action: { label: 'Ask', webhook: 'gone', available: false } }),
    [{ name: 'multica', title: 'Request update' }],
  );

  const select = await screen.findByRole(
    'combobox',
    { name: t('web.externalAction.webhook') },
    TIMEOUT,
  );
  expect(select).toHaveTextContent(t('web.externalAction.webhookUnavailable', { name: 'gone' }));

  // Switching to a link works, and saves a link.
  await user.click(kind('web.externalAction.kindLink'));
  await user.type(
    screen.getByRole('textbox', { name: t('web.externalAction.url') }),
    'https://example.com/y',
  );
  await user.click(screen.getByRole('button', { name: t('web.externalAction.save') }));
  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(seen.patches).toEqual([
    { external_action: { label: 'Ask', url: 'https://example.com/y' } },
  ]);
});

test('an unavailable webhook can be removed, even with no webhooks in scope', async () => {
  const { user, seen, onClose } = setup(
    fx.artifact({ external_action: { label: 'Ask', webhook: 'gone', available: false } }),
    [],
  );

  const select = await screen.findByRole(
    'combobox',
    { name: t('web.externalAction.webhook') },
    TIMEOUT,
  );
  expect(select).toHaveTextContent(t('web.externalAction.webhookUnavailable', { name: 'gone' }));
  await user.click(screen.getByRole('button', { name: t('web.externalAction.remove') }));

  await waitFor(() => expect(onClose).toHaveBeenCalled());
  expect(seen.patches).toEqual([{ external_action: null }]);
});
