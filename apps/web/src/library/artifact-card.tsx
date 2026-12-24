import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { ArtifactSummary } from '../api/dto.ts';
import { reviewPath } from '../api/versions.ts';
import { cn } from '../ui/index.ts';
import { ArtifactMeta, ArtifactPlace, ArtifactSignals } from './artifact-meta.tsx';
import { ArtifactThumb } from './artifact-thumb.tsx';
import { TagChips } from './tags/tag-chips.tsx';

/**
 * One artifact in the grid: its picture, then where it sits when `projectName`
 * is given, its name, what changed when, and its first tags.
 * The card body is a single link whose name is everything it shows, the
 * artifact's name first (WCAG 2.5.3, Label in Name). When `menu` is given, it
 * sits beside the title in a separate sibling layer so interactive elements are
 * never nested and clicking the menu cannot navigate the card.
 */
export function ArtifactCard({
  artifact,
  projectName,
  href = reviewPath(artifact.id),
  menu,
}: {
  artifact: ArtifactSummary;
  /** Given where artifacts of several projects or folders mix. */
  projectName?: string;
  /** Primary click destination; defaults to the latest review URL. */
  href?: string;
  /** Action menu positioned on the right of the title row, outside the card link. */
  menu?: ReactNode;
}) {
  return (
    <div className="group relative grid h-full grid-rows-[auto_1fr] overflow-hidden rounded-lg border border-border bg-surface shadow-card transition-[border-color,box-shadow] duration-(--duration-base) hover:border-border-strong/45 hover:shadow-popover">
      <Link
        to={href}
        className="col-start-1 row-span-2 row-start-1 grid min-w-0 grid-rows-subgrid rounded-lg outline-offset-[-2px]"
      >
        <div className="border-border border-b">
          <ArtifactThumb artifact={artifact} size="card" />
        </div>
        <div className="flex min-w-0 flex-col gap-1 px-3.5 pt-3 pb-3.5">
          <span
            title={artifact.name}
            className={cn('truncate font-medium text-base text-fg', menu && 'pr-8')}
          >
            {artifact.name}
          </span>{' '}
          {projectName ? <ArtifactPlace artifact={artifact} projectName={projectName} /> : null}{' '}
          <span className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
            <ArtifactMeta artifact={artifact} /> <ArtifactSignals artifact={artifact} />
          </span>{' '}
          <TagChips tags={artifact.tags} className="mt-1" />
        </div>
      </Link>
      {menu ? (
        <div
          className={cn(
            'pointer-events-none col-start-1 row-start-2 flex items-start justify-end pr-2',
            // Align the 28px button vertically with the 20px title row (above or below ArtifactPlace).
            projectName ? 'pt-[1.875rem]' : 'pt-2',
          )}
        >
          <div className="pointer-events-auto">{menu}</div>
        </div>
      ) : null}
    </div>
  );
}
