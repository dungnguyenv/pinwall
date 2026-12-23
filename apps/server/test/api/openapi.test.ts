import { PERSONAL_STORAGE_USER_HEADER } from '@pinwall/shared';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createTestContext, type TestContext } from '../helpers/context.ts';

interface OpenApiParam {
  name: string;
  in: string;
  required?: boolean;
  description?: string;
}

interface OpenApiOperation {
  parameters?: OpenApiParam[];
}

interface OpenApiDoc {
  openapi: string;
  info: { title: string };
  servers: { url: string }[];
  paths: Record<string, Record<string, OpenApiOperation>>;
  components: { securitySchemes: Record<string, unknown> };
}

let ctx: TestContext;
beforeEach(async () => {
  ctx = await createTestContext({ env: { PINWALL_PUBLIC_ORIGIN: 'https://pinwall.test' } });
});
afterEach(() => ctx.close());

test('openapi document uses the public origin', async () => {
  const r = await ctx.request('http://internal:8080/api/v1/openapi.json', {
    headers: { host: 'internal:8080', 'x-forwarded-host': 'evil.example' },
  });
  expect(r.status).toBe(200);
  const doc = (await r.json()) as OpenApiDoc;
  expect(doc.openapi).toBe('3.1.0');
  expect(doc.info.title).toBe('Pinwall API');
  expect(doc.servers).toEqual([{ url: 'https://pinwall.test/api/v1' }]);
  expect(Object.keys(doc.paths)).toContain('/config/public');
});

test('openapi document declares the bearer and session security schemes', async () => {
  const doc = (await (await ctx.request('/api/v1/openapi.json')).json()) as OpenApiDoc;
  expect(doc.components.securitySchemes.bearer).toMatchObject({ type: 'http', scheme: 'bearer' });
  expect(doc.components.securitySchemes.session).toMatchObject({
    type: 'apiKey',
    in: 'cookie',
    name: 'pinwall_session',
    description: expect.stringContaining('__Host-pinwall_session'),
  });
});

test('openapi document declares required X-Pinwall-Expected-User header on all personal storage routes', async () => {
  const doc = (await (await ctx.request('/api/v1/openapi.json')).json()) as OpenApiDoc;
  const routes: Array<[string, string]> = [
    ['/artifacts/{id}/personal-storage/status', 'get'],
    ['/artifacts/{id}/personal-storage/grant', 'post'],
    ['/artifacts/{id}/personal-storage/grant', 'delete'],
    ['/artifacts/{id}/personal-storage', 'delete'],
    ['/artifacts/{id}/personal-storage/get', 'post'],
    ['/artifacts/{id}/personal-storage/set', 'post'],
    ['/artifacts/{id}/personal-storage/delete', 'post'],
    ['/artifacts/{id}/personal-storage/keys', 'get'],
    ['/me/personal-storage', 'get'],
  ];

  for (const [path, method] of routes) {
    const op = doc.paths[path]?.[method];
    expect(op, `missing operation ${method.toUpperCase()} ${path}`).toBeDefined();
    const headerParam = op?.parameters?.find(
      (p) => p.in === 'header' && p.name.toLowerCase() === PERSONAL_STORAGE_USER_HEADER,
    );
    expect(headerParam, `missing header on ${method.toUpperCase()} ${path}`).toMatchObject({
      in: 'header',
      name: PERSONAL_STORAGE_USER_HEADER,
      required: true,
    });
    expect(headerParam?.description).toMatch(/session/i);
  }
});
