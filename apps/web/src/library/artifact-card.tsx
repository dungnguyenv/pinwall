import { Link } from 'react-router';
import type { ArtifactSummary } from '../api/dto.ts';
import { ArtifactMeta, ArtifactPlace, ArtifactSignals } from './artifact-meta.tsx';
import { ArtifactThumb } from './artifact-thumb.tsx';
import { TagChips } from './tags/tag-chips.tsx';

/**
 * One artifact in the grid: its picture, then where it sits when `projectName`
 * is given, its name, what changed when, and its first tags.
 * The whole card is a single link. Its name is everything it shows, the
 * artifact's name first, so what a person sees is what a voice command or a
 * screen reader gets (WCAG 2.5.3, Label in Name).
 */
export function ArtifactCard({
  artifact,
  projectName,
}: {
  artifact: ArtifactSummary;
  /** Given where artifacts of several projects or folders mix. */
  projectName?: string;
}) {
  return (
    <Link
      to={`/a/${encodeURIComponent(artifact.id)}`}
      className="group flex h-full flex-col overflow-hidden rounded-lg border border-border bg-surface shadow-card transition-[border-color,box-shadow] duration-(--duration-base) hover:border-border-strong/45 hover:shadow-popover"
    >
      <div className="border-border border-b">
        <ArtifactThumb artifact={artifact} size="card" />
      </div>
      <div className="flex min-w-0 flex-1 flex-col gap-1 px-3.5 pt-3 pb-3.5">
        <span title={artifact.name} className="truncate font-medium text-base text-fg">
          {artifact.name}
        </span>{' '}
        {projectName ? <ArtifactPlace artifact={artifact} projectName={projectName} /> : null}{' '}
        <span className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <ArtifactMeta artifact={artifact} /> <ArtifactSignals artifact={artifact} />
        </span>{' '}
        <TagChips tags={artifact.tags} className="mt-1" />
      </div>
    </Link>
  );
}
