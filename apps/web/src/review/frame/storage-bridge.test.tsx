import { PERSONAL_STORAGE_USER_HEADER } from '@pinwall/shared';
import { act, renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, test, vi } from 'vitest';
import type { PersonalStorageStatus } from '../../api/dto.ts';
import { API, server } from '../../test/server.ts';
import { type StorageBridgeOptions, useStorageBridge } from './use-storage-bridge.ts';

const PROOF_1 = 'proof-token-1234567890abcdef';
const PROOF_2 = 'proof-token-renewed-9876543210';

function makeStatus(
  granted: boolean,
  versionId = 'ver_2',
  versionNumber = 2,
): PersonalStorageStatus {
  return {
    artifact_id: 'art_1',
    supported: true,
    current_version_id: versionId,
    current_version_number: versionNumber,
    granted_version_id: granted ? versionId : null,
    granted_version_number: granted ? versionNumber : null,
    granted_for_current: granted,
    entry_count: 0,
    used_bytes: 0,
    max_bytes: 5 * 1024 * 1024,
    max_keys: 1000,
    max_value_bytes: 256 * 1024,
  };
}

function makeFakeFrame(): { frame: HTMLIFrameElement; win: Window; nestedWin: Window } {
  const win = {} as Window;
  const nestedWin = {} as Window;
  const frame = { contentWindow: win } as unknown as HTMLIFrameElement;
  return { frame, win, nestedWin };
}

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

afterEach(() => {
  vi.restoreAllMocks();
});

test('rejects invalid proofs, nested iframes and non-JSON payloads; proxies direct frame over dedicated MessagePort with expected user header', async () => {
  const { frame, win, nestedWin } = makeFakeFrame();
  const status = makeStatus(true);
  const baseOpts: StorageBridgeOptions = {
    userId: 'usr_1',
    artifactId: 'art_1',
    currentVersionId: 'ver_2',
    proof: PROOF_1,
    expiresAt: Date.now() + 60_000,
    status,
    loadStatus: vi.fn().mockResolvedValue(status),
    onMutated: vi.fn(),
    onAccountMismatch: vi.fn(),
  };

  const { result } = renderHook((p: StorageBridgeOptions) => useStorageBridge(p), {
    initialProps: baseOpts,
  });
  act(() => result.current.setFrame(frame));

  // 1. Nested iframe with valid proof must be rejected (no reply on its port).
  const nestedCh = new MessageChannel();
  const nestedReplies: unknown[] = [];
  nestedCh.port1.onmessage = (e) => nestedReplies.push(e.data);
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { pinwallStorage: 1, type: 'connect', proof: PROOF_1 },
        source: nestedWin,
        ports: [nestedCh.port2],
      }),
    );
  });
  nestedCh.port1.postMessage({ pinwallStorage: 1, id: 'r1', op: 'status' });
  await new Promise((r) => setTimeout(r, 30));
  expect(nestedReplies).toEqual([]);
  nestedCh.port1.close();

  // 2. Direct iframe with wrong proof (externally navigated page reusing WindowProxy) must be rejected.
  const badCh = new MessageChannel();
  const badReplies: unknown[] = [];
  badCh.port1.onmessage = (e) => badReplies.push(e.data);
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { pinwallStorage: 1, type: 'connect', proof: 'wrong-proof-1234567890' },
        source: win,
        ports: [badCh.port2],
      }),
    );
  });
  badCh.port1.postMessage({ pinwallStorage: 1, id: 'r2', op: 'status' });
  await new Promise((r) => setTimeout(r, 30));
  expect(badReplies).toEqual([]);
  badCh.port1.close();

  // 3. Direct iframe with valid proof succeeds and always sends X-Pinwall-Expected-User.
  const store = new Map<string, unknown>();
  server.use(
    http.post(`${API}/artifacts/art_1/personal-storage/set`, async ({ request }) => {
      expect(request.headers.get(PERSONAL_STORAGE_USER_HEADER)).toBe('usr_1');
      const body = (await request.json()) as { version_id: string; key: string; value: unknown };
      expect(body.version_id).toBe('ver_2');
      store.set(body.key, body.value);
      return HttpResponse.json({ key: body.key, revision: 1, byte_size: 8, updated_at: 1000 });
    }),
    http.post(`${API}/artifacts/art_1/personal-storage/get`, async ({ request }) => {
      expect(request.headers.get(PERSONAL_STORAGE_USER_HEADER)).toBe('usr_1');
      const body = (await request.json()) as { version_id: string; key: string };
      expect(body.version_id).toBe('ver_2');
      if (!store.has(body.key)) return HttpResponse.json({ found: false, key: body.key });
      return HttpResponse.json({
        found: true,
        key: body.key,
        value: store.get(body.key),
        revision: 1,
        byte_size: 8,
        updated_at: 1000,
      });
    }),
  );

  const goodCh = new MessageChannel();
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { pinwallStorage: 1, type: 'connect', proof: PROOF_1 },
        source: win,
        ports: [goodCh.port2],
      }),
    );
  });
  act(() => result.current.onFrameLoad());

  // Non-JSON objects sent directly over MessagePort are rejected instead of coerced to `{}`.
  const badDate = await sendRpc(goodCh.port1, {
    id: 'bad_date',
    op: 'set',
    key: 'd',
    value: new Date(),
  });
  expect(badDate).toMatchObject({ ok: false, error: { code: 'invalid_value' } });
  const badMap = await sendRpc(goodCh.port1, {
    id: 'bad_map',
    op: 'set',
    key: 'm',
    value: new Map([['a', 1]]),
  });
  expect(badMap).toMatchObject({ ok: false, error: { code: 'invalid_value' } });

  const setNull = await sendRpc(goodCh.port1, { id: 's1', op: 'set', key: 'empty', value: null });
  expect(setNull).toMatchObject({ ok: true, result: { key: 'empty', revision: 1 } });

  const getNull = await sendRpc(goodCh.port1, { id: 'g1', op: 'get', key: 'empty' });
  expect(getNull).toMatchObject({ ok: true, result: { found: true, key: 'empty', value: null } });

  const getMissing = await sendRpc(goodCh.port1, { id: 'g2', op: 'get', key: 'missing' });
  expect(getMissing).toMatchObject({ ok: true, result: { found: false, key: 'missing' } });

  // 4. Subsequent frame load without a new valid handshake (external navigation) closes old port.
  const events: unknown[] = [];
  goodCh.port1.addEventListener('message', (e) => events.push(e.data));
  act(() => result.current.onFrameLoad());
  await waitFor(() =>
    expect(events).toContainEqual(expect.objectContaining({ type: 'disconnected' })),
  );
  goodCh.port1.close();
});

