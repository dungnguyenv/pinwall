import { z } from 'zod';
import { Timestamp } from './common.ts';

/**
 * A configured MCP server's name, as pages write it in `mcp__<server>__<tool>`: letters and digits
 * with single dashes or underscores between them, so it never holds the `__` that ends it.
 */
export const MCP_SERVER_NAME_PATTERN = /^(?=.{1,40}$)[A-Za-z0-9]+(?:[-_][A-Za-z0-9]+)*$/;
/** A tool's name as pages write it, after `mcp__<server>__`. */
export const MCP_TOOL_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
/** The runtime's own name for a tool, e.g. `linear___list_issues`. */
export const MCP_RUNTIME_TOOL_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
/** Most tools one version may declare in `<meta name="pinwall:mcp-tools">`. */
export const MAX_DECLARED_MCP_TOOLS = 32;
/** The `<meta>` name a page declares the tools it calls with. */
export const MCP_TOOLS_META_NAME = 'pinwall:mcp-tools';

/** A declared tool, `mcp__<server>__<tool>`, split; null when the name is not of that form. */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith('mcp__')) return null;
  const rest = name.slice(5);
  const cut = rest.indexOf('__');
  if (cut <= 0) return null;
  const server = rest.slice(0, cut);
  const tool = rest.slice(cut + 2);
  return MCP_SERVER_NAME_PATTERN.test(server) && MCP_TOOL_PATTERN.test(tool)
    ? { server, tool }
    : null;
}

/** The body of a call: the version the viewer is looking at, the declared tool and its arguments. */
export const McpCallRequest = z.object({
  version_id: z.string().min(1).max(100),
  tool: z.string().min(1).max(200),
  arguments: z.record(z.string(), z.unknown()).optional(),
});
export type McpCallRequest = z.infer<typeof McpCallRequest>;

/** The tool's `CallToolResult`, passed on as the runtime gave it. */
export const McpCallResult = z
  .object({
    content: z.array(z.unknown()),
    structuredContent: z.record(z.string(), z.unknown()).optional(),
    isError: z.boolean().optional(),
  })
  .loose();
export type McpCallResult = z.infer<typeof McpCallResult>;

/**
 * What the approval dialog shows, in the `details` of a `not_approved` answer: the page, who
 * published the version, and the declared tools the admin allows, by server. `offer` is a hash of
 * all of it, sent back with the grant.
 */
export const McpOffer = z.object({
  artifact_name: z.string(),
  publisher_name: z.string().nullable(),
  servers: z.array(z.object({ name: z.string(), title: z.string(), tools: z.array(z.string()) })),
  offer: z.string(),
});
export type McpOffer = z.infer<typeof McpOffer>;

/** What an `auth_required` answer carries: the server, and where to connect when it may be shown. */
export const McpConnect = z.object({
  server: z.string(),
  title: z.string(),
  connect_url: z.string().nullable(),
});
export type McpConnect = z.infer<typeof McpConnect>;

/** Allows the tools of `version_id` that the dialog showed, as `offer` names them. */
export const McpGrantRequest = z.object({
  version_id: z.string().min(1).max(100),
  offer: z.string().min(1).max(100),
});
export type McpGrantRequest = z.infer<typeof McpGrantRequest>;

/** A page the caller allowed to use their accounts. */
export const McpGrantItem = z.object({
  artifact_id: z.string(),
  /** Null once the caller can no longer open the artifact. */
  artifact_name: z.string().nullable(),
  /** The publishers the caller trusted, by name; null for one whose account is gone. */
  publishers: z.array(z.string().nullable()),
  /** `mcp:<server>/<tool>`. */
  capabilities: z.array(z.string()),
  created_at: Timestamp,
});
export type McpGrantItem = z.infer<typeof McpGrantItem>;

export const McpGrantList = z.object({ items: z.array(McpGrantItem) });
export type McpGrantList = z.infer<typeof McpGrantList>;
