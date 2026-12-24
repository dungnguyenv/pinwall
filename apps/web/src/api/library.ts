import {
  type InfiniteData,
  keepPreviousData,
  type QueryClient,
  type UseInfiniteQueryResult,
  type UseMutationResult,
  type UseQueryResult,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useMemo } from 'react';
import { type ApiError, api } from './client.ts';
import {
  ArtifactList,
  ArtifactSummary,
  type CreateFolderRequest,
  type CreateProjectRequest,
  Folder,
  FolderList,
  Project,
  ProjectList,
  type RunArtifactActionRequest,
  RunArtifactActionResult,
  TAG_MAX_CHARS,
  TagList,
  tagLength,
  type UpdateArtifactRequest,
  type UpdateFolderRequest,
  type UpdateProjectRequest,
  WebhookList,
} from './dto.ts';
import { type ArtifactFilter, qk, type TagFilter } from './keys.ts';

/** Artifacts per page of a library list: a multiple of 2, 3, 4 and 6 columns. */
export const ARTIFACT_PAGE_SIZE = 48;
/** The longest project instructions the server accepts. */
export const INSTRUCTIONS_MAX = 20_000;
/** The longest search term the server accepts. */
export const SEARCH_MAX_CHARS = 256;

const SIDEBAR_PROJECTS = 200;
const SIDEBAR_RECENT = 8;
const SEARCH_PREVIEW = 8;

/** Active projects, or the archived ones; the default project comes first. */
export function listProjects(p: {
  archived: boolean;
  cursor?: string | null;
  limit?: number;
}): Promise<ProjectList> {
  return api('/projects', {
    query: { archived: p.archived, cursor: p.cursor, limit: p.limit },
    schema: ProjectList,
  });
}

export function createProject(body: CreateProjectRequest): Promise<Project> {
  return api('/projects', { method: 'POST', body, schema: Project });
}

export function getProject(id: string): Promise<Project> {
  return api(`/projects/${encodeURIComponent(id)}`, { schema: Project });
}

/** Renames, rewrites the instructions of, archives or unarchives a project. */
export function updateProject(id: string, body: UpdateProjectRequest): Promise<Project> {
  return api(`/projects/${encodeURIComponent(id)}`, { method: 'PATCH', body, schema: Project });
}

export function getArtifact(id: string): Promise<ArtifactSummary> {
  return api(`/artifacts/${encodeURIComponent(id)}`, { schema: ArtifactSummary });
}

/**
 * Artifacts, the latest updated first; with `q`, the best matches first. With
 * `folderId`, those in that folder, or with `'none'` those in no folder; with
 * `tag`, those that carry it.
 */
export function listArtifacts(p: {
  projectId?: string;
  folderId?: string;
  tag?: string;
  q?: string;
  cursor?: string | null;
  limit?: number;
}): Promise<ArtifactList> {
  return api('/artifacts', {
    query: {
      project_id: p.projectId,
      folder_id: p.folderId,
      tag: p.tag,
      q: p.q,
      cursor: p.cursor,
      limit: p.limit,
    },
    schema: ArtifactList,
  });
}

