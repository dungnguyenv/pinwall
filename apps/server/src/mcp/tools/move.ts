import { z } from 'zod';
import type { AppDeps } from '../../deps.ts';
import { updateArtifact } from '../../domain/artifact-edit.ts';
import { getArtifact } from '../../domain/artifacts.ts';
import { findFolder } from '../../domain/folders.ts';
import { getProject } from '../../domain/projects.ts';
import { type Scope, scopeForUser } from '../../domain/spaces.ts';
import { conflict, notFound } from '../../lib/errors.ts';
import { t } from '../../lib/i18n.ts';
import { DESCRIPTIONS, FIELDS } from '../descriptions.ts';
import { flatten } from '../format.ts';
import { errorMessage, errorResult, runTool } from '../results.ts';
import type { ToolModule } from '../server.ts';

/** `move_artifacts` takes at most this many artifacts, as `resolve_comments` does threads. */
const MOVE_LIMIT = 50;

const MoveArtifactsIn = z.object({
  artifact_ids: z
    .array(z.string().min(1).max(100))
    .min(1)
    .max(MOVE_LIMIT)
    .describe(`The artifacts to move (art_...), 1 to ${MOVE_LIMIT}. Each is handled on its own.`),
  project_id: z.string().min(1).max(100).describe(`Where they go. ${FIELDS.projectId}`),
  folder: z
    .string()
    .max(100)
    .optional()
    .describe(
      'An existing folder of that project to put them in, by name; "" for the top of the ' +
        'project. Without it, artifacts from another project go to the top.',
    ),
});

/**
 * The folder of the project `projectId` that `name` names: none asked for (undefined), the top of
 * the project (null) for `""`, else the folder itself (404 when the project has none so named).
 */
async function targetFolder(
  deps: AppDeps,
  scope: Scope,
  projectId: string,
  name: string | undefined,
): Promise<{ id: string; name: string } | null | undefined> {
  if (name === undefined) return undefined;
  if (name.trim() === '') return null;
  const folder = await findFolder(deps.db.db, scope, projectId, name);
  if (folder === null) {
    throw notFound(t('mcp.artifacts.noFolder', { name: flatten(name.trim()) }), {
      field: 'folder',
    });
  }
  return folder;
}

/**
 * Moving artifacts between projects and folders. It goes through `updateArtifact`, as the REST
 * API's `PATCH` does, so who may move what, and where to, is the same.
 */
export const moveTools: ToolModule = (server, ctx) => {
  const { deps, auth } = ctx;

  server.registerTool(
    'move_artifacts',
    {
      ...DESCRIPTIONS.move_artifacts,
      inputSchema: MoveArtifactsIn,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    runTool(ctx, async (a: z.output<typeof MoveArtifactsIn>) => {
      const { db } = deps.db;
      const scope = scopeForUser(deps, auth.user);
      // What every artifact would fail on is said once, before any of them moves.
      const project = await getProject(db, scope, a.project_id);
      if (project.archived_at !== null) throw conflict(t('project.archived'));
      const folder = await targetFolder(deps, scope, project.id, a.folder);

      const lines: string[] = [];
      let moved = 0;
      let failed = 0;
      for (const artifactId of a.artifact_ids) {
        const id = flatten(artifactId);
        try {
          const before = await getArtifact(db, scope, artifactId, deps.clock.now());
          const source = await getProject(db, scope, before.project_id);
          const after = await updateArtifact(deps, scope, artifactId, {
            projectId: project.id,
            ...(folder === undefined ? {} : { folderId: folder?.id ?? null }),
          });
          const name = flatten(after.name);
          if (after.project_id === before.project_id && after.folder_id === before.folder_id) {
            lines.push(t('mcp.move.already', { id, name }));
            continue;
          }
          moved += 1;
          // Where it was, so that a mistake can be undone.
          lines.push(
            t('mcp.move.moved', { id, name, from: flatten(source.name), from_id: source.id }),
          );
        } catch (err) {
          failed += 1;
          lines.push(t('mcp.move.failed', { id, message: errorMessage(ctx, err) }));
        }
      }

      const where = folder ? `${flatten(project.name)} / ${flatten(folder.name)}` : project.name;
      const text = [
        t('mcp.move.summary', {
          ok: moved,
          count: a.artifact_ids.length,
          place: `${flatten(where)} (${project.id})`,
        }),
        ...lines,
      ].join('\n');
      // Only a call in which every artifact failed is an error; the lines say why for each.
      return failed === a.artifact_ids.length ? errorResult(text) : text;
    }),
  );
};
