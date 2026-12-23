import { runInNewContext } from 'node:vm';
import { ContentGrant } from '@pinwall/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createGrant } from '../../src/content/grants.ts';
import { renderStorageSdkScript, storageSdkTag } from '../../src/content/storage-sdk.ts';
import type { UserRow } from '../../src/db/schema.ts';
import { createShareLink } from '../../src/domain/shares.ts';
import { FixedClock } from '../../src/lib/clock.ts';
import { createSignedInUser } from '../helpers/auth.ts';
import { createTestContext, type TestContext } from '../helpers/context.ts';
import { publishFiles } from '../helpers/publish.ts';
import { restClient } from '../helpers/rest.ts';

const T = Date.UTC(2026, 11, 21);

describe('storage SDK injection and grant-bound proof', () => {
  let ctx: TestContext;
  let user: UserRow;
  let api: ReturnType<typeof restClient>;

  beforeEach(async () => {
    ctx = await createTestContext({ clock: new FixedClock(T) });
    const signed = await createSignedInUser(ctx, { kind: 'oidc', name: 'Ada' });
    user = signed.user;
    api = restClient(ctx, signed.cookie);
  });
  afterEach(() => ctx.close());

  test('injects storage SDK only for authenticated review HTML with opt-in meta, and issues matching grant-bound proof', async () => {
    const optInHtml =
      '<!doctype html><html><head><meta name="pinwall-storage" content="1"><title>App</title></head><body><h1>App</h1></body></html>';
    const plainHtml =
      '<!doctype html><html><head><title>Plain</title></head><body><p>Plain</p></body></html>';

    const v1 = await publishFiles(ctx, user, {
      'index.html': optInHtml,
      'plain.html': plainHtml,
    });

    const previewRes = await api.get(`/artifacts/${v1.artifact.id}/versions/1/preview`);
    expect(previewRes.status).toBe(200);
    const grant = ContentGrant.parse(previewRes.body);
    expect(grant.storage_proof).toBeTruthy();

    // Opt-in HTML carries the storage SDK script tag; plain HTML stays without it.
    const indexHtml = await (await ctx.request(grant.url)).text();
    expect(indexHtml).toContain(storageSdkTag(grant.url));

    const plainServed = await (await ctx.request(`${grant.url}plain.html`)).text();
    expect(plainServed).not.toContain('__pinwall/storage.js');

    // __pinwall/storage.js embeds the exact grant-bound proof and uses no-store.
    const sdkRes = await ctx.request(`${grant.url}__pinwall/storage.js`);
    expect(sdkRes.status).toBe(200);
    expect(sdkRes.headers.get('cache-control')).toBe('no-store, no-transform');
    const sdkText = await sdkRes.text();
    expect(sdkText).toContain(JSON.stringify(grant.storage_proof));

    // Raw grant never gets storage_proof, never modifies HTML, and serves unavailable SDK.
    const rawRes = await api.get(`/artifacts/${v1.artifact.id}/versions/1/preview?mode=raw`);
    const rawGrant = ContentGrant.parse(rawRes.body);
    expect(rawGrant.storage_proof).toBeUndefined();
    expect(await (await ctx.request(rawGrant.url)).text()).toBe(optInHtml);
    const rawSdk = await (await ctx.request(`${rawGrant.url}__pinwall/storage.js`)).text();
    expect(rawSdk).toContain('var PROOF=null;');

    // Share link grant never gets storage script tag or proof.
    const share = await createShareLink(ctx.deps, user, v1.artifact.id, {
      versionId: null,
      password: null,
      expiresAt: null,
      allowComments: true,
    });
    const shareGrant = await createGrant(ctx.deps, {
      versionId: v1.version.id,
      mode: 'review',
      user: null,
      shareLinkId: share.row.id,
    });
    const sharePage = await (await ctx.request(`/c/${shareGrant.token}/`)).text();
    expect(sharePage).not.toContain('__pinwall/storage.js');
    const shareSdk = await (
      await ctx.request(`/c/${shareGrant.token}/__pinwall/storage.js`)
    ).text();
    expect(shareSdk).toContain('var PROOF=null;');

    // Once v2 is published, v1 is historical and gets no storage_proof.
    await publishFiles(
      ctx,
      user,
      { 'index.html': optInHtml },
      { kind: 'new_version', artifactId: v1.artifact.id, expectedVersionId: v1.version.id },
    );
    const oldPreview = ContentGrant.parse(
      (await api.get(`/artifacts/${v1.artifact.id}/versions/1/preview`)).body,
    );
    expect(oldPreview.storage_proof).toBeUndefined();
    const oldSdk = await (await ctx.request(`${oldPreview.url}__pinwall/storage.js`)).text();
    expect(oldSdk).toContain('var PROOF=null;');
  });

  test('injects storage SDK only for exact content="1", ignoring "true" and "enabled" aliases', async () => {
    const v1 = await publishFiles(ctx, user, {
      'index.html':
        '<!doctype html><html><head><meta name="pinwall-storage" content="1"></head><body>ok</body></html>',
      'true.html':
        '<!doctype html><html><head><meta name="pinwall-storage" content="true"></head><body>no</body></html>',
      'enabled.html':
        '<!doctype html><html><head><meta name="pinwall-storage" content="enabled"></head><body>no</body></html>',
    });
    const grant = ContentGrant.parse(
      (await api.get(`/artifacts/${v1.artifact.id}/versions/1/preview`)).body,
    );

    expect(await (await ctx.request(grant.url)).text()).toContain(storageSdkTag(grant.url));
    expect(await (await ctx.request(`${grant.url}true.html`)).text()).not.toContain(
      '__pinwall/storage.js',
    );
    expect(await (await ctx.request(`${grant.url}enabled.html`)).text()).not.toContain(
      '__pinwall/storage.js',
    );
  });

  test('SDK rejects non-JSON objects instead of coercing them and closes old port on revoked event', async () => {
    const connects: Array<{
      proof: string;
      port: {
        postMessage(m: unknown): void;
        onmessage: ((ev: { data: unknown }) => void) | null;
        closed: boolean;
        sent: unknown[];
      };
    }> = [];

    class FakePort {
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      closed = false;
      sent: unknown[] = [];
      peer: FakePort | null = null;
      postMessage(data: unknown) {
        if (this.closed) throw new Error('Port is closed');
        this.sent.push(data);
        const peer = this.peer;
        if (peer && !peer.closed && peer.onmessage) {
          queueMicrotask(() => peer.onmessage?.({ data }));
        }
      }
      close() {
        this.closed = true;
      }
    }

    class FakeMessageChannel {
      port1 = new FakePort();
      port2 = new FakePort();
      constructor() {
        this.port1.peer = this.port2;
        this.port2.peer = this.port1;
      }
    }

    const parent = {
      postMessage(msg: { proof?: string }, _target: string, transfer?: FakePort[]) {
        if (transfer?.[0] && typeof msg.proof === 'string') {
          connects.push({ proof: msg.proof, port: transfer[0] });
        }
      },
    };
    const sandboxWindow: Record<string, unknown> = {
      parent,
      top: parent,
      MessageChannel: FakeMessageChannel,
      Map,
      Set,
      Object,
      Array,
      Number,
      Boolean,
      Error,
      Promise,
      setTimeout,
      clearTimeout,
    };
    sandboxWindow.window = sandboxWindow;

    runInNewContext(
      renderStorageSdkScript('valid-proof-token-123456').toString('utf8'),
      sandboxWindow,
    );

    const apiObj = (
      sandboxWindow.pinwall as {
        storage: {
          set(k: string, v: unknown): Promise<unknown>;
          get(k: string): Promise<unknown>;
        };
      }
    ).storage;

    expect(connects).toHaveLength(1);
    const firstHostPort = connects[0]?.port;
    if (firstHostPort === undefined) throw new Error('expected first connect');

    // Non-JSON values must reject locally with invalid_value without ever posting over the port.
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    const badValues: unknown[] = [
      new Date(),
      new Map([['a', 1]]),
      new Set([1]),
      /abc/,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      () => {},
      { nested: undefined },
      { when: new Date() },
      cyclic,
    ];
    for (const bad of badValues) {
      await expect(apiObj.set('k', bad)).rejects.toMatchObject({
        name: 'PinwallStorageError',
        code: 'invalid_value',
      });
    }
    expect(firstHostPort.sent).toEqual([]);

    // Start an in-flight request, then send `revoked` from host: pending must reject and old port must close.
    const inFlight = apiObj.get('progress');
    await Promise.resolve();
    firstHostPort.postMessage({
      pinwallStorage: 1,
      type: 'revoked',
      reason: 'Access revoked.',
    });
    await expect(inFlight).rejects.toMatchObject({ name: 'PinwallStorageError' });
    expect((firstHostPort as unknown as FakePort).peer?.closed).toBe(true);

    // Subsequent call after revocation must establish a brand-new MessagePort connection, not reuse the closed one.
    const nextCall = apiObj.get('progress');
    await Promise.resolve();
    expect(connects).toHaveLength(2);
    const secondHostPort = connects[1]?.port;
    if (secondHostPort === undefined) throw new Error('expected second connect');
    secondHostPort.onmessage = (ev) => {
      const req = ev.data as { id: string };
      secondHostPort.postMessage({
        pinwallStorage: 1,
        id: req.id,
        ok: true,
        result: { found: false, key: 'progress' },
      });
    };
    // Trigger delivery for the call already posted on the second port.
    await expect(
      new Promise((resolve) => {
        const check = () => {
          const sent = (secondHostPort as unknown as FakePort).peer?.sent ?? [];
          if (sent.length > 0) {
            const req = sent[0] as { id: string };
            secondHostPort.postMessage({
              pinwallStorage: 1,
              id: req.id,
              ok: true,
              result: { found: false, key: 'progress' },
            });
            resolve(nextCall);
          } else {
            queueMicrotask(check);
          }
        };
        check();
      }),
    ).resolves.toEqual({ found: false, key: 'progress' });
  });
});
