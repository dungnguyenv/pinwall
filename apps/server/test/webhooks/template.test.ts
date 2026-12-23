import { describe, expect, test } from 'vitest';
import type { WebhookConfig } from '../../src/config/types.ts';
import {
  PLACEHOLDERS,
  type PlaceholderValues,
  renderRequest,
  templateProblems,
} from '../../src/webhooks/template.ts';

const values = (o: Partial<PlaceholderValues> = {}): PlaceholderValues => ({
  'artifact.id': 'art_1',
  'artifact.name': 'Plan',
  'project.id': 'prj_1',
  review_url: 'https://pinwall.test/a/art_1',
  'version.id': 'ver_1',
  'version.number': '3',
  'version.publisher.id': 'usr_2',
  'version.publisher.name': 'Linh',
  'user.id': 'usr_1',
  'user.email': 'e@x.test',
  'user.name': 'Eve',
  ...o,
});

const hook = (o: Partial<WebhookConfig> = {}): WebhookConfig => ({
  name: 'w',
  title: 'W',
  method: 'POST',
  url: 'https://h.test/p',
  headers: {},
  owners: [],
  ...o,
});

describe('renderRequest', () => {
  test('fills query values percent-encoded', () => {
    const r = renderRequest(
      hook({ url: 'https://h.test/p?a={{artifact.name}}&v={{version.number}}' }),
      values({ 'artifact.name': 'a&b=c#d' }),
    );
    expect(r.url).toBe('https://h.test/p?a=a%26b%3Dc%23d&v=3');
  });

  test('a value cannot start a new query parameter, path or host', () => {
    const r = renderRequest(
      hook({ url: 'https://h.test/p?a={{user.name}}' }),
      values({ 'user.name': '/../@evil.test?x=1&y=2 %00' }),
    );
    const u = new URL(r.url);
    expect(u.host).toBe('h.test');
    expect(u.pathname).toBe('/p');
    expect([...u.searchParams.keys()]).toEqual(['a']);
    expect(u.searchParams.get('a')).toBe('/../@evil.test?x=1&y=2 %00');
  });

  test('a lone surrogate in a value does not throw', () => {
    const r = renderRequest(
      hook({ url: 'https://h.test/p?a={{artifact.name}}', body: { n: '{{artifact.name}}' } }),
      values({ 'artifact.name': 'x\uD800y' }),
    );
    expect(r.url).toBe('https://h.test/p?a=x%EF%BF%BDy');
    expect(JSON.parse(r.body as string).n).toBe('x\uFFFDy');
  });

  test('keeps hostile values inside JSON strings', () => {
    const r = renderRequest(
      hook({
        body: { n: '{{artifact.name}}', list: ['x {{user.email}} y'], k: 1 },
      }),
      values({ 'artifact.name': '"}],"x":{"' }),
    );
    const body = JSON.parse(r.body as string);
    expect(body.n).toBe('"}],"x":{"');
    expect(body.list[0]).toBe('x e@x.test y');
    expect(body.k).toBe(1);
    expect(Object.keys(body)).toEqual(['n', 'list', 'k']);
  });

  test('a whole-string placeholder stays a string', () => {
    const r = renderRequest(hook({ body: { v: '{{version.number}}' } }), values());
    expect(r.body).toBe('{"v":"3"}');
  });

  test('a value that looks like a placeholder is not filled again', () => {
    const r = renderRequest(
      hook({ body: { n: '{{artifact.name}}' } }),
      values({ 'artifact.name': '{{user.email}}' }),
    );
    expect(JSON.parse(r.body as string).n).toBe('{{user.email}}');
  });

  test('replacement patterns in a value are inserted as written', () => {
    const r = renderRequest(
      hook({ body: { n: '{{artifact.name}}' } }),
      values({ 'artifact.name': "$& $1 $' $`" }),
    );
    expect(JSON.parse(r.body as string).n).toBe("$& $1 $' $`");
  });

  test('object keys and non-string values are left alone', () => {
    const r = renderRequest(
      hook({ body: { a: [1, true, null, { b: '{{project.id}}' }], c: 2.5 } }),
      values(),
    );
    expect(JSON.parse(r.body as string)).toEqual({ a: [1, true, null, { b: 'prj_1' }], c: 2.5 });
  });

  test('adds a JSON content type with a body unless one is given', () => {
    expect(renderRequest(hook({ body: {} }), values()).headers).toEqual({
      'content-type': 'application/json',
    });
    expect(
      renderRequest(hook({ body: {}, headers: { 'content-type': 'text/plain' } }), values())
        .headers,
    ).toEqual({ 'content-type': 'text/plain' });
    expect(
      renderRequest(hook({ body: {}, headers: { 'Content-Type': 'text/plain' } }), values())
        .headers,
    ).toEqual({ 'Content-Type': 'text/plain' });
    expect(renderRequest(hook(), values()).headers).toEqual({});
  });

  test('passes the method, static headers and no body through', () => {
    const r = renderRequest(
      hook({ method: 'GET', headers: { Authorization: 'Bearer t' } }),
      values(),
    );
    expect(r).toEqual({
      method: 'GET',
      url: 'https://h.test/p',
      headers: { Authorization: 'Bearer t' },
    });
  });
});

