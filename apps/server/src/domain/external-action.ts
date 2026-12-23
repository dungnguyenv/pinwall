import { ExternalAction, ExternalLinks } from '@pinwall/shared';

/** The stored `external_action`, or undefined when there is none or it cannot be read. */
export function parseExternalAction(value: string | null): ExternalAction | undefined {
  if (value === null) return undefined;
  try {
    return ExternalAction.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}

/** The stored `external_links`; empty when there are none or they cannot be read. */
export function parseExternalLinks(value: string | null): ExternalLinks {
  if (value === null) return [];
  try {
    return ExternalLinks.safeParse(JSON.parse(value)).data ?? [];
  } catch {
    return [];
  }
}
