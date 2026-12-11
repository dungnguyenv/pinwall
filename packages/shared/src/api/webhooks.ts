import { z } from 'zod';

/** A webhook's name in the server config: lowercase, digits and dashes, starting with a letter or digit. */
export const WEBHOOK_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const WebhookName = z.string().regex(WEBHOOK_NAME_PATTERN);
export type WebhookName = z.infer<typeof WebhookName>;

/** The webhooks the caller may attach to an artifact, by name and title only. */
export const WebhookList = z.object({
  items: z.array(z.object({ name: WebhookName, title: z.string() })),
});
export type WebhookList = z.infer<typeof WebhookList>;

/** Runs a webhook action against the version the caller saw; the key makes a retry safe. */
export const RunArtifactActionRequest = z.object({
  version_id: z.string(),
  idempotency_key: z.string().uuid(),
});
export type RunArtifactActionRequest = z.infer<typeof RunArtifactActionRequest>;

export const RunArtifactActionResult = z.object({
  result: z.literal('sent'),
  /** The HTTP status the webhook answered with. */
  status: z.number().int(),
});
export type RunArtifactActionResult = z.infer<typeof RunArtifactActionResult>;
