import { type ExternalLinkAction, isWebhookAction } from '@pinwall/shared';
import type { ArtifactSummary } from '../../api/dto.ts';

/**
 * Every link of an artifact, in the order they show: the one its external action holds, when that
 * is a link, then the list beside it. People see one list and never which field a link is in.
 */
export function shownLinks(artifact: ArtifactSummary): ExternalLinkAction[] {
  const action = artifact.external_action;
  return [
    ...(action === undefined || isWebhookAction(action) ? [] : [action]),
    ...(artifact.external_links ?? []),
  ];
}
