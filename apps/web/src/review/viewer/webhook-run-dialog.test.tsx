import { RunArtifactActionRequest } from '@pinwall/shared';
import { QueryClientProvider } from '@tanstack/react-query';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, HttpResponse, http } from 'msw';
import { afterEach, expect, test, vi } from 'vitest';
import { createQueryClient } from '../../api/query-client.ts';
import i18n from '../../i18n.ts';
import { fx } from '../../test/fixtures.ts';
import { versionOf } from '../../test/review.ts';
import { API, apiError, server } from '../../test/server.ts';
import { Toaster } from '../../ui/index.ts';
import { WebhookRunDialog } from './webhook-run-dialog.tsx';

afterEach(() => {
  vi.unstubAllGlobals();
});

const t = (key: string, o: Record<string, unknown> = {}) => i18n.t(key, o);
const TIMEOUT = { timeout: 5000 };

const artifact = fx.artifact({
  id: 'art_1',
  name: 'Pricing',
  external_action: { label: 'Request update', webhook: 'multica', available: true },
});
const version = versionOf(3);

type Answer = () => Response | Promise<Response>;

/** Answers each POST of the action in turn, the last answer again after that; records the bodies. */
function setup(...answers: Answer[]) {
  const bodies: { version_id: string; idempotency_key: string }[] = [];
  server.use(
    http.post(`${API}/artifacts/art_1/action`, async ({ request }) => {
      bodies.push((await request.json()) as (typeof bodies)[number]);
      const answer = answers[Math.min(bodies.length, answers.length) - 1];
      return answer?.() ?? HttpResponse.json({ result: 'sent', status: 200 });
    }),
  );
  const onClose = vi.fn();
  const user = userEvent.setup();
  render(
    <QueryClientProvider client={createQueryClient()}>
      <Toaster />
      <WebhookRunDialog artifact={artifact} version={version} onClose={onClose} />
    </QueryClientProvider>,
  );
  return { user, bodies, onClose };
}

const sent: Answer = () => HttpResponse.json({ result: 'sent', status: 200 });
/** The Send button, whose name gains the spinner's label while it is busy. */
const sendButton = () => screen.getByRole('button', { name: /Send$/ });

test('asks first, naming the button, the version and the artifact', async () => {
  const { bodies } = setup(sent);

  expect(
    await screen.findByRole('alertdialog', {
      name: t('web.webhookRun.title', { label: 'Request update' }),
    }),
  ).toBeVisible();
  expect(
    screen.getByText(
      t('web.webhookRun.body', { label: 'Request update', version: 3, artifact: 'Pricing' }),
    ),
  ).toBeVisible();
  expect(bodies).toEqual([]);
});

test('sends the shown version with one key across retries', async () => {
  const { user, bodies, onClose } = setup(
    () => apiError(504, 'gateway_timeout', 'The webhook timed out.', { outcome: 'timeout' }),
    sent,
  );

  await user.click(await screen.findByRole('button', { name: t('web.webhookRun.send') }));
  expect(await screen.findByText(t('web.webhookRun.timeout'), {}, TIMEOUT)).toBeVisible();
  expect(onClose).not.toHaveBeenCalled();

  await user.click(screen.getByRole('button', { name: t('web.webhookRun.retry') }));
  expect(
    await screen.findByText(t('web.webhookRun.sent', { label: 'Request update' }), {}, TIMEOUT),
  ).toBeVisible();
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));

  expect(bodies).toHaveLength(2);
  expect(bodies[0]?.version_id).toBe('ver_3');
  expect(bodies[1]?.version_id).toBe('ver_3');
  expect(bodies[0]?.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
  expect(bodies[1]?.idempotency_key).toBe(bodies[0]?.idempotency_key);
});

test('a double click sends once', async () => {
  const { user, bodies } = setup(async () => {
    await delay(300);
    return HttpResponse.json({ result: 'sent', status: 200 });
  });

  await user.dblClick(await screen.findByRole('button', { name: t('web.webhookRun.send') }));
  await waitFor(() => expect(sendButton()).toBeDisabled(), TIMEOUT);
  await screen.findByText(t('web.webhookRun.sent', { label: 'Request update' }), {}, TIMEOUT);
  expect(bodies).toHaveLength(1);
});

