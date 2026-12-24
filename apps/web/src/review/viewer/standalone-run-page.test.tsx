import { PERSONAL_STORAGE_USER_HEADER } from '@pinwall/shared';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, test, vi } from 'vitest';
import type { LiveEvent, PersonalStorageStatus } from '../../api/dto.ts';
import { qk } from '../../api/keys.ts';
import i18n from '../../i18n.ts';
import { FakeEventSource } from '../../test/fake-event-source.ts';
import { fx } from '../../test/fixtures.ts';
import { renderRoute } from '../../test/render.tsx';
import { grantUrl, reviewer, serveReview } from '../../test/review.ts';
import { API, apiError, server } from '../../test/server.ts';
import { CONTENT_ALLOW, CONTENT_SANDBOX } from '../frame/sandbox.ts';
import { RELOAD_BEFORE_EXPIRY_MS } from '../frame/use-frame-bridge.ts';

const PROOF_V1 = 'standalone-proof-v1-1234567890';
const PROOF_V2 = 'standalone-proof-v2-abcdefghij';

const rpcWaiters = new WeakMap<MessagePort, Map<string, (data: Record<string, unknown>) => void>>();

function sendRpc(
  port: MessagePort,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  let map = rpcWaiters.get(port);
  if (map === undefined) {
    map = new Map();
    rpcWaiters.set(port, map);
    port.addEventListener('message', (ev: MessageEvent) => {
      const id = typeof ev.data?.id === 'string' ? ev.data.id : null;
      if (id === null) return;
      const resolve = map?.get(id);
      if (resolve !== undefined) {
        map?.delete(id);
        resolve(ev.data as Record<string, unknown>);
      }
    });
    port.start();
  }
  return new Promise((resolve) => {
    map.set(String(payload.id), resolve);
    port.postMessage({ pinwallStorage: 1, ...payload });
  });
}

function connectFrame(frame: HTMLIFrameElement, proof: string): MessageChannel {
  const ch = new MessageChannel();
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { pinwallStorage: 1, type: 'connect', proof },
        source: frame.contentWindow,
        ports: [ch.port2],
      }),
    );
  });
  return ch;
}

function makeStatus(
  grantedVersion: { id: string; number: number } | null,
  current: { id: string; number: number },
  entryCount = 0,
): PersonalStorageStatus {
  return {
    artifact_id: 'art_1',
    supported: true,
    current_version_id: current.id,
    current_version_number: current.number,
    granted_version_id: grantedVersion?.id ?? null,
    granted_version_number: grantedVersion?.number ?? null,
    granted_for_current: grantedVersion?.id === current.id,
    entry_count: entryCount,
    used_bytes: entryCount * 16,
    max_bytes: 5 * 1024 * 1024,
    max_keys: 1000,
    max_value_bytes: 256 * 1024,
  };
}

function lastStream(): FakeEventSource {
  const source = FakeEventSource.instances.at(-1);
  if (source === undefined) throw new Error('No live stream was opened');
  return source;
}

function emitLive(e: LiveEvent): void {
  act(() => lastStream().emit(e.type, JSON.stringify(e)));
}

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

test('signed-out visitors are redirected to sign in and return to /a/:id/run', async () => {
  const { router } = renderRoute('/a/art_1/run', { me: null });
  await waitFor(() => expect(router.state.location.pathname).toBe('/signin'));
  expect(router.state.location.search).toBe('?return_to=%2Fa%2Fart_1%2Frun');
});

test('renders only the sandboxed current HTML frame with no shell, comments, or unsolicited storage UI', async () => {
  const s = serveReview({ versions: [3, 2, 1] });
  renderRoute('/a/art_1/run', { me: reviewer });

  const frame = (await screen.findByTitle('Pricing, v3')) as HTMLIFrameElement;
  expect(frame).toHaveAttribute('src', grantUrl(3));
  expect(frame).toHaveAttribute('sandbox', CONTENT_SANDBOX);
  expect(frame).toHaveAttribute('allow', CONTENT_ALLOW);
  expect(frame).toHaveAttribute('referrerpolicy', 'no-referrer');

  // Shell, review chrome, and comments are completely absent.
  expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'More actions' })).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Choose version/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('region', { name: 'Comments' })).not.toBeInTheDocument();
  expect(screen.queryByText(/Allow personal storage/)).not.toBeInTheDocument();

  // Never fetches comment threads or version history.
  expect(s.requests.some((r) => r.includes('/comments'))).toBe(false);
  expect(s.requests.some((r) => r.includes('/versions?'))).toBe(false);
  expect(s.previews).toEqual([3]);
});