describe('templateProblems', () => {
  const ok = {
    url: 'https://multica.example/api/autopilot/webhooks/7f3c?source=pinwall',
    headers: { Authorization: 'Bearer secret' },
    body: {
      artifact_id: '{{artifact.id}}',
      artifact_name: '{{artifact.name}}',
      review_url: '{{review_url}}',
      version: '{{version.number}}',
      requested_by: '{{user.email}}',
    },
  };

  test('accepts the spec example and every known placeholder', () => {
    expect(templateProblems(ok)).toEqual([]);
    expect(
      templateProblems({
        url: `https://h.test/p?${PLACEHOLDERS.map((p, i) => `k${i}={{${p}}}`).join('&')}`,
        headers: {},
        body: PLACEHOLDERS.map((p) => `{{${p}}}`),
      }),
    ).toEqual([]);
  });

  test('flags an unknown placeholder in the query and in the body', () => {
    expect(templateProblems({ ...ok, url: 'https://h.test/p?a={{nope}}' })).toEqual([
      expect.stringMatching(/^url .*\{\{nope\}\}/),
    ]);
    expect(templateProblems({ ...ok, body: { a: ['x {{nope}}'] } })).toEqual([
      expect.stringMatching(/^body .*\{\{nope\}\}/),
    ]);
  });

  test('never repeats text between braces that is not a placeholder name', () => {
    const secret = 'Bearer-sk_live_4242';
    const problems = [
      ...templateProblems({ ...ok, url: `https://h.test/p?a={{${secret}}}` }),
      ...templateProblems({ ...ok, body: { a: `x {{${secret}}}` } }),
    ];
    expect(problems).toHaveLength(2);
    expect(problems.join()).not.toContain(secret);
    expect(problems.join()).not.toContain('4242');
    expect(problems).toEqual([
      expect.stringMatching(/^url .*unknown placeholder/),
      expect.stringMatching(/^body .*unknown placeholder/),
    ]);
  });

  test('flags a placeholder in the scheme, host or path of the URL', () => {
    for (const url of [
      'https://{{user.id}}.h.test/',
      'https://h.test/{{artifact.id}}',
      'https://h.test/{{artifact.id}}?a=1',
      '{{user.id}}://h.test/',
    ]) {
      expect(templateProblems({ ...ok, url }), url).toEqual([expect.stringMatching(/^url /)]);
    }
  });

  test('flags a placeholder in a query name or the fragment', () => {
    for (const url of ['https://h.test/p?{{user.id}}=1', 'https://h.test/p?a=1#{{user.id}}']) {
      expect(templateProblems({ ...ok, url }), url).toEqual([expect.stringMatching(/^url /)]);
    }
  });

  test('flags a placeholder in a header, name or value', () => {
    expect(templateProblems({ ...ok, headers: { X: '{{user.id}}' } })).toEqual([
      expect.stringMatching(/^headers\.X /),
    ]);
    expect(templateProblems({ ...ok, headers: { '{{user.id}}': 'x' } })).toEqual([
      expect.stringMatching(/^headers /),
    ]);
  });

  test('flags a placeholder in a body key', () => {
    expect(templateProblems({ ...ok, body: { '{{user.id}}': 1 } })).toEqual([
      expect.stringMatching(/^body /),
    ]);
  });

  test('text that is not a placeholder passes', () => {
    expect(
      templateProblems({ ...ok, body: { a: '{{ not closed', b: '{single}', c: 'a }} b' } }),
    ).toEqual([]);
  });
});
