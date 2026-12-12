import { ExternalAction } from '@pinwall/shared';

/** The stored `external_action`, or undefined when there is none or it cannot be read. */
export function parseExternalAction(value: string | null): ExternalAction | undefined {
  if (value === null) return undefined;
  try {
    return ExternalAction.safeParse(JSON.parse(value)).data;
  } catch {
    return undefined;
  }
}
