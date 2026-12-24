import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { Context } from 'hono';
import packageJson from '../../package.json' with { type: 'json' };
import type { AppEnv, AuthContext } from '../app.ts';
import type { AppDeps } from '../deps.ts';
import { actionTools } from './tools/actions.ts';
import { editTools } from './tools/edit.ts';
import { fileTools } from './tools/files.ts';
import { registerIdentityTools } from './tools/identity.ts';
import { libraryTools } from './tools/library.ts';
import { moveTools } from './tools/move.ts';
import { publishTools } from './tools/publish.ts';
import { reviewTools } from './tools/review.ts';
import { versionTools } from './tools/versions.ts';

/** What every tool of one `/mcp` request acts with: the caller, resolved before the server exists. */
export interface ToolContext {
  deps: AppDeps;
  auth: AuthContext;
  c: Context<AppEnv>;
}

/** Every tool `/mcp` serves once M6 is complete; the skill and the docs name these. */
export const TOOL_NAMES = [
  'whoami',
  'list_projects',
  'get_project',
  'create_project',
  'list_artifacts',
  'get_artifact',
  'read_file',
  'create_download_session',
  'edit_artifact',
  'set_external_action',
  'move_artifacts',
  'create_publish_session',
  'publish_inline',
  'list_comments',
  'reply_to_comment',
  'resolve_comments',
  'create_share_link',
  'list_share_links',
  'revoke_share_link',
  'preview_version_cleanup',
  'prune_versions',
] as const;

/** Sent to the client at `initialize`; agents read it before choosing a tool. */
export const SERVER_INSTRUCTIONS = [
  'Pinwall keeps the HTML pages, sites and Markdown documents you publish so people can review them and pin comments on them.',
  '1. Before publishing, call get_project (the project the user named, else the default one) and follow its instructions. For HTML that saves progress, see its authoring notes on window.pinwall.storage.',
  '2. Publish: if you can run shell commands, call create_publish_session and run the command it returns; otherwise call publish_inline. To change an existing artifact without its source on disk, call edit_artifact; with a shell, create_download_session gets the files.',
  '3. Answer with the review link first.',
  '4. To address feedback: list_comments (each thread shows its source lines), fix the source or call edit_artifact, then resolve_comments with the new version_id.',
  'Create share links only when the user asks for one.',
].join('\n');

/** Registers one group of tools on a request's server, closing over that request's caller. */
export type ToolModule = (server: McpServer, ctx: ToolContext) => void;

const TOOL_MODULES: readonly ToolModule[] = [
  registerIdentityTools,
  libraryTools,
  fileTools,
  editTools,
  actionTools,
  moveTools,
  publishTools,
  reviewTools,
  versionTools,
];

/**
 * A fresh MCP server for one `/mcp` request (the endpoint is stateless), with every tool bound
 * to `ctx`, so no tool can act for anyone but the request's caller.
 */
export function createMcpServer(ctx: ToolContext): McpServer {
  const server = new McpServer(
    { name: 'pinwall', title: 'Pinwall', version: packageJson.version },
    { instructions: SERVER_INSTRUCTIONS },
  );
  for (const register of TOOL_MODULES) register(server, ctx);
  return server;
}
