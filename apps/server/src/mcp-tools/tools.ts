import { createHash, createHmac } from 'node:crypto';
import { MAX_DECLARED_MCP_TOOLS, type McpOffer, parseMcpToolName } from '@pinwall/shared';
import { z } from 'zod';
import type { Db } from '../auth/passkeys.ts';
import type { Config, McpServerConfig } from '../config/types.ts';
import type { VersionRow } from '../db/schema.ts';
import { deriveKey } from '../lib/crypto.ts';

/** A tool a version declares and the admin allows. */
export interface AllowedTool {
  /** As the page names it: `mcp__<server>__<tool>`. */
  name: string;
  server: McpServerConfig;
  /** As the page names it, after the server. */
  tool: string;
  /** The runtime's name for it. */
  runtimeTool: string;
  /** What a grant for it is stored as: `mcp:<server>/<tool>`. */
  capability: string;
}

/**
 * The key a page's MCP port is accepted with (design §9): an HMAC of one review grant's token
 * under a key derived from the instance secret. The server puts it in the annotator's tag of every
 * page served under that grant, and gives it, never in a URL, to the browser session that asked
 * for the grant. The viewer takes a port only with the key of a grant it loaded itself, so a
 * document under any other grant (a share link, another artifact, one an API token asked for)
 * cannot hand it a port, even from the top frame.
 */
export function mcpPortKey(config: { secretKey: Buffer | null }, grantToken: string): string {
  if (config.secretKey === null) throw new Error('The instance secret is not loaded');
  return createHmac('sha256', deriveKey(config.secretKey, 'mcp-port'))
    .update(grantToken)
    .digest('base64url');
}

/** The port key of a review grant, or null when its page may not call tools. */
export function mcpKeyFor(
  config: Pick<Config, 'mcpServers'> & { secretKey: Buffer | null },
  grant: { token: string; user_id: string | null; share_link_id: string | null; mode?: string },
  version: VersionRow,
): string | null {
  if (
    config.mcpServers.length === 0 ||
    grant.user_id === null ||
    grant.share_link_id !== null ||
    grant.mode === 'raw' ||
    declaredTools(version).length === 0
  ) {
    return null;
  }
  return mcpPortKey(config, grant.token);
}

const Meta = z.object({
  mcp_tools: z.array(z.string()).max(MAX_DECLARED_MCP_TOOLS).optional(),
});

/** The tools a version's entry page declared at publish (`meta.mcp_tools`); none when unreadable. */
export function declaredTools(version: Pick<VersionRow, 'meta'>): string[] {
  try {
    return Meta.safeParse(JSON.parse(version.meta)).data?.mcp_tools ?? [];
  } catch {
    return [];
  }
}

/** `mcp:<server>/<tool>`. */
export function capabilityOf(server: string, tool: string): string {
  return `mcp:${server}/${tool}`;
}

/** The declared tool `name` when the admin allows it, else undefined. */
export function allowedTool(
  config: Pick<Config, 'mcpServers'>,
  name: string,
): AllowedTool | undefined {
  const parsed = parseMcpToolName(name);
  if (parsed === null) return undefined;
  const server = config.mcpServers.find((s) => s.name === parsed.server);
  const runtimeTool =
    server === undefined
      ? undefined
      : Object.hasOwn(server.tools, parsed.tool)
        ? server.tools[parsed.tool]
        : undefined;
  if (server === undefined || runtimeTool === undefined) return undefined;
  return {
    name,
    server,
    tool: parsed.tool,
    runtimeTool,
    capability: capabilityOf(server.name, parsed.tool),
  };
}

/** The tools `version` declares that the admin allows, in the order it declares them. */
export function allowedTools(
  config: Pick<Config, 'mcpServers'>,
  version: Pick<VersionRow, 'meta'>,
): AllowedTool[] {
  return declaredTools(version).flatMap((name) => allowedTool(config, name) ?? []);
}

/**
 * What the approval dialog shows for `tools` (allowed tools of one version), with `offer`, a hash
 * of it and of who the grant would trust: a grant must name the offer the viewer saw, so nobody
 * grants what they did not see.
 */
export function offerFor(
  artifact: { id: string; name: string },
  publisher: { id: string; name: string | null },
  tools: readonly AllowedTool[],
): McpOffer {
  const servers: McpOffer['servers'] = [];
  for (const tool of tools) {
    let entry = servers.find((s) => s.name === tool.server.name);
    if (entry === undefined) {
      entry = { name: tool.server.name, title: tool.server.title, tools: [] };
      servers.push(entry);
    }
    if (!entry.tools.includes(tool.tool)) entry.tools.push(tool.tool);
  }
  const shown = {
    artifact_name: artifact.name,
    publisher_name: publisher.name,
    servers,
  };
  const offer = createHash('sha256')
    .update(JSON.stringify([artifact.id, publisher.id, shown]))
    .digest('base64url')
    .slice(0, 32);
  return { ...shown, offer };
}

/** Whether `userId` allowed `capability` on the artifact for versions `publisherId` publishes. */
export async function hasGrant(
  db: Db,
  g: { userId: string; artifactId: string; capability: string; publisherId: string },
): Promise<boolean> {
  const row = await db
    .selectFrom('artifact_grants')
    .select('capability')
    .where('user_id', '=', g.userId)
    .where('artifact_id', '=', g.artifactId)
    .where('capability', '=', g.capability)
    .where('publisher_id', '=', g.publisherId)
    .executeTakeFirst();
  return row !== undefined;
}

/** Stores `capabilities` as allowed by `userId` on the artifact, for `publisherId`'s versions. */
export async function addGrants(
  db: Db,
  g: { userId: string; artifactId: string; publisherId: string; capabilities: readonly string[] },
  now: number,
): Promise<void> {
  if (g.capabilities.length === 0) return;
  await db
    .insertInto('artifact_grants')
    .values(
      g.capabilities.map((capability) => ({
        user_id: g.userId,
        artifact_id: g.artifactId,
        capability,
        publisher_id: g.publisherId,
        created_at: now,
      })),
    )
    .onConflict((oc) =>
      oc.columns(['user_id', 'artifact_id', 'capability', 'publisher_id']).doNothing(),
    )
    .execute();
}
