import type { InfiniteData, UseInfiniteQueryResult } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, RotateCw, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type ApiError, errorMessage, isApiError } from '../../api/client.ts';
import {
  type ArtifactSummary,
  VERSION_CLEANUP_MAX_TARGETS,
  type VersionCleanupPreview,
  type VersionList,
  type VersionSummary,
} from '../../api/dto.ts';
import { useArtifactRights } from '../../api/spaces.ts';
import {
  bulkDeleteVersions,
  previewVersionCleanup,
  refreshVersions,
  reviewPath,
} from '../../api/versions.ts';
import { formatBytes, formatRelativeTime } from '../../lib/format.ts';
import { useGoTo } from '../../lib/navigation.ts';
import { Badge, Button, Dialog, toast } from '../../ui/index.ts';
import { versionBy } from '../version-by.ts';

export interface ManageVersionsDialogProps {
  artifact: ArtifactSummary;
  shown: number | null;
  meId: string;
  versions: UseInfiniteQueryResult<InfiniteData<VersionList>, ApiError>;
  list: VersionSummary[];
  onOpenChange(open: boolean): void;
}

/**
 * Dialog for selecting and permanently deleting one or more historical versions without
 * opening each version first. Uses the server's read-only cleanup preview before execution so
 * the confirmation step shows exact version numbers, storage impact, comments and pinned shares,
 * and handles stale-preview conflicts cleanly.
 */