test('handles consent decline, allow, read/write, and live version upgrade re-consent with stale port teardown', async () => {
  const s = serveReview({ versions: [1] });
  let currentStatus = makeStatus(null, { id: 'ver_1', number: 1 }, 0);
  const store = new Map<string, { value: unknown; revision: number }>();

  server.use(
    http.get(`${API}/artifacts/art_1/versions/:n/preview`, ({ params }) => {
      const n = Number(params.n);
      s.previews.push(n);
      return HttpResponse.json(
        fx.grant({
          url: grantUrl(n),
          storage_proof: n === 1 ? PROOF_V1 : PROOF_V2,
          expires_at: Date.now() + 600_000,
        }),
      );
    }),
    http.get(`${API}/artifacts/art_1/personal-storage/status`, () =>
      HttpResponse.json(currentStatus),
    ),
    http.post(`${API}/artifacts/art_1/personal-storage/grant`, async ({ request }) => {
      expect(request.headers.get(PERSONAL_STORAGE_USER_HEADER)).toBe('usr_1');
      const body = (await request.json()) as { version_id: string };
      const num = Number(body.version_id.replace('ver_', ''));
      currentStatus = makeStatus(
        { id: body.version_id, number: num },
        { id: body.version_id, number: num },
        store.size,
      );
      return HttpResponse.json(currentStatus);
    }),
    http.post(`${API}/artifacts/art_1/personal-storage/set`, async ({ request }) => {
      expect(request.headers.get(PERSONAL_STORAGE_USER_HEADER)).toBe('usr_1');
      const body = (await request.json()) as { version_id: string; key: string; value: unknown };
      const prev = store.get(body.key)?.revision ?? 0;
      const revision = prev + 1;
      store.set(body.key, { value: body.value, revision });
      currentStatus = { ...currentStatus, entry_count: store.size };
      return HttpResponse.json({
        key: body.key,
        revision,
        byte_size: 16,
        updated_at: Date.now(),
      });
    }),
    http.post(`${API}/artifacts/art_1/personal-storage/get`, async ({ request }) => {
      expect(request.headers.get(PERSONAL_STORAGE_USER_HEADER)).toBe('usr_1');
      const body = (await request.json()) as { version_id: string; key: string };
      const found = store.get(body.key);
      if (!found) return HttpResponse.json({ found: false, key: body.key });
      return HttpResponse.json({
        found: true,
        key: body.key,
        value: found.value,
        revision: found.revision,
        byte_size: 16,
        updated_at: Date.now(),
      });
    }),
  );

  const { user } = renderRoute('/a/art_1/run', { me: reviewer });
  const frameV1 = (await screen.findByTitle('Pricing, v1')) as HTMLIFrameElement;
  act(() => lastStream().open());

  // 1. Artifact connects and requests access; user declines -> no persistent host chrome remains.
  const ch1 = connectFrame(frameV1, PROOF_V1);
  const declineReq = sendRpc(ch1.port1, { id: 'req_decline', op: 'request_access' });
  await screen.findByText(/Allow personal storage for v1\?/);
  await user.click(screen.getByRole('button', { name: 'Decline' }));
  expect(await declineReq).toMatchObject({ ok: true, result: { granted: false } });
  expect(screen.queryByText(/Allow personal storage/)).not.toBeInTheDocument();
  expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  ch1.port1.close();
  cleanup();

  // 2. Simulating reload on v1 (fresh mount): user approves and saves data.
  const second = renderRoute('/a/art_1/run', { me: reviewer });
  const frameV1b = (await screen.findByTitle('Pricing, v1')) as HTMLIFrameElement;
  act(() => lastStream().open());
  const ch1b = connectFrame(frameV1b, PROOF_V1);
  const allowReq = sendRpc(ch1b.port1, { id: 'req_allow', op: 'request_access' });
  await screen.findByText(/Allow personal storage for v1\?/);
  await second.user.click(screen.getByRole('button', { name: 'Allow for v1' }));
  expect(await allowReq).toMatchObject({ ok: true, result: { granted: true } });

  const saved = await sendRpc(ch1b.port1, {
    id: 'save_1',
    op: 'set',
    key: 'progress',
    value: { level: 3 },
  });
  expect(saved).toMatchObject({ ok: true, result: { key: 'progress', revision: 1 } });

  // 3. Live publish of v2 tears down v1's port and requires explicit re-consent for v2.
  const v1Events: unknown[] = [];
  ch1b.port1.addEventListener('message', (ev) => v1Events.push(ev.data));
  s.publish(2);
  currentStatus = makeStatus({ id: 'ver_1', number: 1 }, { id: 'ver_2', number: 2 }, 1);
  emitLive({ type: 'version.published', artifact_id: 'art_1', version_id: 'ver_2', number: 2 });

  const frameV2 = (await screen.findByTitle('Pricing, v2')) as HTMLIFrameElement;
  expect(frameV2).toHaveAttribute('src', grantUrl(2));
  await waitFor(() =>
    expect(v1Events).toContainEqual(expect.objectContaining({ type: 'disconnected' })),
  );
  ch1b.port1.close();

  const ch2 = connectFrame(frameV2, PROOF_V2);
  const readBeforeConsent = await sendRpc(ch2.port1, { id: 'read_v2', op: 'get', key: 'progress' });
  expect(readBeforeConsent).toMatchObject({ ok: false, error: { code: 'permission_required' } });
  await screen.findByText(/Allow personal storage for v2\?/);
  await second.user.click(screen.getByRole('button', { name: 'Allow for v2' }));

  const readAfterConsent = await sendRpc(ch2.port1, {
    id: 'read_v2_ok',
    op: 'get',
    key: 'progress',
  });
  expect(readAfterConsent).toMatchObject({
    ok: true,
    result: { found: true, key: 'progress', value: { level: 3 }, revision: 1 },
  });
  ch2.port1.close();
});