test('synchronizes immediate get/set right after requestAccess grant, ignores stale version status, and recovers after decline', async () => {
  const { frame, win } = makeFakeFrame();
  server.use(
    http.post(`${API}/artifacts/art_1/personal-storage/set`, async ({ request }) => {
      expect(request.headers.get(PERSONAL_STORAGE_USER_HEADER)).toBe('usr_1');
      const body = (await request.json()) as { key: string };
      return HttpResponse.json({ key: body.key, revision: 1, byte_size: 12, updated_at: 1000 });
    }),
  );

  // Simulate live transition to v2 where prop still holds stale v1 granted=true.
  const staleV1Status = makeStatus(true, 'ver_1', 1);
  const freshV2Denied = makeStatus(false, 'ver_2', 2);
  const freshV2Granted = makeStatus(true, 'ver_2', 2);

  let opts: StorageBridgeOptions = {
    userId: 'usr_1',
    artifactId: 'art_1',
    currentVersionId: 'ver_2',
    proof: PROOF_1,
    expiresAt: Date.now() + 60_000,
    status: staleV1Status,
    loadStatus: vi.fn().mockResolvedValue(freshV2Denied),
    onMutated: vi.fn(),
    onAccountMismatch: vi.fn(),
  };

  const { result, rerender } = renderHook((p: StorageBridgeOptions) => useStorageBridge(p), {
    initialProps: opts,
  });
  act(() => result.current.setFrame(frame));

  const ch = new MessageChannel();
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { pinwallStorage: 1, type: 'connect', proof: PROOF_1 },
        source: win,
        ports: [ch.port2],
      }),
    );
  });

  // Stale v1 granted=true MUST NOT authorize v2; request_access opens banner for v2.
  const reqPromise = sendRpc(ch.port1, { id: 'req1', op: 'request_access' });
  await waitFor(() => expect(result.current.consentPromptOpen).toBe(true));

  // Host declines first; hasActivity stays true so review menu still offers re-granting.
  act(() => result.current.notifyDeclined());
  expect(await reqPromise).toMatchObject({ ok: true, result: { granted: false } });
  expect(result.current.hasActivity).toBe(true);

  // Host grants from menu WITHOUT waiting for a React rerender of `opts.status`.
  act(() => result.current.notifyGranted(freshV2Granted));

  // Immediate follow-up set in the exact same turn succeeds without permission_required.
  const immediateSet = await sendRpc(ch.port1, {
    id: 'immediate_set',
    op: 'set',
    key: 'progress',
    value: { done: true },
  });
  expect(immediateSet).toMatchObject({ ok: true, result: { key: 'progress', revision: 1 } });

  // Switching away from current version tears down the port immediately.
  const events: unknown[] = [];
  ch.port1.addEventListener('message', (e) => events.push(e.data));
  opts = { ...opts, currentVersionId: null, proof: undefined };
  rerender(opts);
  await waitFor(() =>
    expect(events).toContainEqual(expect.objectContaining({ type: 'disconnected' })),
  );
  ch.port1.close();
});

