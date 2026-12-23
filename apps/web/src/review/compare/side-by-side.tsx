import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { ArtifactSummary, VersionSummary } from '../../api/dto.ts';
import { formatRelativeTime } from '../../lib/format.ts';
import { versionBy } from '../version-by.ts';
import {
  type ComparedFrame,
  ComparedFrameView,
  NoSyncNote,
  useComparedFrames,
} from './compared-frames.tsx';

/**
 * The two versions next to each other, each in half the width under its
 * number; on phones one above the other. Whichever page the pointer or focus
 * is on leads, and the other scrolls with it while `sync` is on.
 */
export function SideBySide({
  artifact,
  pair,
  versions,
  meId,
  sync,
}: {
  artifact: ArtifactSummary;
  pair: { from: number; to: number };
  versions: VersionSummary[];
  meId: string | null;
  sync: boolean;
}) {
  const frames = useComparedFrames(artifact.id, pair, sync);
  return (
    <div className="relative grid size-full grid-cols-2 gap-px bg-border max-md:grid-cols-1 max-md:grid-rows-2">
      {(['from', 'to'] as const).map((side) => (
        <Pane
          key={side}
          artifact={artifact}
          frame={frames[side]}
          version={versions.find((v) => v.number === frames[side].n)}
          meId={meId}
          onLead={() => frames.lead(side)}
        />
      ))}
      {sync && frames.blocked !== null ? <NoSyncNote reason={frames.blocked} /> : null}
    </div>
  );
}

function Pane({
  artifact,
  frame,
  version,
  meId,
  onLead,
}: {
  artifact: ArtifactSummary;
  frame: ComparedFrame;
  version: VersionSummary | undefined;
  meId: string | null;
  onLead(): void;
}) {
  const { t } = useTranslation();
  const labelId = useId();
  return (
    <section
      aria-labelledby={labelId}
      onPointerEnter={onLead}
      onFocus={onLead}
      className="flex min-h-0 min-w-0 flex-col bg-surface-muted"
    >
      <div className="flex h-8 shrink-0 items-center gap-2 border-border border-b bg-canvas px-3">
        <span id={labelId} className="font-semibold text-fg text-sm tabular-nums">
          {t('web.compare.version', { number: frame.n })}
        </span>
        {version ? (
          <span className="truncate text-fg-muted text-xs">
            {t('web.review.versionMeta', {
              time: formatRelativeTime(version.created_at),
              by: versionBy(t, version, meId),
            })}
          </span>
        ) : null}
      </div>
      <div className="relative min-h-0 flex-1">
        <ComparedFrameView artifact={artifact} frame={frame} />
      </div>
    </section>
  );
}