/** Renames, moves, files or retags an artifact: only the fields given change. */
export function updateArtifact(id: string, body: UpdateArtifactRequest): Promise<ArtifactSummary> {
  return api(`/artifacts/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body,
    schema: ArtifactSummary,
  });
}

/**
 * The tags of the artifacts a list shows (`folderId` only with `projectId`),
 * the most used first, with how many carry each; at most 100.
 */
export function listTags(f: TagFilter): Promise<TagList> {
  return api('/tags', {
    query: { project_id: f.projectId, folder_id: f.folderId },
    schema: TagList,
  });
}

/** The webhooks an editor may attach to the artifacts of a project, by name and title. */
export function listWebhooks(projectId: string): Promise<WebhookList> {
  return api('/webhooks', { query: { project_id: projectId }, schema: WebhookList });
}

/**
 * Sends the artifact's webhook action for the version in `body`. The same
 * idempotency key on a retry never starts the workflow twice.
 */
export function runArtifactAction(
  id: string,
  body: RunArtifactActionRequest,
): Promise<RunArtifactActionResult> {
  return api(`/artifacts/${encodeURIComponent(id)}/action`, {
    method: 'POST',
    body,
    schema: RunArtifactActionResult,
  });
}

/** Every folder of a project, by name, with how many artifacts each holds. */
export function listFolders(projectId: string): Promise<FolderList> {
  return api(`/projects/${encodeURIComponent(projectId)}/folders`, { schema: FolderList });
}

export function createFolder(projectId: string, body: CreateFolderRequest): Promise<Folder> {
  return api(`/projects/${encodeURIComponent(projectId)}/folders`, {
    method: 'POST',
    body,
    schema: Folder,
  });
}

export function renameFolder(id: string, body: UpdateFolderRequest): Promise<Folder> {
  return api(`/folders/${encodeURIComponent(id)}`, { method: 'PATCH', body, schema: Folder });
}

/** Deletes a folder; its artifacts move to the top of the project. */
export function deleteFolder(id: string): Promise<void> {
  return api(`/folders/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

/** The artifacts the signed-in person opened last, the latest first. */
export function listRecent(limit: number): Promise<ArtifactList> {
  return api('/artifacts/recent', { query: { limit }, schema: ArtifactList });
}

/** The sidebar's projects: the first 200, active or archived; with `enabled: false` it is not read. */
export function useProjects(
  archived: boolean,
  o: { enabled?: boolean } = {},
): UseQueryResult<ProjectList, ApiError> {
  return useQuery<ProjectList, ApiError>({
    queryKey: qk.projects(archived),
    queryFn: () => listProjects({ archived, limit: SIDEBAR_PROJECTS }),
    enabled: o.enabled,
  });
}

/** Active project names by id, for lists that mix the artifacts of several projects. */
export function useProjectNames(): Map<string, string> {
  const projects = useProjects(false);
  return useMemo(
    () => new Map((projects.data?.items ?? []).map((project) => [project.id, project.name])),
    [projects.data],
  );
}

export function useRecent(): UseQueryResult<ArtifactList, ApiError> {
  return useQuery<ArtifactList, ApiError>({
    queryKey: qk.recent,
    queryFn: () => listRecent(SIDEBAR_RECENT),
  });
}

/**
 * The first matches for `q`, for the search dialog. Runs only for a term with
 * something besides spaces; the caller debounces typing.
 */
export function useArtifactSearch(q: string): UseQueryResult<ArtifactList, ApiError> {
  const term = q.trim();
  return useQuery<ArtifactList, ApiError>({
    queryKey: qk.search(term),
    queryFn: () => listArtifacts({ q: term, limit: SEARCH_PREVIEW }),
    enabled: term !== '',
    // The last results stay up while the next ones load, so the list does not flicker.
    placeholderData: keepPreviousData,
  });
}

/** Creates a project, then refreshes the project list and caches the new project. */
export function useCreateProject(): UseMutationResult<Project, ApiError, CreateProjectRequest> {
  const queryClient = useQueryClient();
  return useMutation<Project, ApiError, CreateProjectRequest>({
    mutationFn: createProject,
    onSuccess: (project) => {
      queryClient.setQueryData(qk.project(project.id), project);
      return queryClient.invalidateQueries({ queryKey: qk.projects(false) });
    },
  });
}

/** One project; with `enabled: false` it is not read (default: it is). */
export function useProject(
  id: string,
  o: { enabled?: boolean } = {},
): UseQueryResult<Project, ApiError> {
  return useQuery<Project, ApiError>({
    queryKey: qk.project(id),
    queryFn: () => getProject(id),
    enabled: o.enabled,
  });
}

/**
 * Changes a project. The answer replaces the cached project and the project
 * lists refresh, so the sidebar moves or renames it. Archiving or unarchiving
 * also refreshes every artifact list, since archived projects' artifacts
 * leave All artifacts and search.
 */
export function useUpdateProject(
  id: string,
): UseMutationResult<Project, ApiError, UpdateProjectRequest> {
  const queryClient = useQueryClient();
  return useMutation<Project, ApiError, UpdateProjectRequest>({
    mutationFn: (body) => updateProject(id, body),
    onSuccess: (project, body) => {
      queryClient.setQueryData(qk.project(id), project);
      const refreshes = [queryClient.invalidateQueries({ queryKey: qk.projectLists })];
      if (body.archived !== undefined) {
        refreshes.push(queryClient.invalidateQueries({ queryKey: qk.artifactLists }));
      }
      return Promise.all(refreshes);
    },
  });
}

/**
 * A library list, a page of 48 at a time: one project's artifacts, a search's
 * matches, or every artifact of the active projects, each narrowed to a tag
 * when one is given. A blank `q` searches for nothing, so it sends no request,
 * and neither does a tag no artifact can carry.
 */
export function useArtifacts(
  f: ArtifactFilter,
): UseInfiniteQueryResult<InfiniteData<ArtifactList>, ApiError> {
  const filter: ArtifactFilter = {};
  if (f.projectId !== undefined) filter.projectId = f.projectId;
  if (f.folderId !== undefined) filter.folderId = f.folderId;
  if (f.tag !== undefined) filter.tag = f.tag;
  if (f.q !== undefined) filter.q = f.q.trim().slice(0, SEARCH_MAX_CHARS);
  return useInfiniteQuery<
    ArtifactList,
    ApiError,
    InfiniteData<ArtifactList>,
    ReturnType<typeof qk.artifacts>,
    string | null
  >({
    queryKey: qk.artifacts(filter),
    queryFn: ({ pageParam }) =>
      // A tag longer than any tag can be (an address typed by hand) has no artifacts; the
      // server would refuse it as a bad tag.
      filter.tag !== undefined && tagLength(filter.tag) > TAG_MAX_CHARS
        ? Promise.resolve({ items: [], next_cursor: null })
        : listArtifacts({ ...filter, cursor: pageParam, limit: ARTIFACT_PAGE_SIZE }),
    initialPageParam: null,
    getNextPageParam: (last) => last.next_cursor,
    enabled: filter.q !== '',
  });
}

export function useArtifact(id: string): UseQueryResult<ArtifactSummary, ApiError> {
  return useQuery<ArtifactSummary, ApiError>({
    queryKey: qk.artifact(id),
    queryFn: () => getArtifact(id),
  });
}

/**
 * The tags of what a library list shows, with their counts, the most used
 * first; with `enabled: false` they are not read (default: they are).
 */
export function useTags(
  f: TagFilter,
  o: { enabled?: boolean } = {},
): UseQueryResult<TagList, ApiError> {
  const filter: TagFilter = {};
  if (f.projectId !== undefined) filter.projectId = f.projectId;
  if (f.folderId !== undefined) filter.folderId = f.folderId;
  return useQuery<TagList, ApiError>({
    queryKey: qk.tags(filter),
    queryFn: () => listTags(filter),
    enabled: o.enabled,
  });
}

/** A project's folders, by name; with `enabled: false` they are not read (default: they are). */
export function useFolders(
  projectId: string,
  o: { enabled?: boolean } = {},
): UseQueryResult<FolderList, ApiError> {
  return useQuery<FolderList, ApiError>({
    queryKey: qk.folders(projectId),
    queryFn: () => listFolders(projectId),
    enabled: o.enabled,
  });
}

/** Makes a folder in the project, then refreshes its folders. */
export function useCreateFolder(
  projectId: string,
): UseMutationResult<Folder, ApiError, CreateFolderRequest> {
  const queryClient = useQueryClient();
  return useMutation<Folder, ApiError, CreateFolderRequest>({
    mutationFn: (body) => createFolder(projectId, body),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: qk.folders(projectId) }),
  });
}