test('rejects non-HTML artifacts, missing versions, forbidden/missing artifacts, and handles live deletion', async () => {
  // Non-HTML artifact (markdown)
  const s = serveReview({ versions: [1] });
  s.artifact = { ...s.artifact, kind: 'markdown' };
  renderRoute('/a/art_1/run', { me: reviewer });
  expect(await screen.findByText(i18n.t('web.standalone.htmlOnlyTitle'))).toBeInTheDocument();
  expect(screen.getByRole('link', { name: i18n.t('web.standalone.openInReview') })).toHaveAttribute(
    'href',
    '/a/art_1',
  );
  expect(s.previews).toEqual([]);
  cleanup();

  // Artifact with no versions
  const empty = serveReview({ versions: [] });
  renderRoute('/a/art_1/run', { me: reviewer });
  expect(await screen.findByText(i18n.t('web.review.noVersion'))).toBeInTheDocument();
  expect(empty.previews).toEqual([]);
  cleanup();

  // 403 forbidden
  server.use(
    http.get(`${API}/artifacts/art_forbidden`, () =>
      apiError(403, 'forbidden', 'You do not have access to this artifact.'),
    ),
  );
  renderRoute('/a/art_forbidden/run', { me: reviewer });
  expect(await screen.findByText('You do not have access to this artifact.')).toBeInTheDocument();
  expect(screen.queryByRole('navigation')).not.toBeInTheDocument();
  cleanup();

  // Live artifact deletion replaces the frame with an unavailable state.
  serveReview({ versions: [1] });
  renderRoute('/a/art_1/run', { me: reviewer });
  await screen.findByTitle('Pricing, v1');
  act(() => lastStream().open());
  emitLive({ type: 'artifact.deleted', artifact_id: 'art_1' });
  expect(await screen.findByText(i18n.t('web.review.artifactGone'))).toBeInTheDocument();
  expect(screen.queryByTitle('Pricing, v1')).not.toBeInTheDocument();
});

