import { z } from 'zod';
import { WebhookName } from './webhooks.ts';

/** The groups the admin configuration view shows, in display order. */
export const ConfigSection = z.enum([
  'general',
  'isolation',
  'database',
  'storage',
  'sign_in',
  'access',
  'spaces',
  'actions',
  'mcp_tools',
  'limits',
  'lifetimes',
]);
export type ConfigSection = z.infer<typeof ConfigSection>;

/** One effective setting, named by the environment variable that sets it. */
export const ConfigEntry = z.object({
  section: ConfigSection,
  env: z.string(),
  /** The value as it would be written in the environment; `null` when not set. Always `null` for a secret. */
  value: z.string().nullable(),
  secret: z.boolean(),
  /** Whether the setting has a value; for a secret, the only thing shown about it. */
  set: z.boolean(),
});
export type ConfigEntry = z.infer<typeof ConfigEntry>;

/** The effective configuration, read-only: environment variables are its only source. */
export const AdminConfig = z.object({
  isolation: z.enum(['single-domain', 'content-domain']),
  /** The content origin in `content-domain` mode, e.g. `https://pinwall-content.example`. */
  content_origin: z.string().nullable(),
  entries: z.array(ConfigEntry),
  /** The webhook actions the server may run: where each goes by host only, never its path, headers or body. */
  webhooks: z.array(
    z.object({
      name: WebhookName,
      title: z.string(),
      method: z.enum(['POST', 'PUT', 'PATCH', 'GET']),
      host: z.string(),
      owners: z.array(z.string()),
    }),
  ),
  /**
   * The MCP runtimes pages may call tools through, by host only, never the URL's path or query,
   * and what to configure in each runtime. Empty while the feature is off.
   */
  mcp_servers: z.array(
    z.object({
      name: z.string(),
      title: z.string(),
      host: z.string(),
      /** The viewer token's `aud`; null when it is the server's URL, which is not shown. */
      audience: z.string().nullable(),
      /** Page tool name → the runtime's name. */
      tools: z.record(z.string(), z.string()),
      connect_origins: z.array(z.string()),
    }),
  ),
  /** The viewer tokens' issuer and discovery URL; null while the feature is off. */
  viewer_tokens: z
    .object({ issuer: z.string(), discovery_url: z.string(), jwks_url: z.string() })
    .nullable(),
  /** Non-fatal configuration problems the server also logs at start. */
  warnings: z.array(z.string()),
});
export type AdminConfig = z.infer<typeof AdminConfig>;