/**
 * Renames a folder of the project. Its folders refresh, and so does every
 * artifact read, since an artifact shows the name of its folder.
 */
export function useRenameFolder(
  projectId: string,
): UseMutationResult<Folder, ApiError, { id: string } & UpdateFolderRequest> {
  const queryClient = useQueryClient();
  return useMutation<Folder, ApiError, { id: string } & UpdateFolderRequest>({
    mutationFn: ({ id, ...body }) => renameFolder(id, body),
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: qk.folders(projectId) }),
        queryClient.invalidateQueries({ queryKey: qk.artifactLists }),
        queryClient.invalidateQueries({ queryKey: qk.artifactReads }),
      ]),
  });
}

/**
 * What a deleted folder of the project changes: its artifacts moved to the top
 * of the project, so the project's folders and every artifact list and read
 * refresh. Not awaited: the page that showed the folder is left at once.
 */
export function refreshAfterFolderDelete(queryClient: QueryClient, projectId: string): void {
  void queryClient.invalidateQueries({ queryKey: qk.folders(projectId) });
  void queryClient.invalidateQueries({ queryKey: qk.artifactLists });
  void queryClient.invalidateQueries({ queryKey: qk.artifactReads });
}

/**
 * Replaces an artifact's tags with `tags`, which the server stores as
 * `normalizeTag` shows them. The answer replaces the cached artifact; every
 * artifact list and tag count refreshes.
 */