test('the dialog stays while a send is pending', async () => {
  const { user, onClose } = setup(async () => {
    await delay(300);
    return HttpResponse.json({ result: 'sent', status: 200 });
  });

  await user.click(await screen.findByRole('button', { name: t('web.webhookRun.send') }));
  await waitFor(() => expect(sendButton()).toBeDisabled());
  expect(screen.getByRole('button', { name: t('web.common.cancel') })).toBeDisabled();
  await user.keyboard('{Escape}');
  expect(screen.getByRole('alertdialog')).toBeVisible();
  expect(onClose).not.toHaveBeenCalled();
  await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1), TIMEOUT);
});

test('refused shows the status', async () => {
  const { user } = setup(() =>
    apiError(502, 'bad_gateway', 'The webhook refused the request (HTTP 500).', {
      outcome: 'refused',
      status: 500,
    }),
  );

  await user.click(await screen.findByRole('button', { name: t('web.webhookRun.send') }));
  expect(await screen.findByText('The webhook answered 500.', {}, TIMEOUT)).toBeVisible();
  expect(screen.getByRole('button', { name: t('web.webhookRun.retry') })).toBeEnabled();
});

test('unreachable offers Try again', async () => {
  const { user } = setup(() =>
    apiError(502, 'bad_gateway', 'The webhook could not be reached.', { outcome: 'unreachable' }),
  );

  await user.click(await screen.findByRole('button', { name: t('web.webhookRun.send') }));
  expect(await screen.findByText(t('web.webhookRun.unreachable'), {}, TIMEOUT)).toBeVisible();
  expect(screen.getByRole('button', { name: t('web.webhookRun.retry') })).toBeEnabled();
});

test.each([502, 503, 504])(
  'a bare %i without an outcome offers Try again with the same key',
  async (status) => {
    const { user, bodies } = setup(
      () => new HttpResponse('<html>Gateway error</html>', { status }),
      sent,
    );

    await user.click(await screen.findByRole('button', { name: t('web.webhookRun.send') }));
    await user.click(
      await screen.findByRole('button', { name: t('web.webhookRun.retry') }, TIMEOUT),
    );
    await screen.findByText(t('web.webhookRun.sent', { label: 'Request update' }), {}, TIMEOUT);
    expect(bodies).toHaveLength(2);
    expect(bodies[1]?.idempotency_key).toBe(bodies[0]?.idempotency_key);
  },
);

test.each([
  [
    409,
    'conflict',
    'This webhook is not configured, or not available for this project.',
    { reason: 'webhook_missing' },
  ],
  [429, 'rate_limited', 'Too many requests. Try again in 20 seconds.', { retry_after_seconds: 20 }],
  [404, 'not_found', 'This version does not exist.', undefined],
])(
  'a %i answer shows the server message and no Try again',
  async (status, code, message, details) => {
    const { user } = setup(() => apiError(status, code, message, details));

    await user.click(await screen.findByRole('button', { name: t('web.webhookRun.send') }));
    expect(await screen.findByText(message, {}, TIMEOUT)).toBeVisible();
    expect(
      screen.queryByRole('button', { name: t('web.webhookRun.retry') }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: t('web.common.cancel') })).toBeEnabled();
  },
);

test('without crypto.randomUUID (plain http) it still sends one valid key across retries', async () => {
  // A non-secure context has getRandomValues but no randomUUID.
  vi.stubGlobal('crypto', {
    getRandomValues: crypto.getRandomValues.bind(crypto),
    randomUUID: undefined,
  });
  const { user, bodies } = setup(
    () =>
      apiError(502, 'bad_gateway', 'The webhook could not be reached.', { outcome: 'unreachable' }),
    sent,
  );

  await user.click(await screen.findByRole('button', { name: t('web.webhookRun.send') }));
  await user.click(await screen.findByRole('button', { name: t('web.webhookRun.retry') }, TIMEOUT));
  await waitFor(() => expect(bodies).toHaveLength(2), TIMEOUT);

  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  expect(bodies[0]?.idempotency_key).toMatch(uuid);
  expect(RunArtifactActionRequest.safeParse(bodies[0]).success).toBe(true);
  expect(bodies[1]?.idempotency_key).toBe(bodies[0]?.idempotency_key);
});
