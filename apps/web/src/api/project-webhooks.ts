import {
  type UseMutationResult,
  type UseQueryResult,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { type ApiError, api, isApiError } from './client.ts';
import {
  type CreateProjectWebhookRequest,
  ProjectWebhook,
  ProjectWebhookList,
  type UpdateProjectWebhookRequest,
} from './dto.ts';
import { qk } from './keys.ts';

/*
 * The webhooks a project's owner adds, in `personal` mode and only where the public configuration
 * has `project_webhooks`. The server never returns their URL, headers or body.
 */

const webhooksPath = (projectId: string) => `/projects/${encodeURIComponent(projectId)}/webhooks`;
const webhookPath = (projectId: string, name: string) =>
  `${webhooksPath(projectId)}/${encodeURIComponent(name)}`;

export function useProjectWebhooks(
  projectId: string,
): UseQueryResult<ProjectWebhookList, ApiError> {
  return useQuery<ProjectWebhookList, ApiError>({
    queryKey: qk.projectWebhooks(projectId),
    queryFn: () => api(webhooksPath(projectId), { schema: ProjectWebhookList }),
    staleTime: 0,
  });
}

/** What to save: a new webhook, or changes to the one called `name`. */
export type WebhookSave =
  | { name: null; body: CreateProjectWebhookRequest }
  | { name: string; body: UpdateProjectWebhookRequest };

/** Reads again what shows a project's webhooks: the owner's list, the picker, and every button. */
function useRefresh(projectId: string): () => Promise<unknown> {
  const queryClient = useQueryClient();
  return () => {
    void queryClient.invalidateQueries({ queryKey: qk.webhooks(projectId) });
    void queryClient.invalidateQueries({ queryKey: qk.artifactReads });
    void queryClient.invalidateQueries({ queryKey: qk.artifactLists });
    return queryClient.invalidateQueries({ queryKey: qk.projectWebhooks(projectId) });
  };
}

export function useSaveProjectWebhook(
  projectId: string,
): UseMutationResult<ProjectWebhook, ApiError, WebhookSave> {
  const refresh = useRefresh(projectId);
  return useMutation<ProjectWebhook, ApiError, WebhookSave>({
    mutationFn: ({ name, body }) =>
      name === null
        ? api(webhooksPath(projectId), { method: 'POST', body, schema: ProjectWebhook })
        : api(webhookPath(projectId, name), { method: 'PATCH', body, schema: ProjectWebhook }),
    onSuccess: refresh,
  });
}

export function useRemoveProjectWebhook(
  projectId: string,
): UseMutationResult<void, ApiError, string> {
  const refresh = useRefresh(projectId);
  return useMutation<void, ApiError, string>({
    mutationFn: (name) => api(webhookPath(projectId, name), { method: 'DELETE' }),
    onSuccess: refresh,
  });
}

const FIELDS = ['url', 'headers', 'body'] as const;
export type WebhookField = (typeof FIELDS)[number];

/** The part of the request a refusal is about, or null when it is about none of them. */
export function webhookErrorField(e: unknown): WebhookField | null {
  if (!isApiError(e) || e.status !== 400) return null;
  return FIELDS.find((field) => field === e.details?.field) ?? null;
}
