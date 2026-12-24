import type { ProjectWebhookRequest, WebhookMethod } from '../../api/dto.ts';
import type { WebhookField } from '../../api/project-webhooks.ts';

export interface HeaderDraft {
  /** Stays with the row, so removing another one moves no input or focus. */
  key: number;
  name: string;
  value: string;
}

/** The request as the form holds it. */
export interface RequestDraft {
  method: WebhookMethod;
  url: string;
  headers: HeaderDraft[];
  /** JSON text; blank for a request without a body. */
  body: string;
}

/** What most receivers want to know: which artifact, where to read it, and which version. */
const STARTING_BODY = {
  artifact_id: '{{artifact.id}}',
  artifact_name: '{{artifact.name}}',
  review_url: '{{review_url}}',
  version: '{{version.number}}',
};

export const newDraft = (): RequestDraft => ({
  method: 'POST',
  url: '',
  headers: [],
  body: JSON.stringify(STARTING_BODY, null, 2),
});

/** The i18n key of what is wrong with each part. */
export type DraftProblems = Partial<Record<WebhookField, string>>;

function isHttps(url: string): boolean {
  try {
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * The request `draft` stands for, or what keeps it from being one. Only what the form can judge is
 * checked here; the server checks the rest, such as which hosts the admin allows. Header rows left
 * wholly blank are ignored.
 */
export function readDraft(
  draft: RequestDraft,
): { request: ProjectWebhookRequest } | { problems: DraftProblems } {
  const problems: DraftProblems = {};
  const url = draft.url.trim();
  if (!isHttps(url)) problems.url = 'web.projectWebhooks.urlInvalid';

  const rows = draft.headers
    .map(({ name, value }) => ({ name: name.trim(), value: value.trim() }))
    .filter(({ name, value }) => name !== '' || value !== '');
  // Names differ by more than letter case, or one would silently replace the other.
  const names = new Set(rows.map(({ name }) => name.toLowerCase()));
  if (rows.some(({ name, value }) => name === '' || value === '')) {
    problems.headers = 'web.projectWebhooks.headerIncomplete';
  } else if (names.size < rows.length) {
    problems.headers = 'web.projectWebhooks.headerTwice';
  }

  let body: unknown;
  if (draft.method !== 'GET' && draft.body.trim() !== '') {
    try {
      body = JSON.parse(draft.body);
    } catch {
      problems.body = 'web.projectWebhooks.bodyInvalid';
    }
  }

  if (Object.keys(problems).length > 0) return { problems };
  return {
    request: {
      method: draft.method,
      url,
      ...(rows.length === 0
        ? {}
        : { headers: Object.fromEntries(rows.map(({ name, value }) => [name, value])) }),
      ...(body === undefined ? {} : { body }),
    },
  };
}
