import { z } from 'zod';
import { Timestamp, wellFormed } from './common.ts';
import { WebhookName } from './webhooks.ts';

/** How many webhooks a project's owner may add to one project. */
export const PROJECT_WEBHOOKS_MAX = 10;

/** The longest URL of one. The server checks it, to answer with the field at fault. */
export const PROJECT_WEBHOOK_URL_MAX = 2_048;

export const WEBHOOK_METHODS = ['POST', 'PUT', 'PATCH', 'GET'] as const;
export const WebhookMethod = z.enum(WEBHOOK_METHODS);
export type WebhookMethod = z.infer<typeof WebhookMethod>;

/** What people see where they pick or manage the webhook. */
export const ProjectWebhookTitle = wellFormed(
  z
    .string()
    .trim()
    .min(1)
    .max(64)
    // Postgres cannot store one.
    .refine((text) => !text.includes('\u0000'), { message: 'Must not contain NUL characters' }),
);

/**
 * The request a webhook sends, with the fields and placeholders of an entry of `PINWALL_WEBHOOKS`.
 * It only ever travels to the server: no answer holds any of it but the method and the host.
 */
export const ProjectWebhookRequest = z.strictObject({
  /** `POST` when left out. */
  method: WebhookMethod.optional(),
  /** At most `PROJECT_WEBHOOK_URL_MAX` characters. */
  url: z.string().trim(),
  headers: z.record(z.string(), z.string()).optional(),
  /** Any JSON value; not with `GET`. */
  body: z.unknown().optional(),
});
export type ProjectWebhookRequest = z.infer<typeof ProjectWebhookRequest>;

/** A webhook as its project's owner sees it. */
export const ProjectWebhook = z.object({
  /** Made by Pinwall; what an artifact's `external_action` names. */
  name: WebhookName,
  title: z.string(),
  method: WebhookMethod,
  /** The host of the URL, with its port when it has one. */
  host: z.string(),
  /** Whether it can be used now: the admin still allows its host, and its request can be read. */
  available: z.boolean(),
  created_at: Timestamp,
  updated_at: Timestamp,
});
export type ProjectWebhook = z.infer<typeof ProjectWebhook>;

export const ProjectWebhookList = z.object({ items: z.array(ProjectWebhook) });
export type ProjectWebhookList = z.infer<typeof ProjectWebhookList>;

export const CreateProjectWebhookRequest = z.strictObject({
  title: ProjectWebhookTitle,
  request: ProjectWebhookRequest,
});
export type CreateProjectWebhookRequest = z.infer<typeof CreateProjectWebhookRequest>;

/** Only the fields given change. `request` replaces the whole request, headers and body included. */
export const UpdateProjectWebhookRequest = z.strictObject({
  title: ProjectWebhookTitle.optional(),
  request: ProjectWebhookRequest.optional(),
});
export type UpdateProjectWebhookRequest = z.infer<typeof UpdateProjectWebhookRequest>;
