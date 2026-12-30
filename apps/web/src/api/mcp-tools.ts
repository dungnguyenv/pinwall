import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { type ApiError, api } from './client.ts';
import { McpCallResult, McpGrantList } from './dto.ts';
import { qk } from './keys.ts';

/*
 * Pages that call MCP tools (design 2026-12-29): the calls the review viewer makes for a page,
 * the viewer's approval, and the approvals listed in Settings.
 */

/** Calls `tool` for the page of `versionId`, as the signed-in person. */
export function callMcpTool(
  artifactId: string,
  body: { version_id: string; tool: string; arguments?: Record<string, unknown> },
  signal?: AbortSignal,
): Promise<McpCallResult> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/mcp-call`, {
    method: 'POST',
    body,
    schema: McpCallResult,
    ...(signal ? { signal } : {}),
  });
}

/** Allows the tools of `version_id` that the approval dialog showed as `offer`. */
export function allowMcpTools(
  artifactId: string,
  body: { version_id: string; offer: string },
): Promise<void> {
  return api(`/artifacts/${encodeURIComponent(artifactId)}/grants`, { method: 'POST', body });
}

export function listMcpGrants(): Promise<McpGrantList> {
  return api('/me/grants', { schema: McpGrantList });
}

export function useMcpGrants(): UseQueryResult<McpGrantList, ApiError> {
  return useQuery({ queryKey: qk.mcpGrants, queryFn: listMcpGrants });
}

/** Revokes the approval of one artifact's pages, or of every page with `null`. */
export function useRevokeMcpGrant(): UseMutationResult<void, ApiError, string | null> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (artifactId) =>
      api(artifactId === null ? '/me/grants' : `/me/grants/${encodeURIComponent(artifactId)}`, {
        method: 'DELETE',
      }),
    onSettled: () => queryClient.invalidateQueries({ queryKey: qk.mcpGrants }),
  });
}