test('shows recoverable error when preview grant fails and retries cleanly', async () => {
  const s = serveReview({ versions: [1] });
  let attempts = 0;
  server.use(
    http.get(`${API}/artifacts/art_1/versions/:n/preview`, () => {
      attempts += 1;
      if (attempts === 1) return apiError(500, 'internal', 'Temporary error');
      s.previews.push(1);
      return HttpResponse.json(fx.grant({ url: grantUrl(1) }));
    }),
  );

  const { user } = renderRoute('/a/art_1/run', { me: reviewer });
  expect(await screen.findByText(i18n.t('web.review.previewFailed'))).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByTitle('Pricing, v1')).toHaveAttribute('src', grantUrl(1));
});

test('defers same-version grant renewal until near expiry', async () => {
  serveReview({ versions: [1] });
  let grantSeq = 0;

  server.use(
    http.get(`${API}/artifacts/art_1/versions/:n/preview`, () => {
      grantSeq += 1;
      if (grantSeq === 1) {
        return HttpResponse.json(
          fx.grant({
            url: 'https://content.example/g/v1-first/',
            storage_proof: PROOF_V1,
            // Expires RELOAD_BEFORE_EXPIRY_MS + 120ms from now, so renewal stays deferred briefly.
            expires_at: Date.now() + RELOAD_BEFORE_EXPIRY_MS + 120,
          }),
        );
      }
      return HttpResponse.json(
        fx.grant({
          url: 'https://content.example/g/v1-renewed/',
          storage_proof: PROOF_V2,
          expires_at: Date.now() + 600_000,
        }),
      );
    }),
  );

  const { queryClient } = renderRoute('/a/art_1/run', { me: reviewer });
  const frame = (await screen.findByTitle('Pricing, v1')) as HTMLIFrameElement;
  expect(frame).toHaveAttribute('src', 'https://content.example/g/v1-first/');

  // Trigger a same-version grant renewal early: iframe must NOT reload immediately.
  await act(() => queryClient.refetchQueries({ queryKey: qk.preview('art_1', 1, 'review') }));
  expect(frame).toHaveAttribute('src', 'https://content.example/g/v1-first/');

  // Shortly before the first grant expires, the iframe moves to the renewed grant URL.
  await waitFor(
    () => expect(frame).toHaveAttribute('src', 'https://content.example/g/v1-renewed/'),
    {
      timeout: 1500,
    },
  );
});

test('tears down cached artifact and grant when /me switches to an unauthorized user', async () => {
  const userB = fx.me({ id: 'usr_2', name: 'Bob', role: 'member' });
  const s = serveReview({ versions: [1] });
  let activeUser = reviewer;
  let previewCalls = 0;

  server.use(
    http.get(`${API}/me`, () => HttpResponse.json(activeUser)),
    http.get(`${API}/artifacts/art_1`, () => {
      if (activeUser.id !== reviewer.id) {
        return apiError(403, 'forbidden', 'You do not have access to this artifact.');
      }
      return HttpResponse.json(s.artifact);
    }),
    http.get(`${API}/artifacts/art_1/versions/:n/preview`, () => {
      previewCalls += 1;
      return HttpResponse.json(
        fx.grant({
          url: 'https://content.example/g/user-a-v1/',
          storage_proof: PROOF_V1,
          expires_at: Date.now() + 600_000,
        }),
      );
    }),
    http.get(`${API}/artifacts/art_1/personal-storage/status`, () =>
      HttpResponse.json(makeStatus({ id: 'ver_1', number: 1 }, { id: 'ver_1', number: 1 }, 1)),
    ),
    http.post(`${API}/artifacts/art_1/personal-storage/get`, () =>
      HttpResponse.json(
        {
          error: {
            code: 'forbidden',
            message: 'Account changed',
            details: { reason: 'account_mismatch' },
          },
        },
        { status: 403 },
      ),
    ),
  );

  renderRoute('/a/art_1/run', { me: reviewer });
  const frameA = (await screen.findByTitle('Pricing, v1')) as HTMLIFrameElement;
  expect(frameA).toHaveAttribute('src', 'https://content.example/g/user-a-v1/');
  expect(previewCalls).toBe(1);

  const chA = connectFrame(frameA, PROOF_V1);
  const eventsA: unknown[] = [];
  chA.port1.addEventListener('message', (ev) => eventsA.push(ev.data));
  chA.port1.start();

  // Another tab switches session to unauthorized user B; A's storage call hits account_mismatch.
  activeUser = userB;
  chA.port1.postMessage({ pinwallStorage: 1, id: 'acct_denied', op: 'get', key: 'progress' });

  await waitFor(() =>
    expect(eventsA).toContainEqual(expect.objectContaining({ type: 'disconnected' })),
  );
  // Session cache is wiped and B's 403 renders without mounting any iframe or reusing A's grant.
  expect(await screen.findByText('You do not have access to this artifact.')).toBeInTheDocument();
  expect(screen.queryByTitle('Pricing, v1')).not.toBeInTheDocument();
  expect(document.querySelector('iframe')).toBeNull();
  expect(previewCalls).toBe(1);
  chA.port1.close();
});

