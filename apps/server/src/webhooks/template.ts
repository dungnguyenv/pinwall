import type { WebhookConfig } from '../config/types.ts';

/** The values a webhook's `{{placeholders}}` stand for, and the only names it may use. */
export const PLACEHOLDERS = [
  'artifact.id',
  'artifact.name',
  'project.id',
  'review_url',
  'version.id',
  'version.number',
  'version.publisher.id',
  'version.publisher.name',
  'user.id',
  'user.email',
  'user.name',
] as const;
export type Placeholder = (typeof PLACEHOLDERS)[number];
export type PlaceholderValues = Record<Placeholder, string>;

/** `{{name}}`: no braces inside, so the first `}}` closes it. */
const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;

const isPlaceholder = (name: string): name is Placeholder =>
  (PLACEHOLDERS as readonly string[]).includes(name);

/** Only a name that could be a placeholder is repeated in a message: other text may be a secret. */
const NAME_SHAPE = /^[a-z_.]{1,40}$/;

/** Where a webhook URL's query string starts and ends, so only that part is a template. */
function splitUrl(url: string): { head: string; query: string | null; tail: string } {
  const hash = url.indexOf('#');
  const beforeHash = hash === -1 ? url : url.slice(0, hash);
  const tail = hash === -1 ? '' : url.slice(hash);
  const question = beforeHash.indexOf('?');
  if (question === -1) return { head: beforeHash, query: null, tail };
  return { head: beforeHash.slice(0, question), query: beforeHash.slice(question + 1), tail };
}

/** Each placeholder named in `text`. */
function namesIn(text: string): string[] {
  return [...text.matchAll(PLACEHOLDER)].map((m) => m[1] ?? '');
}

function unknownIn(text: string): string[] {
  return namesIn(text)
    .filter((name) => !isPlaceholder(name))
    .map((name) =>
      NAME_SHAPE.test(name) ? `the unknown placeholder {{${name}}}` : 'an unknown placeholder',
    );
}

/**
 * What is wrong with a webhook's templates, as messages that each start with the field. Empty
 * when it is fine. A value can only ever land in a query value or inside a JSON string of the
 * body: the scheme, host, path, query names and fragment of the URL, and the headers, may hold no
 * `{{` at all, so artifact data can neither redirect a request nor shape a secret.
 */
export function templateProblems(w: Pick<WebhookConfig, 'url' | 'headers' | 'body'>): string[] {
  const problems: string[] = [];

  const { head, query, tail } = splitUrl(w.url);
  if (head.includes('{{')) {
    problems.push(
      'url may use placeholders only in the query string, not in its scheme, host or path',
    );
  }
  if (tail.includes('{{')) {
    problems.push('url may use placeholders only in the query string, not in its fragment');
  }
  for (const part of query?.split('&') ?? []) {
    const equals = part.indexOf('=');
    const name = equals === -1 ? part : part.slice(0, equals);
    const value = equals === -1 ? '' : part.slice(equals + 1);
    if (name.includes('{{')) {
      problems.push(
        'url may use placeholders only in the value of a query parameter, not its name',
      );
    }
    for (const unknown of unknownIn(value)) {
      problems.push(`url uses ${unknown}`);
    }
  }

  for (const [name, value] of Object.entries(w.headers)) {
    if (name.includes('{{') || value.includes('{{')) {
      problems.push(
        name.includes('{{')
          ? 'headers may not use placeholders: a header name has one'
          : `headers.${name} may not use placeholders: headers are fixed text`,
      );
    }
  }

  const walk = (node: unknown): void => {
    if (typeof node === 'string') {
      for (const unknown of unknownIn(node)) {
        problems.push(`body uses ${unknown}`);
      }
    } else if (Array.isArray(node)) {
      node.forEach(walk);
    } else if (node !== null && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (key.includes('{{')) {
          problems.push('body may use placeholders only inside string values, not in a key');
        }
        walk(value);
      }
    }
  };
  walk(w.body);

  return [...new Set(problems)];
}

/** ES2024 `toWellFormed` (Node 24), which the project's ES2023 lib does not declare yet. */
const wellFormed = (value: string): string =>
  (value as string & { toWellFormed(): string }).toWellFormed();

/** `text` with each known placeholder replaced by `fill(value)`; one pass, so a value is never re-read. */
function fill(text: string, v: PlaceholderValues, encode: (value: string) => string): string {
  // A lone surrogate (a name cut mid-emoji) would make encodeURIComponent throw.
  return text.replace(PLACEHOLDER, (whole, name: string) =>
    isPlaceholder(name) ? encode(wellFormed(v[name])) : whole,
  );
}

function fillBody(node: unknown, v: PlaceholderValues): unknown {
  if (typeof node === 'string') return fill(node, v, (value) => value);
  if (Array.isArray(node)) return node.map((item) => fillBody(item, v));
  if (node !== null && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([k, item]) => [k, fillBody(item, v)]));
  }
  return node;
}

/**
 * The request for one press of the button. Query values are filled in after the URL is split, each
 * percent-encoded; the body is filled in as a parsed JSON tree, inside string values only, and
 * serialized afterwards. The scheme, host, path and headers are sent as configured.
 */
export function renderRequest(
  w: WebhookConfig,
  v: PlaceholderValues,
): {
  method: WebhookConfig['method'];
  url: string;
  headers: Record<string, string>;
  body?: string;
} {
  const { head, query, tail } = splitUrl(w.url);
  const url =
    query === null
      ? w.url
      : `${head}?${query
          .split('&')
          .map((part) => {
            const equals = part.indexOf('=');
            if (equals === -1) return part;
            return `${part.slice(0, equals + 1)}${fill(part.slice(equals + 1), v, encodeURIComponent)}`;
          })
          .join('&')}${tail}`;

  const headers = { ...w.headers };
  if (w.body === undefined) return { method: w.method, url, headers };
  if (!Object.keys(headers).some((name) => name.toLowerCase() === 'content-type')) {
    headers['content-type'] = 'application/json';
  }
  return { method: w.method, url, headers, body: JSON.stringify(fillBody(w.body, v)) };
}
