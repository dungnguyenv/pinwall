import { WEBHOOK_NAME_PATTERN } from '@pinwall/shared';
import { z } from 'zod';
import { templateProblems } from '../webhooks/template.ts';
import type { Visibility, WebhookConfig } from './types.ts';

const MAX_WEBHOOKS = 50;
const MAX_BYTES = 64 * 1024;
/** Headers Pinwall or the HTTP client sets itself. */
const REFUSED_HEADERS = [
  'host',
  'content-length',
  'connection',
  'transfer-encoding',
  'idempotency-key',
];
/** Visible ASCII, space and tab: what RFC 9110 field values are made of, without its obsolete `obs-text`. */
const HEADER_VALUE = /^[\t\x20-\x7e]*$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

const required = (what: string) => (issue: { input?: unknown }) =>
  issue.input === undefined ? 'is required' : `must be ${what}`;

const Entry = z.strictObject({
  name: z
    .string({ error: required('a string') })
    .regex(
      WEBHOOK_NAME_PATTERN,
      'must be 1 to 40 lowercase letters, digits and dashes, starting with a letter or digit',
    ),
  title: z
    .string({ error: 'must be a string' })
    .min(1, 'must not be empty')
    .max(64, 'must be at most 64 characters')
    .optional(),
  method: z
    .enum(['POST', 'PUT', 'PATCH', 'GET'], { error: 'must be POST, PUT, PATCH or GET' })
    .optional(),
  url: z.string({ error: required('a string') }),
  headers: z
    .record(z.string(), z.string({ error: 'must be a string' }), { error: 'must be an object' })
    .optional(),
  body: z.unknown().optional(),
  owners: z
    .array(z.string({ error: 'must be an email address' }), {
      error: 'must be a list of email addresses',
    })
    .optional(),
});

/** How a problem names the webhook it is about: by name when it has a string one, else by position. */
function labelOf(item: unknown, index: number): string {
  const name = (item as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name.length > 0
    ? `webhook ${JSON.stringify(name.slice(0, 64))}`
    : `webhooks[${index}]`;
}

/** The `field message` of a zod issue. */
function issueText(issue: z.core.$ZodIssue): string {
  if (issue.code === 'unrecognized_keys') {
    return `${issue.keys.map(String).join(', ')} is not a webhook field`;
  }
  if (issue.path.length === 0) return 'must be an object';
  return `${issue.path.map(String).join('.')} ${issue.message}`;
}

/**
 * What is wrong with the request a webhook would send, as messages that each start with the field
 * (`url`, `headers`, `body`) and never repeat a URL, a header value or the body. Empty when it is
 * fine. With `httpHint`, a refused http: URL says how to allow it.
 */
export function requestProblems(
  e: Pick<WebhookConfig, 'method' | 'url' | 'headers' | 'body'>,
  o: { allowHttp: boolean; httpHint?: string },
): string[] {
  const problems: string[] = [];

  // A placeholder stands in for plain text, so the URL is checked with one filled in.
  let parsed: URL | undefined;
  try {
    parsed = new URL(e.url.replace(/\{\{[^{}]*\}\}/g, 'x'));
  } catch {
    problems.push('url must be an absolute https:// URL');
  }
  if (parsed) {
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      problems.push('url must be an absolute https:// URL');
    } else if (parsed.protocol === 'http:' && !o.allowHttp) {
      problems.push(
        'url must use https: an http: URL sends the request, and any token in it, unencrypted' +
          (o.httpHint ?? ''),
      );
    }
    if (parsed.username || parsed.password) {
      problems.push('url must not contain a user name or password: use a header instead');
    }
  }

  const { headers } = e;
  for (const [name, value] of Object.entries(headers)) {
    if (REFUSED_HEADERS.includes(name.toLowerCase())) {
      problems.push(`headers.${name} is set by Pinwall and cannot be configured`);
    } else if (!HEADER_NAME.test(name)) {
      problems.push('headers has a name that is not a valid header name');
    } else if (/[\0\r\n]/.test(value)) {
      problems.push(`headers.${name} must not contain a line break`);
    } else if (!HEADER_VALUE.test(value)) {
      problems.push(
        `headers.${name} may hold only printable ASCII characters, spaces and tabs: other characters, such as a typographic ellipsis, cannot be sent in a header`,
      );
    }
  }

  if (e.method === 'GET' && e.body !== undefined) {
    problems.push('body is not allowed with the GET method');
  }
  problems.push(...templateProblems(e));
  return problems;
}

