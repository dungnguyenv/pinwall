import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { ArtifactSummary } from '../api/dto.ts';
import { reviewPath } from '../api/versions.ts';
import { ArtifactMeta, ArtifactPlace, ArtifactSignals } from './artifact-meta.tsx';
import { ArtifactThumb } from './artifact-thumb.tsx';
import { TagChips } from './tags/tag-chips.tsx';

/**
 * One artifact in the list view: the same facts as a card, in a row. The
 * signals sit at the end of the row on wide screens and under the name on
 * phones. `projectName` is given where artifacts of several projects or folders mix. As
 * on a card, the link's name is everything the row shows, the artifact's name
 * first (WCAG 2.5.3, Label in Name). When `menu` is given, it sits vertically
 * centered on the right as a sibling outside the link.
 */
export function ArtifactRow({
  artifact,
  projectName,
  href = reviewPath(artifact.id),
  menu,
}: {
  artifact: ArtifactSummary;
  projectName?: string;
  /** Primary click destination; defaults to the latest review URL. */
  href?: string;
  /** Action menu centered on the right edge of the row, outside the row link. */
  menu?: ReactNode;
}) {
  return (
    <div className="group flex items-center gap-1 rounded-lg transition-colors hover:bg-surface-muted">
      <Link
        to={href}
        className="grid min-w-0 flex-1 grid-cols-[4.5rem_minmax(0,1fr)] items-center gap-x-4 gap-y-1 rounded-lg px-2 py-2 outline-offset-0 sm:grid-cols-[5.5rem_minmax(0,1fr)_auto]"
      >
        <div className="row-span-2 sm:row-span-1">
          <ArtifactThumb artifact={artifact} size="row" />
        </div>
        <span className="flex min-w-0 flex-col">
          <span title={artifact.name} className="truncate font-medium text-base text-fg">
            {artifact.name}
          </span>{' '}
          {projectName ? <ArtifactPlace artifact={artifact} projectName={projectName} /> : null}{' '}
          <ArtifactMeta artifact={artifact} /> <TagChips tags={artifact.tags} className="mt-1" />
        </span>{' '}
        <ArtifactSignals
          artifact={artifact}
          className="col-start-2 justify-self-start sm:col-start-3 sm:row-start-1"
        />
      </Link>
      {menu ? <div className="shrink-0 pr-1.5">{menu}</div> : null}
    </div>
  );
}