test('resolves early requestAccess when status loads asynchronously, binds port expiry per grant, kills revoked port, caps MAX_IN_FLIGHT, and disconnects on account_mismatch', async () => {
  const { frame, win } = makeFakeFrame();
  let resolveInitialStatus!: (s: PersonalStorageStatus) => void;
  const loadStatus = vi.fn(
    () =>
      new Promise<PersonalStorageStatus>((resolve) => {
        resolveInitialStatus = resolve;
      }),
  );
  const onAccountMismatch = vi.fn();

  let opts: StorageBridgeOptions = {
    userId: 'usr_1',
    artifactId: 'art_1',
    currentVersionId: 'ver_2',
    proof: PROOF_1,
    expiresAt: Date.now() + 90,
    status: undefined,
    loadStatus,
    onMutated: vi.fn(),
    onAccountMismatch,
  };

  const { result, rerender } = renderHook((p: StorageBridgeOptions) => useStorageBridge(p), {
    initialProps: opts,
  });
  act(() => result.current.setFrame(frame));

  const ch1 = new MessageChannel();
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { pinwallStorage: 1, type: 'connect', proof: PROOF_1 },
        source: win,
        ports: [ch1.port2],
      }),
    );
  });

  // 1. Early request_access before status arrives must resolve once loadStatus returns granted=true.
  const earlyReq = sendRpc(ch1.port1, { id: 'early', op: 'request_access' });
  await waitFor(() => expect(loadStatus).toHaveBeenCalledTimes(1));
  const grantedStatus = makeStatus(true);
  resolveInitialStatus(grantedStatus);
  expect(await earlyReq).toMatchObject({ ok: true, result: { granted: true } });
  expect(result.current.consentPromptOpen).toBe(false);

  // 2. Renewal arrives with PROOF_2 (long expiry); port bound to PROOF_1 still closes at PROOF_1's expiry.
  const ch1Events: unknown[] = [];
  ch1.port1.addEventListener('message', (e) => ch1Events.push(e.data));
  opts = { ...opts, proof: PROOF_2, expiresAt: Date.now() + 60_000, status: grantedStatus };
  rerender(opts);
  await waitFor(
    () => expect(ch1Events).toContainEqual(expect.objectContaining({ type: 'disconnected' })),
    { timeout: 500 },
  );
  ch1.port1.close();

  // 3. Reconnect with renewed PROOF_2 succeeds; revoking sends `revoked` and kills that port permanently.
  const ch2 = new MessageChannel();
  const ch2Events: unknown[] = [];
  ch2.port1.addEventListener('message', (e) => ch2Events.push(e.data));
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { pinwallStorage: 1, type: 'connect', proof: PROOF_2 },
        source: win,
        ports: [ch2.port2],
      }),
    );
  });
  expect(await sendRpc(ch2.port1, { id: 'ok2', op: 'status' })).toMatchObject({
    ok: true,
    result: { available: true, granted: true },
  });

  act(() => result.current.notifyRevoked());
  await waitFor(() =>
    expect(ch2Events).toContainEqual(expect.objectContaining({ type: 'revoked' })),
  );
  // Even after re-granting, the revoked port ch2 remains dead and cannot send requests.
  act(() => result.current.notifyGranted(grantedStatus));
  const zombieReply = await Promise.race([
    sendRpc(ch2.port1, { id: 'zombie', op: 'status' }),
    new Promise<string>((r) => setTimeout(() => r('closed'), 80)),
  ]);
  expect(zombieReply).toBe('closed');
  ch2.port1.close();

  // 4. A fresh port established with valid PROOF_2 works after re-grant, and disconnects on account_mismatch.
  server.use(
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
  const ch3 = new MessageChannel();
  const ch3Events: unknown[] = [];
  ch3.port1.addEventListener('message', (e) => ch3Events.push(e.data));
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { pinwallStorage: 1, type: 'connect', proof: PROOF_2 },
        source: win,
        ports: [ch3.port2],
      }),
    );
  });
  ch3.port1.postMessage({ pinwallStorage: 1, id: 'acct_get', op: 'get', key: 'k' });
  await waitFor(() =>
    expect(ch3Events).toContainEqual(expect.objectContaining({ type: 'disconnected' })),
  );
  expect(onAccountMismatch).toHaveBeenCalledTimes(1);
  ch3.port1.close();

  // 5. MAX_IN_FLIGHT (16) bounds concurrent request_access calls so scripts cannot queue indefinitely.
  opts = { ...opts, status: makeStatus(false) };
  rerender(opts);
  const ch4 = new MessageChannel();
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { pinwallStorage: 1, type: 'connect', proof: PROOF_2 },
        source: win,
        ports: [ch4.port2],
      }),
    );
  });
  const pending16: Promise<Record<string, unknown>>[] = [];
  for (let i = 0; i < 16; i++) {
    pending16.push(sendRpc(ch4.port1, { id: `ra_${i}`, op: 'request_access' }));
  }
  const overflow = await sendRpc(ch4.port1, { id: 'ra_overflow', op: 'request_access' });
  expect(overflow).toMatchObject({ ok: false, error: { code: 'rate_limited' } });
  act(() => result.current.notifyDeclined());
  await Promise.all(pending16);
  ch4.port1.close();
});
