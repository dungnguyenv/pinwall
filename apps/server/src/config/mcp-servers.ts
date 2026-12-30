import {
  MCP_RUNTIME_TOOL_PATTERN,
  MCP_SERVER_NAME_PATTERN,
  MCP_TOOL_PATTERN,
} from '@pinwall/shared';
import { z } from 'zod';
import type { McpServerConfig } from './types.ts';

const MAX_SERVERS = 20;
const MAX_TOOLS = 200;
const MAX_ORIGINS = 10;
const MAX_BYTES = 64 * 1024;

const required = (what: string) => (issue: { input?: unknown }) =>
  issue.input === undefined ? 'is required' : `must be ${what}`;

const Entry = z.strictObject({
  name: z
    .string({ error: required('a string') })
    .regex(
      MCP_SERVER_NAME_PATTERN,
      'must be 1 to 40 letters and digits, with single dashes or underscores between them',
    ),
  title: z
    .string({ error: 'must be a string' })
    .min(1, 'must not be empty')
    .max(64, 'must be at most 64 characters')
    .optional(),
  url: z.string({ error: required('a string') }),
  audience: z
    .string({ error: 'must be a string' })
    .min(1, 'must not be empty')
    .max(512, 'must be at most 512 characters')
    .optional(),
  tools: z.record(z.string(), z.string({ error: 'must be a string' }), {
    error: required('an object'),
  }),
  connect_origins: z
    .array(z.string({ error: 'must be an origin' }), { error: 'must be a list of origins' })
    .max(MAX_ORIGINS, `must have at most ${MAX_ORIGINS} origins`)
    .optional(),
});

function labelOf(item: unknown, index: number): string {
  const name = (item as { name?: unknown } | null)?.name;
  return typeof name === 'string' && name.length > 0
    ? `server ${JSON.stringify(name.slice(0, 64))}`
    : `servers[${index}]`;
}

function issueText(issue: z.core.$ZodIssue): string {
  if (issue.code === 'unrecognized_keys') {
    return `${issue.keys.map(String).join(', ')} is not a server field`;
  }
  if (issue.path.length === 0) return 'must be an object';
  return `${issue.path.map(String).join('.')} ${issue.message}`;
}

/** `text` as an origin (`https://host[:port]`), or null when it is anything else. */
function originOf(text: string): string | null {
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return url.origin === text.replace(/\/$/, '') ? url.origin : null;
  } catch {
    return null;
  }
}

function checkEntry(
  e: z.infer<typeof Entry>,
  allowHttp: boolean,
): { problems: string[]; server?: McpServerConfig } {
  const problems: string[] = [];

  let url: URL | undefined;
  try {
    url = new URL(e.url);
  } catch {
    problems.push('url must be an absolute https:// URL');
  }
  if (url) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      problems.push('url must be an absolute https:// URL');
    } else if (url.protocol === 'http:' && !allowHttp) {
      problems.push(
        'url must use https: an http: URL sends the viewer token unencrypted. ' +
          'To allow it anyway, set PINWALL_MCP_ALLOW_HTTP=true',
      );
    }
    if (url.username || url.password) problems.push('url must not contain a user name or password');
    if (url.hash) problems.push('url must not have a #fragment');
  }

  const entries = Object.entries(e.tools);
  if (entries.length === 0) problems.push('tools must list at least one tool');
  if (entries.length > MAX_TOOLS) problems.push(`tools must list at most ${MAX_TOOLS} tools`);
  for (const [tool, runtime] of entries) {
    if (!MCP_TOOL_PATTERN.test(tool)) {
      problems.push(
        `tools has a name that is not 1 to 64 letters, digits, dashes, dots or underscores`,
      );
    } else if (!MCP_RUNTIME_TOOL_PATTERN.test(runtime)) {
      problems.push(`tools.${tool} must be 1 to 128 letters, digits, dashes, dots or underscores`);
    }
  }

  const origins: string[] = [];
  for (const text of e.connect_origins ?? []) {
    const origin = originOf(text);
    if (origin === null) {
      problems.push('connect_origins must hold origins only, like https://auth.example');
    } else if (origin.startsWith('http:') && !allowHttp) {
      problems.push('connect_origins must use https (or set PINWALL_MCP_ALLOW_HTTP=true)');
    } else {
      origins.push(origin);
    }
  }

  if (problems.length > 0 || url === undefined) return { problems };
  return {
    problems,
    server: {
      name: e.name,
      title: e.title ?? e.name,
      url: url.href,
      audience: e.audience ?? url.href,
      tools: Object.fromEntries(entries),
      connectOrigins: [...new Set(origins)],
    },
  };
}

/**
 * Reads the value of `PINWALL_MCP_SERVERS`. Every problem starts with the server and the field
 * (`server "Linear": url must ...`), or `servers[i]` before a name is known. No message repeats a
 * URL, since one may carry a token in its query.
 */
export function parseMcpServers(
  raw: string,
  o: { allowHttp: boolean },
): { servers: McpServerConfig[]; problems: string[] } {
  const fail = (problem: string) => ({ servers: [], problems: [problem] });
  const shape = 'must be a JSON object with a servers list, like {"servers": [...]}';

  if (Buffer.byteLength(raw) > MAX_BYTES) return fail('is longer than 64 KiB');
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return fail('is not valid JSON');
  }
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return fail(shape);
  const list = (json as { servers?: unknown }).servers;
  if (!Array.isArray(list)) return fail(shape);
  if (Object.keys(json).some((key) => key !== 'servers'))
    return fail('must have only the key servers');
  if (list.length > MAX_SERVERS) {
    return fail(`has ${list.length} servers: at most ${MAX_SERVERS} are allowed`);
  }

  const problems: string[] = [];
  const servers: McpServerConfig[] = [];
  const names = new Set<string>();
  /** Audience → the origin of the first server that uses it. */
  const audiences = new Map<string, string>();
  list.forEach((item, index) => {
    const label = labelOf(item, index);
    const result = Entry.safeParse(item);
    if (!result.success) {
      problems.push(...result.error.issues.map((issue) => `${label}: ${issueText(issue)}`));
      return;
    }
    const mine: string[] = [];
    // Pages name servers as Claude Desktop does, and case is not something people keep apart.
    const key = result.data.name.toLowerCase();
    if (names.has(key)) mine.push('name is used by another server: names must be unique');
    names.add(key);
    const checked = checkEntry(result.data, o.allowHttp);
    mine.push(...checked.problems);
    if (checked.server) {
      // A token for one runtime must not verify at another: servers share an audience only when
      // they are the same runtime (one gateway with several targets), at the same origin.
      const origin = new URL(checked.server.url).origin;
      const seen = audiences.get(checked.server.audience);
      if (seen !== undefined && seen !== origin) {
        mine.push('audience is used by a server at another origin: each runtime needs its own');
      }
      if (seen === undefined) audiences.set(checked.server.audience, origin);
    }
    problems.push(...mine.map((problem) => `${label}: ${problem}`));
    if (mine.length === 0 && checked.server) servers.push(checked.server);
  });
  return { servers: problems.length > 0 ? [] : servers, problems };
}