/** The checks that need the whole entry: its request and who may use it. */
function checkEntry(
  e: z.infer<typeof Entry>,
  o: { visibility: Visibility; allowHttp: boolean },
): { problems: string[]; webhook?: WebhookConfig } {
  const { method = 'POST', headers = {} } = e;
  const problems = requestProblems(
    { method, url: e.url, headers, body: e.body },
    {
      allowHttp: o.allowHttp,
      httpHint: '. To allow it anyway, set PINWALL_WEBHOOKS_ALLOW_HTTP=true',
    },
  );

  let owners: string[] = [];
  if (o.visibility === 'personal') {
    if (e.owners === undefined || e.owners.length === 0) {
      problems.push(
        'owners is required when PINWALL_VISIBILITY=personal: list the email addresses of the people whose projects may use this webhook',
      );
    } else if (!e.owners.every((owner) => z.email().safeParse(owner).success)) {
      problems.push('owners must be email addresses');
    } else {
      owners = [...new Set(e.owners.map((owner) => owner.toLowerCase()))];
    }
  } else if (e.owners !== undefined) {
    problems.push(
      'owners is not allowed when PINWALL_VISIBILITY=team: every webhook serves the whole instance',
    );
  }

  if (problems.length > 0) return { problems };
  return {
    problems,
    webhook: {
      name: e.name,
      title: e.title ?? e.name,
      method,
      url: e.url,
      headers: { ...headers },
      ...(e.body === undefined ? {} : { body: e.body }),
      owners,
    },
  };
}

/**
 * Reads the value of `PINWALL_WEBHOOKS`. Every problem comes back as a message that starts with
 * the webhook and the field (`webhook "name": url must ...`), or with `webhooks[i]` before a name
 * is known. No message repeats a URL, header or body, since they may hold secrets.
 */
export function parseWebhooks(
  raw: string,
  o: { visibility: Visibility; allowHttp: boolean },
): { webhooks: WebhookConfig[]; problems: string[] } {
  const fail = (problem: string) => ({ webhooks: [], problems: [problem] });

  if (Buffer.byteLength(raw) > MAX_BYTES) return fail('is longer than 64 KiB');
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    // The parser's own message quotes the text around the error, which may be a token.
    return fail('is not valid JSON');
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) {
    return fail('must be a JSON object with a webhooks list, like {"webhooks": [...]}');
  }
  const list = (json as { webhooks?: unknown }).webhooks;
  if (!Array.isArray(list)) {
    return fail('must be a JSON object with a webhooks list, like {"webhooks": [...]}');
  }
  if (Object.keys(json).some((key) => key !== 'webhooks')) {
    return fail('must have only the key webhooks');
  }
  if (list.length > MAX_WEBHOOKS)
    return fail(`has ${list.length} webhooks: at most ${MAX_WEBHOOKS} are allowed`);

  const problems: string[] = [];
  const webhooks: WebhookConfig[] = [];
  const names = new Set<string>();
  list.forEach((item, index) => {
    const label = labelOf(item, index);
    const result = Entry.safeParse(item);
    if (!result.success) {
      problems.push(...result.error.issues.map((issue) => `${label}: ${issueText(issue)}`));
      return;
    }
    const mine: string[] = [];
    if (names.has(result.data.name)) {
      mine.push('name is used by another webhook: names must be unique');
    }
    names.add(result.data.name);
    const checked = checkEntry(result.data, o);
    mine.push(...checked.problems);
    problems.push(...mine.map((problem) => `${label}: ${problem}`));
    if (mine.length === 0 && checked.webhook) webhooks.push(checked.webhook);
  });
  return { webhooks: problems.length > 0 ? [] : webhooks, problems };
}
