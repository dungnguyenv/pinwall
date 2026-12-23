import {
  type ExternalAction,
  ExternalLinkAction,
  ExternalLinks,
  ExternalWebhookAction,
  isWebhookAction,
} from '@pinwall/shared';
import { z } from 'zod';
import { toArtifactSummary } from '../../api/artifacts.ts';
import type { ArtifactRow } from '../../db/schema.ts';
import type { AppDeps } from '../../deps.ts';
import { updateArtifact } from '../../domain/artifact-edit.ts';
import { getArtifact } from '../../domain/artifacts.ts';
import { type Scope, scopeForUser } from '../../domain/spaces.ts';
import { AppError, badRequest } from '../../lib/errors.ts';
import { t } from '../../lib/i18n.ts';
import { DESCRIPTIONS, FIELDS } from '../descriptions.ts';
import { describeAction, describeLinks } from '../format.ts';
import { runTool } from '../results.ts';
import type { ToolModule } from '../server.ts';

/** A flat object for a link, a webhook and a removal, as some clients handle `oneOf` badly. */
const SetExternalActionIn = z.object({
  artifact_id: z.string().min(1).max(100).describe(FIELDS.artifactId),
  label: ExternalLinkAction.shape.label
    .optional()
    .describe('The text of the button, at most 64 characters. Needed with url or webhook.'),
  url: ExternalLinkAction.shape.url
    .optional()
    .describe('Makes a button that opens this http(s) URL, without a user name or password in it.'),
  webhook: ExternalWebhookAction.shape.webhook
    .optional()
    .describe('Makes a button that sends this webhook: a name, as get_project lists them.'),
  remove: z.boolean().optional().describe('true removes the button. Pass nothing else with it.'),
});
type SetExternalActionArgs = z.output<typeof SetExternalActionIn>;

const SetExternalLinksIn = z.object({
  artifact_id: z.string().min(1).max(100).describe(FIELDS.artifactId),
  // Required, so that a call that forgets it is refused and never clears the list.
  links: ExternalLinks.describe(
    'The whole list in the order to show, at most 10: a label of at most 64 characters and an ' +
      'http(s) URL each. [] removes them all.',
  ),
});

/**
 * The action the arguments name, or null to remove it. A removal has to be asked for: a call that
 * forgets a field is refused, and never takes a button away.
 */
function actionFromArgs({
  label,
  url,
  webhook,
  remove,
}: SetExternalActionArgs): ExternalAction | null {
  const given = [url !== undefined, webhook !== undefined, remove === true].filter(Boolean);
  if (given.length !== 1) throw badRequest(t('mcp.action.oneOf'));
  if (remove === true) {
    if (label !== undefined) throw badRequest(t('mcp.action.removeAlone'), { field: 'label' });
    return null;
  }
  if (label === undefined) throw badRequest(t('mcp.action.needLabel'), { field: 'label' });
  if (url !== undefined) return { label, url };
  if (webhook !== undefined) return { label, webhook };
  throw badRequest(t('mcp.action.oneOf'));
}

async function summaryOf(deps: AppDeps, scope: Scope, row: ArtifactRow) {
  const [summary] = await toArtifactSummary(deps, scope, [row]);
  if (summary === undefined) throw new Error(`no summary for artifact ${row.id}`);
  return summary;
}

/** An artifact's action in words, or null when it has none, its links and its review link. */
async function shownAction(deps: AppDeps, scope: Scope, row: ArtifactRow) {
  const summary = await summaryOf(deps, scope, row);
  const { external_action: action, external_links: externalLinks = [], links } = summary;
  return {
    text: action === undefined ? null : describeAction(action),
    externalLinks: describeLinks(externalLinks),
    review: links.review,
  };
}

/**
 * The tools for an artifact's external action, the button of the review page, and for the links
 * beside it. They change the artifact through `updateArtifact`, as `PATCH /artifacts/{id}` does,
 * so permissions and the check of a webhook are the same. No tool presses the button: a person
 * does.
 */
export const actionTools: ToolModule = (server, ctx) => {
  const { deps, auth } = ctx;
  const scope = scopeForUser(deps, auth.user);

  server.registerTool(
    'set_external_action',
    {
      ...DESCRIPTIONS.set_external_action,
      inputSchema: SetExternalActionIn,
      annotations: {
        readOnlyHint: false,
        // It can replace or remove a button someone else set.
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    runTool(
      ctx,
      async (a: SetExternalActionArgs) => {
        const externalAction = actionFromArgs(a);
        // Read before the change, so that the answer can say what is gone.
        const row = await getArtifact(deps.db.db, scope, a.artifact_id, deps.clock.now());
        const before = await shownAction(deps, scope, row);
        const changed = await updateArtifact(deps, scope, row.id, { externalAction });
        const after = await shownAction(deps, scope, changed);

        const id = row.id;
        const lines: string[] = [];
        if (after.text !== null) {
          lines.push(t('mcp.action.set', { id, action: after.text }));
          if (before.text !== null && before.text !== after.text) {
            lines.push(t('mcp.action.replaced', { action: before.text }));
          }
        } else if (before.text !== null) {
          lines.push(t('mcp.action.removed', { id }), t('mcp.action.was', { action: before.text }));
        } else {
          lines.push(t('mcp.action.none', { id }));
          // The page shows these as buttons too, so the one to remove may be among them.
          if (after.externalLinks.length > 0) {
            lines.push(t('mcp.action.linksStay'), ...after.externalLinks);
          }
        }
        return [...lines, t('mcp.action.review', { url: after.review })].join('\n');
      },
      {
        // A webhook the project may not use: where to find the ones it may.
        appendix: async (err, a) => {
          if (!(err instanceof AppError) || err.details?.field !== 'external_action') return null;
          const row = await getArtifact(deps.db.db, scope, a.artifact_id, deps.clock.now());
          return t('mcp.action.listWebhooks', { project_id: row.project_id });
        },
      },
    ),
  );

  server.registerTool(
    'set_external_links',
    {
      ...DESCRIPTIONS.set_external_links,
      inputSchema: SetExternalLinksIn,
      annotations: {
        readOnlyHint: false,
        // It can replace or remove links someone else set.
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    runTool(ctx, async (a: z.output<typeof SetExternalLinksIn>) => {
      // Read before the change, so that the answer can say what is gone.
      const row = await getArtifact(deps.db.db, scope, a.artifact_id, deps.clock.now());
      const before = describeLinks((await summaryOf(deps, scope, row)).external_links ?? []);
      const changed = await updateArtifact(deps, scope, row.id, { externalLinks: a.links });
      const summary = await summaryOf(deps, scope, changed);
      const after = describeLinks(summary.external_links ?? []);
      const action = summary.external_action;

      const id = row.id;
      const lines: string[] = [];
      if (after.length > 0) {
        lines.push(t('mcp.links.set', { id, count: after.length }), ...after);
        if (before.length > 0 && before.join('\n') !== after.join('\n')) {
          lines.push(t('mcp.links.replaced'), ...before);
        }
      } else if (before.length > 0) {
        lines.push(t('mcp.links.removed', { id }), ...before);
      } else {
        lines.push(t('mcp.links.none', { id }));
      }
      // The page shows a link in the action among these, so say that this call left it there.
      if (action !== undefined && !isWebhookAction(action)) {
        lines.push(t('mcp.links.buttonStays', { action: describeAction(action) }));
      }
      return [...lines, t('mcp.action.review', { url: summary.links.review })].join('\n');
    }),
  );
};
