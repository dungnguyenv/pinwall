import { ContentGrant } from '@pinwall/shared';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { createGrant } from '../../src/content/grants.ts';
import { storageSdkTag } from '../../src/content/storage-sdk.ts';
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
});
