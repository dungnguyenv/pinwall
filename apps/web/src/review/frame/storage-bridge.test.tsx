import { act, renderHook, waitFor } from '@testing-library/react';
import { HttpResponse, http } from 'msw';
import { afterEach, expect, test, vi } from 'vitest';
import type { PersonalStorageStatus } from '../../api/dto.ts';
import { API, server } from '../../test/server.ts';
import { type StorageBridgeOptions, useStorageBridge } from './use-storage-bridge.ts';

const PROOF_1 = 'proof-token-1234567890abcdef';
const PROOF_2 = 'proof-token-renewed-9876543210';

function makeStatus(granted: boolean): PersonalStorageStatus {
  return {
    artifact_id: 'art_1',
    supported: true,
    current_version_id: 'ver_2',
    current_version_number: 2,
    granted_version_id: granted ? 'ver_2' : null,
    granted_version_number: granted ? 2 : null,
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

function sendRpc(
  port: MessagePort,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    const onMsg = (ev: MessageEvent) => {
      if (ev.data && ev.data.id === payload.id) {
        port.removeEventListener('message', onMsg);
        resolve(ev.data as Record<string, unknown>);
      }
    };
    port.addEventListener('message', onMsg);
    port.start();
    port.postMessage({ pinwallStorage: 1, ...payload });
  });
}

afterEach(() => {
  vi.restoreAllMocks();
});

test('rejects invalid proofs and nested iframes, accepts direct frame with valid proof over dedicated MessagePort', async () => {
  const { frame, win, nestedWin } = makeFakeFrame();
  const baseOpts: StorageBridgeOptions = {
    userId: 'usr_1',
    artifactId: 'art_1',
    currentVersionId: 'ver_2',
    proof: PROOF_1,
    expiresAt: Date.now() + 60_000,
    status: makeStatus(true),
    onMutated: vi.fn(),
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

  // 2. Direct iframe with wrong proof (e.g. externally navigated page reusing WindowProxy) must be rejected.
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

  // 3. Direct iframe with valid proof succeeds over dedicated MessagePort and proxies get/set.
  const store = new Map<string, unknown>();
  server.use(
    http.post(`${API}/artifacts/art_1/personal-storage/set`, async ({ request }) => {
      const body = (await request.json()) as { version_id: string; key: string; value: unknown };
      expect(body.version_id).toBe('ver_2');
      store.set(body.key, body.value);
      return HttpResponse.json({ key: body.key, revision: 1, byte_size: 8, updated_at: 1000 });
    }),
    http.post(`${API}/artifacts/art_1/personal-storage/get`, async ({ request }) => {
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
  // First load completes the initial handshake without disconnecting.
  act(() => result.current.onFrameLoad());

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

test('gates access behind host consent prompt, supports grant renewal, and tears down on version/user change', async () => {
  const { frame, win } = makeFakeFrame();
  let opts: StorageBridgeOptions = {
    userId: 'usr_1',
    artifactId: 'art_1',
    currentVersionId: 'ver_2',
    proof: PROOF_1,
    expiresAt: Date.now() + 60_000,
    status: makeStatus(false),
    onMutated: vi.fn(),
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

  // Unconsented get is refused and opens the host consent prompt.
  const deniedGet = await sendRpc(ch.port1, { id: 'g0', op: 'get', key: 'k' });
  expect(deniedGet).toMatchObject({ ok: false, error: { code: 'permission_required' } });
  await waitFor(() => expect(result.current.consentPromptOpen).toBe(true));

  // request_access waits until host calls notifyGranted.
  const reqPromise = sendRpc(ch.port1, { id: 'req1', op: 'request_access' });
  opts = { ...opts, status: makeStatus(true) };
  rerender(opts);
  act(() => result.current.notifyGranted());
  expect(await reqPromise).toMatchObject({ ok: true, result: { granted: true } });

  // Grant renewal keeps previous proof working and accepts the renewed proof on a second page.
  opts = { ...opts, proof: PROOF_2, expiresAt: Date.now() + 120_000 };
  rerender(opts);
  const page2Ch = new MessageChannel();
  act(() => {
    window.dispatchEvent(
      new MessageEvent('message', {
        data: { pinwallStorage: 1, type: 'connect', proof: PROOF_2 },
        source: win,
        ports: [page2Ch.port2],
      }),
    );
  });
  const status2 = await sendRpc(page2Ch.port1, { id: 'st2', op: 'status' });
  expect(status2).toMatchObject({ ok: true, result: { available: true, granted: true } });

  // Switching to another version disconnects the active port immediately.
  const events: unknown[] = [];
  page2Ch.port1.addEventListener('message', (e) => events.push(e.data));
  opts = { ...opts, currentVersionId: null, proof: undefined };
  rerender(opts);
  await waitFor(() =>
    expect(events).toContainEqual(expect.objectContaining({ type: 'disconnected' })),
  );
  ch.port1.close();
  page2Ch.port1.close();
});