export function useEditTags(
  artifact: Pick<ArtifactSummary, 'id'>,
): UseMutationResult<ArtifactSummary, ApiError, string[]> {
  const queryClient = useQueryClient();
  return useMutation<ArtifactSummary, ApiError, string[]>({
    mutationFn: (tags) => updateArtifact(artifact.id, { tags }),
    onSuccess: (updated) => {
      queryClient.setQueryData(qk.artifact(updated.id), updated);
      return queryClient.invalidateQueries({ queryKey: qk.artifactLists });
    },
  });
}

/** Where an artifact goes: a project, and one of its folders or with `null` its top. */
export interface MoveTarget {
  project: Project;
  folderId: string | null;
}

/**
 * Moves an artifact to a folder of its project or of another one, or to the top of either. The
 * answer replaces the cached artifact; the lists, the projects' artifact counts and both projects'
 * folder counts refresh.
 */
export function useMoveArtifact(
  artifact: Pick<ArtifactSummary, 'id' | 'project_id'>,
): UseMutationResult<ArtifactSummary, ApiError, MoveTarget> {
  const queryClient = useQueryClient();
  const from = artifact.project_id;
  return useMutation<ArtifactSummary, ApiError, MoveTarget>({
    mutationFn: ({ project, folderId }) =>
      updateArtifact(artifact.id, {
        ...(project.id === from ? {} : { project_id: project.id }),
        folder_id: folderId,
      }),
    onSuccess: (updated, { project }) => {
      const refreshes = [
        queryClient.invalidateQueries({ queryKey: qk.artifactLists }),
        queryClient.invalidateQueries({ queryKey: qk.folders(from) }),
      ];
      if (project.id !== from) {
        // Before the artifact says it is there: the person's rights on it come from their role in
        // the project, and without one the review would hide this dialog before it can finish.
        queryClient.setQueryData<Project>(qk.project(project.id), (known) => known ?? project);
        refreshes.push(
          queryClient.invalidateQueries({ queryKey: qk.folders(project.id) }),
          queryClient.invalidateQueries({ queryKey: qk.projectLists }),
          queryClient.invalidateQueries({ queryKey: qk.project(from) }),
          queryClient.invalidateQueries({ queryKey: qk.project(project.id) }),
        );
      }
      queryClient.setQueryData(qk.artifact(updated.id), updated);
      return Promise.all(refreshes);
    },
  });
}