export function ManageVersionsDialog({
  artifact,
  shown,
  meId,
  versions,
  list,
  onOpenChange,
}: ManageVersionsDialogProps) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const goTo = useGoTo();
  const rights = useArtifactRights(artifact);

  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [preview, setPreview] = useState<VersionCleanupPreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [ackProtected, setAckProtected] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const versionCount = versions.hasNextPage ? Math.max(list.length, 2) : list.length;
  const selectableNumbers = list
    .filter((v) => !v.is_current && rights.deleteVersion(v, versionCount))
    .map((v) => v.number);
  // If another tab deleted v1 while it was checked, omit it from the next preview.
  const selectedNumbers = selectableNumbers.filter((n) => selected.has(n));
  const tooManyToSelectAll = selectableNumbers.length > VERSION_CLEANUP_MAX_TARGETS;
  const remaining = VERSION_CLEANUP_MAX_TARGETS - selectedNumbers.length;
  const atLimit = remaining === 0;

  function toggleVersion(n: number) {
    const next = new Set(selectedNumbers);
    if (next.has(n)) next.delete(n);
    else next.add(n);
    setSelected(next);
  }

  function selectionLabel() {
    if (atLimit) return t('web.versionsManage.limitReached');
    if (!tooManyToSelectAll) {
      return t('web.versionsManage.selectAll', { count: selectableNumbers.length });
    }
    return selectedNumbers.length === 0
      ? t('web.versionsManage.selectOldest', { count: remaining })
      : t('web.versionsManage.addOldest', { count: remaining });
  }

  function selectLoaded() {
    // The list is newest first. With v101 checked, add v1 through v99 and keep v101.
    const additions = selectableNumbers
      .filter((n) => !selected.has(n))
      .reverse()
      .slice(0, remaining);
    setSelected(new Set([...selectedNumbers, ...additions]));
  }

  async function loadPreview() {
    setPreviewing(true);
    setPreviewError(null);
    setDeleteError(null);
    setAckProtected(false);
    try {
      // Preview includes risky selections so the user can see their impact before opting in.
      const result = await previewVersionCleanup(artifact.id, {
        numbers: selectedNumbers,
        allow_open_comments: true,
        allow_pinned_shares: true,
      });
      // A project role change can leave only part of [v1, v2] eligible. Never confirm a subset.
      if (result.protected.length > 0) {
        setPreview(null);
        setPreviewError(t('web.versionsManage.selectionChanged'));
      } else {
        setPreview(result);
      }
    } catch (caught) {
      setPreview(null);
      setPreviewError(errorMessage(caught, t));
    } finally {
      setPreviewing(false);
    }
  }

  async function confirmDelete(confirmed: VersionCleanupPreview) {
    const numbers = confirmed.targets.map((item) => item.number);
    setDeleting(true);
    setDeleteError(null);
    try {
      const result = await bulkDeleteVersions(artifact.id, {
        numbers,
        allow_open_comments: true,
        allow_pinned_shares: true,
        confirmation_token: confirmed.confirmation_token,
      });
      await refreshVersions(queryClient, artifact.id);
      if (shown !== null && result.deleted_numbers.includes(shown)) {
        goTo(reviewPath(artifact.id));
      }
      onOpenChange(false);
      toast.success(
        t('web.versionsManage.done', {
          count: result.deleted_count,
          versions: result.deleted_numbers
            .map((number) => t('web.artifact.versionShort', { number }))
            .join(', '),
        }),
      );
    } catch (caught) {
      setDeleteError(
        isApiError(caught, 'conflict') ? t('web.versionsManage.stale') : errorMessage(caught, t),
      );
    } finally {
      setDeleting(false);
    }
  }

  const needsProtectedAck =
    preview !== null &&
    (preview.impact.open_thread_count > 0 || preview.impact.active_pinned_share_count > 0);
  const canConfirmDelete =
    preview !== null &&
    deleteError === null &&
    !deleting &&
    !previewing &&
    (!needsProtectedAck || ackProtected);

  const footer =
    preview !== null ? (
      <>
        <Button
          variant="secondary"
          disabled={deleting || previewing}
          onClick={() => {
            setPreview(null);
            setDeleteError(null);
            setAckProtected(false);
          }}
        >
          {t('web.versionsManage.back')}
        </Button>
        <Button
          variant="secondary"
          disabled={deleting || previewing}
          onClick={() => onOpenChange(false)}
        >
          {t('web.common.cancel')}
        </Button>
        {deleteError !== null ? (
          <Button
            variant="secondary"
            disabled={deleting || previewing || selectedNumbers.length === 0}
            leadingIcon={<RotateCw />}
            onClick={() => void loadPreview()}
          >
            {t('web.versionsManage.refreshPreview')}
          </Button>
        ) : null}
        <Button
          variant="danger"
          disabled={!canConfirmDelete}
          loading={deleting}
          leadingIcon={<Trash2 />}
          onClick={() => void confirmDelete(preview)}
        >
          {t('web.versionsManage.confirmButton', { count: preview.targets.length })}
        </Button>
      </>
    ) : (
      <>
        <Button variant="secondary" disabled={previewing} onClick={() => onOpenChange(false)}>
          {t('web.common.cancel')}
        </Button>
        <Button
          variant="danger"
          disabled={selectedNumbers.length === 0 || previewing}
          loading={previewing}
          onClick={() => void loadPreview()}
        >
          {t('web.versionsManage.reviewButton', { count: selectedNumbers.length })}
        </Button>
      </>
    );

  return (
    <Dialog
      open
      onOpenChange={onOpenChange}
      dismissible={!deleting}
      size="lg"
      title={t('web.versionsManage.title')}
      description={t('web.versionsManage.description')}
      footer={footer}
    >
      {preview !== null ? (
        <div className="flex flex-col gap-4">
          <h3 className="font-semibold text-base text-fg">
            {t('web.versionsManage.confirmHeading', { count: preview.targets.length })}
          </h3>
          <div className="rounded-lg border border-border bg-surface-muted/50 p-3.5 text-sm">
            <p className="font-medium text-fg">
              {t('web.versionsManage.confirmVersions', {
                versions: preview.targets
                  .map(({ number }) => t('web.artifact.versionShort', { number }))
                  .join(', '),
              })}
            </p>
            <p className="mt-1 text-fg-muted">
              {t('web.versionsManage.confirmSize', {
                size: formatBytes(preview.impact.quota_bytes),
              })}
            </p>
            {preview.impact.total_thread_count > 0 ? (
              <p className="mt-1 text-fg-muted">
                {t('web.versionsManage.confirmComments', {
                  count: preview.impact.total_thread_count,
                })}
              </p>
            ) : null}
          </div>

          {needsProtectedAck ? (
            <div className="flex flex-col gap-2.5 rounded-lg border border-warning/50 bg-warning/10 p-3.5 text-sm">
              <div className="flex items-start gap-2 text-fg">
                <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-warning" />
                <div className="flex flex-col gap-1">
                  {preview.impact.open_thread_count > 0 ? (
                    <p>
                      {t('web.versionsManage.confirmOpenComments', {
                        count: preview.impact.open_thread_count,
                      })}
                    </p>
                  ) : null}
                  {preview.impact.active_pinned_share_count > 0 ? (
                    <p>
                      {t('web.versionsManage.confirmPinnedShares', {
                        count: preview.impact.active_pinned_share_count,
                      })}
                    </p>
                  ) : null}
                </div>
              </div>
              <label className="flex cursor-pointer items-start gap-2 pt-1 font-medium text-fg">
                <input
                  type="checkbox"
                  className="mt-0.5 size-4 shrink-0 accent-danger"
                  checked={ackProtected}
                  onChange={(e) => setAckProtected(e.target.checked)}
                />
                <span>{t('web.versionsManage.confirmProtectedAck')}</span>
              </label>
            </div>
          ) : null}

          <p className="text-fg-muted text-sm">{t('web.versionsManage.confirmBackups')}</p>

          {deleteError !== null ? (
            <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger text-sm">
              {deleteError}
            </p>
          ) : null}
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {selectableNumbers.length === 0 && !versions.hasNextPage ? (
            <p className="py-4 text-center text-fg-muted text-sm">
              {t('web.versionsManage.empty')}
            </p>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className="text-fg-muted">
                  {t('web.versionsManage.selectedCount', { count: selectedNumbers.length })}
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {selectableNumbers.length > 0 ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={selectLoaded}
                      disabled={
                        previewing || atLimit || selectedNumbers.length === selectableNumbers.length
                      }
                    >
                      {selectionLabel()}
                    </Button>
                  ) : null}
                  {selectedNumbers.length > 0 ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={previewing}
                      onClick={() => setSelected(new Set())}
                    >
                      {t('web.versionsManage.clearSelection')}
                    </Button>
                  ) : null}
                </div>
              </div>

              {tooManyToSelectAll || atLimit ? (
                <p className="text-fg-muted text-xs">
                  {t('web.versionsManage.maxNotice', { max: VERSION_CLEANUP_MAX_TARGETS })}
                </p>
              ) : null}

              <ul className="flex max-h-80 flex-col divide-y divide-border overflow-y-auto rounded-lg border border-border">
                {list.map((v) => {
                  const isCurrent = v.is_current;
                  const canDel = !isCurrent && rights.deleteVersion(v, versionCount);
                  const checked = canDel && selected.has(v.number);
                  const limitReached = !checked && atLimit;
                  return (
                    <li key={v.id} className="px-3 py-2.5">
                      <label
                        className={`flex items-start gap-3 ${canDel ? 'cursor-pointer' : 'cursor-not-allowed opacity-65'}`}
                      >
                        <input
                          type="checkbox"
                          className="mt-1 size-4 shrink-0 accent-danger"
                          checked={checked}
                          disabled={!canDel || limitReached || previewing}
                          onChange={() => toggleVersion(v.number)}
                        />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="font-semibold text-base text-fg tabular-nums">
                              {t('web.artifact.versionShort', { number: v.number })}
                            </span>
                            {isCurrent ? (
                              <Badge tone="accent">
                                {t('web.versionsManage.protectedCurrent')}
                              </Badge>
                            ) : !canDel ? (
                              <Badge>{t('web.versionsManage.protectedForbidden')}</Badge>
                            ) : null}
                            <span className="text-fg-subtle text-xs tabular-nums">
                              {formatBytes(v.total_bytes)}
                            </span>
                          </span>
                          <span className="text-fg-muted text-xs [overflow-wrap:anywhere]">
                            {t('web.review.versionMeta', {
                              time: formatRelativeTime(v.created_at),
                              by: versionBy(t, v, meId),
                            })}
                          </span>
                          {v.message ? (
                            <span className="line-clamp-2 text-fg text-sm [overflow-wrap:anywhere]">
                              {v.message}
                            </span>
                          ) : null}
                        </span>
                      </label>
                    </li>
                  );
                })}
              </ul>

              {versions.hasNextPage ? (
                <div className="flex justify-center">
                  <Button
                    size="sm"
                    variant="secondary"
                    loading={versions.isFetchingNextPage}
                    onClick={() => void versions.fetchNextPage()}
                  >
                    {t('web.library.loadMore')}
                  </Button>
                </div>
              ) : null}
            </>
          )}

          {previewing ? (
            <p role="status" className="text-fg-muted text-sm">
              {t('web.versionsManage.previewLoading')}
            </p>
          ) : null}

          {previewError !== null ? (
            <p role="alert" className="rounded-md bg-danger-soft px-3 py-2 text-danger text-sm">
              {previewError}
            </p>
          ) : null}
        </div>
      )}
    </Dialog>
  );
}
