import { CircleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { cn } from '../ui/index.ts';

/** A line above the text that stays until what it is about has changed. */
export function Notice({
  tone,
  children,
  actions,
}: {
  tone: 'warning' | 'danger';
  children: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <div
      role="alert"
      className={cn(
        'flex shrink-0 flex-wrap items-center gap-x-4 gap-y-2 border-border border-b px-3 py-2 text-sm md:px-4',
        tone === 'warning' ? 'bg-warning-soft text-warning' : 'bg-danger-soft text-danger',
      )}
    >
      <div className="flex min-w-0 flex-1 basis-64 items-start gap-2">
        <CircleAlert aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <span className="min-w-0">{children}</span>
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}