test('clears previous user grant cache and fetches fresh grant and proof when /me switches to another authorized user', async () => {
  const userB = fx.me({ id: 'usr_2', name: 'Bob', role: 'member' });
  const s = serveReview({ versions: [1] });
  let activeUser = reviewer;
  const previewUsers: string[] = [];

  server.use(
    http.get(`${API}/me`, () => HttpResponse.json(activeUser)),
    http.get(`${API}/artifacts/art_1`, () => HttpResponse.json(s.artifact)),
    http.get(`${API}/artifacts/art_1/versions/:n/preview`, () => {
      previewUsers.push(activeUser.id);
      const isA = activeUser.id === reviewer.id;
      return HttpResponse.json(
        fx.grant({
          url: isA
            ? 'https://content.example/g/user-a-v1/'
            : 'https://content.example/g/user-b-v1/',
          storage_proof: isA ? PROOF_V1 : PROOF_V2,
          expires_at: Date.now() + 600_000,
        }),
      );
    }),
    http.get(`${API}/artifacts/art_1/personal-storage/status`, () =>
      HttpResponse.json(makeStatus({ id: 'ver_1', number: 1 }, { id: 'ver_1', number: 1 }, 1)),
    ),
    http.post(`${API}/artifacts/art_1/personal-storage/get`, ({ request }) => {
      const expected = request.headers.get(PERSONAL_STORAGE_USER_HEADER);
      if (expected !== activeUser.id) {
        return HttpResponse.json(
          {
            error: {
              code: 'forbidden',
              message: 'Account changed',
              details: { reason: 'account_mismatch' },
            },
          },
          { status: 403 },
        );
      }
      return HttpResponse.json({
        found: true,
        key: 'progress',
        value: { owner: activeUser.id },
        revision: 1,
        byte_size: 20,
        updated_at: Date.now(),
      });
    }),
  );

  renderRoute('/a/art_1/run', { me: reviewer });
  const frameA = (await screen.findByTitle('Pricing, v1')) as HTMLIFrameElement;
  expect(frameA).toHaveAttribute('src', 'https://content.example/g/user-a-v1/');

  const chA = connectFrame(frameA, PROOF_V1);
  activeUser = userB;
  chA.port1.postMessage({ pinwallStorage: 1, id: 'acct_switch', op: 'get', key: 'progress' });

  // Must unmount A's frame, wipe stale preview cache, and load B's fresh grant URL.
  await waitFor(() => {
    const frame = screen.queryByTitle('Pricing, v1');
    expect(frame).toHaveAttribute('src', 'https://content.example/g/user-b-v1/');
  });
  expect(previewUsers).toEqual(['usr_1', 'usr_2']);
  chA.port1.close();

  const frameB = screen.getByTitle('Pricing, v1') as HTMLIFrameElement;
  // A's old proof must not connect to B's bridge.
  const staleCh = connectFrame(frameB, PROOF_V1);
  const staleReplies: unknown[] = [];
  staleCh.port1.onmessage = (e) => staleReplies.push(e.data);
  staleCh.port1.postMessage({ pinwallStorage: 1, id: 'stale', op: 'status' });
  await new Promise((r) => setTimeout(r, 30));
  expect(staleReplies).toEqual([]);
  staleCh.port1.close();

  // B's fresh proof connects and reads strictly as usr_2.
  const chB = connectFrame(frameB, PROOF_V2);
  const resB = await sendRpc(chB.port1, { id: 'b_read', op: 'get', key: 'progress' });
  expect(resB).toMatchObject({
    ok: true,
    result: { found: true, key: 'progress', value: { owner: 'usr_2' }, revision: 1 },
  });
  chB.port1.close();
});

