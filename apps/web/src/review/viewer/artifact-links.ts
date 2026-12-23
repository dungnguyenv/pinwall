import {
  type ExternalLinkAction,
  type ExternalWebhookAction,
  isWebhookAction,
  type UpdateArtifactRequest,
} from '@pinwall/shared';
import type { ArtifactSummary } from '../../api/dto.ts';

/** A link with its keys in one order, so that two can be compared as JSON. */
const plain = ({ label, url }: ExternalLinkAction): ExternalLinkAction => ({ label, url });

/** The artifact's external action when it is a link. */
function actionLink(artifact: ArtifactSummary): ExternalLinkAction | null {
  const action = artifact.external_action;
  return action === undefined || isWebhookAction(action) ? null : plain(action);
}

/** The artifact's external action when it is a webhook, without whether it is available. */
export function actionWebhook(artifact: ArtifactSummary): ExternalWebhookAction | null {
  const action = artifact.external_action;
  return action !== undefined && isWebhookAction(action)
    ? { label: action.label, webhook: action.webhook }
    : null;
}

/** A link as edited, and whether it is the one the external action held. */
export interface LinkEdit extends ExternalLinkAction {
  inAction: boolean;
}

/** `shownLinks`, each with the field it is in. */
export function linkEdits(artifact: ArtifactSummary): LinkEdit[] {
  const first = actionLink(artifact);
  return [
    ...(first === null ? [] : [{ ...first, inAction: true }]),
    ...(artifact.external_links ?? []).map((link) => ({ ...plain(link), inAction: false })),
  ];
}

/**
 * Every link of an artifact, in the order they show: the one its external action holds, when that
 * is a link, then the list beside it. People see one list and never which field a link is in.
 */
export function shownLinks(artifact: ArtifactSummary): ExternalLinkAction[] {
  return linkEdits(artifact).map(plain);
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * What to send so that `artifact` has the links and the webhook of `edit`: only the fields that
 * change, so an unavailable webhook, which the server refuses even unchanged, never blocks an
 * edit of the links. New links go in the list. The action's link stays in the action, where a
 * script may set it again, until a webhook takes its place and it moves to the list.
 */
export function linkChanges(
  artifact: ArtifactSummary,
  edit: { links: readonly LinkEdit[]; webhook: ExternalWebhookAction | null },
): Pick<UpdateArtifactRequest, 'external_action' | 'external_links'> {
  const kept = edit.links.find((link) => link.inAction);
  const webhook = edit.webhook && { label: edit.webhook.label, webhook: edit.webhook.webhook };
  const action = webhook ?? (kept === undefined ? null : plain(kept));
  const links = edit.links.filter((link) => webhook !== null || !link.inAction).map(plain);

  const actionBefore = actionWebhook(artifact) ?? actionLink(artifact);
  const linksBefore = artifact.external_links ?? [];
  return {
    ...(same(action, actionBefore) ? {} : { external_action: action }),
    ...(same(links, linksBefore.map(plain)) ? {} : { external_links: links }),
  };
}