test('immediately removes iframe and disconnects storage when background grant renewal is denied (403)', async () => {
  serveReview({ versions: [1] });
  let previewCalls = 0;

  server.use(
    http.get(`${API}/artifacts/art_1/personal-storage/status`, () =>
      HttpResponse.json(makeStatus({ id: 'ver_1', number: 1 }, { id: 'ver_1', number: 1 }, 0)),
    ),
    http.get(`${API}/artifacts/art_1/versions/:n/preview`, () => {
      previewCalls += 1;
      if (previewCalls === 1) {
        return HttpResponse.json(
          fx.grant({
            url: grantUrl(1),
            storage_proof: PROOF_V1,
            expires_at: Date.now() + 600_000,
          }),
        );
      }
      return apiError(403, 'forbidden', 'Access to this artifact was revoked.');
    }),
  );

  const { queryClient } = renderRoute('/a/art_1/run', { me: reviewer });
  const frame = (await screen.findByTitle('Pricing, v1')) as HTMLIFrameElement;
  const ch = connectFrame(frame, PROOF_V1);
  const events: unknown[] = [];
  ch.port1.addEventListener('message', (ev) => events.push(ev.data));
  ch.port1.start();

  // Background renewal returns 403 while TanStack Query retains the previous grant in `data`.
  await act(() => queryClient.refetchQueries({ queryKey: qk.preview('art_1', 1, 'review') }));

  expect(await screen.findByText('Access to this artifact was revoked.')).toBeInTheDocument();
  expect(screen.queryByTitle('Pricing, v1')).not.toBeInTheDocument();
  expect(document.querySelector('iframe')).toBeNull();
  await waitFor(() =>
    expect(events).toContainEqual(expect.objectContaining({ type: 'disconnected' })),
  );
  ch.port1.close();
});

test('keeps loaded frame alive during transient 500 renewal failure until expiry, then offers Retry recovery', async () => {
  serveReview({ versions: [1] });
  let previewCalls = 0;

  server.use(
    http.get(`${API}/artifacts/art_1/versions/:n/preview`, () => {
      previewCalls += 1;
      if (previewCalls === 1) {
        return HttpResponse.json(
          fx.grant({
            url: 'https://content.example/g/v1-short/',
            storage_proof: PROOF_V1,
            expires_at: Date.now() + 140,
          }),
        );
      }
      if (previewCalls === 2) {
        return apiError(500, 'internal', 'Temporary outage');
      }
      return HttpResponse.json(
        fx.grant({
          url: 'https://content.example/g/v1-recovered/',
          storage_proof: PROOF_V2,
          expires_at: Date.now() + 600_000,
        }),
      );
    }),
  );

  const { user, queryClient } = renderRoute('/a/art_1/run', { me: reviewer });
  const frame = (await screen.findByTitle('Pricing, v1')) as HTMLIFrameElement;
  expect(frame).toHaveAttribute('src', 'https://content.example/g/v1-short/');

  // Transient 500 while loaded grant is still valid keeps the frame usable.
  await act(() => queryClient.refetchQueries({ queryKey: qk.preview('art_1', 1, 'review') }));
  expect(screen.getByTitle('Pricing, v1')).toHaveAttribute(
    'src',
    'https://content.example/g/v1-short/',
  );

  // Once the loaded grant actually expires, the error screen with Retry appears.
  expect(await screen.findByText('Temporary outage', {}, { timeout: 1500 })).toBeInTheDocument();
  expect(document.querySelector('iframe')).toBeNull();

  // Clicking Retry loads the fresh grant immediately.
  await user.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByTitle('Pricing, v1')).toHaveAttribute(
    'src',
    'https://content.example/g/v1-recovered/',
  );
});
