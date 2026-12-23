import type { InfiniteData, UseInfiniteQueryResult } from '@tanstack/react-query';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, RotateCw, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type ApiError, errorMessage } from '../../api/client.ts';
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
import { Badge, Button, Dialog, Skeleton, toast } from '../../ui/index.ts';
import { versionBy } from '../version-by.ts';

export interface ManageVersionsDialogProps {
  artifact: ArtifactSummary;
  shown: number | null;
  meId: string;
  versions: UseInfiniteQueryResult<InfiniteData<VersionList>, ApiError>;
  list: VersionSummary[];
  open: boolean;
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
  open,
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

  // Reset transient state each time the dialog opens or closes.
  useEffect(() => {
    if (!open) {
      setSelected(new Set());
      setPreview(null);
      setPreviewError(null);
      setPreviewing(false);
      setAckProtected(false);
      setDeleting(false);
      setDeleteError(null);
    }
  }, [open]);

  const versionCount = versions.hasNextPage ? Math.max(list.length, 2) : list.length;

  const selectableNumbers = useMemo(
    () =>
      list
        .filter((v) => !v.is_current && rights.deleteVersion(v, versionCount))
        .map((v) => v.number),
    [list, rights, versionCount],
  );

  // Drop selected numbers that disappeared after a live update or refresh.
  useEffect(() => {
    const allowed = new Set(selectableNumbers);
    setSelected((prev) => {
      let changed = false;
      for (const n of prev) {
        if (!allowed.has(n)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      return new Set([...prev].filter((n) => allowed.has(n)));
    });
  }, [selectableNumbers]);

  const selectedNumbers = useMemo(() => [...selected].sort((a, b) => b - a), [selected]);

  function toggleVersion(n: number) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(n)) next.delete(n);
      else if (next.size < VERSION_CLEANUP_MAX_TARGETS) next.add(n);
      return next;
    });
  }

  function selectAllLoaded() {
    setSelected(new Set(selectableNumbers.slice(0, VERSION_CLEANUP_MAX_TARGETS)));
  }

  async function loadPreview(numbers: number[]) {
    if (numbers.length === 0) return;
    setPreviewing(true);
    setPreviewError(null);
    setDeleteError(null);
    setAckProtected(false);
    try {
      const result = await previewVersionCleanup(artifact.id, {
        numbers,
        allow_open_comments: true,
        allow_pinned_shares: true,
      });
      setPreview(result);
    } catch (caught) {
      setPreviewError(errorMessage(caught, t));
    } finally {
      setPreviewing(false);
    }
  }

  async function confirmDelete() {
    if (preview === null || deleting) return;
    const numbers = preview.targets.map((item) => item.number);
    if (numbers.length === 0) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const result = await bulkDeleteVersions(artifact.id, {
        numbers,
        allow_open_comments: preview.impact.open_thread_count > 0,
        allow_pinned_shares: preview.impact.active_pinned_share_count > 0,
        confirmation_token: preview.confirmation_token,
      });
      await refreshVersions(queryClient, artifact.id);
      if (shown !== null && result.deleted_numbers.includes(shown)) {
        goTo(reviewPath(artifact.id));
      }
      onOpenChange(false);
      toast.success(
        t('web.versionsManage.done', {
          count: result.deleted_count,
          versions: result.deleted_numbers.map((n) => `v${n}`).join(', '),
        }),
      );
    } catch (caught) {
      setDeleteError(errorMessage(caught, t));
    } finally {
      setDeleting(false);
    }
  }

  const needsProtectedAck =
    preview !== null &&
    (preview.impact.open_thread_count > 0 || preview.impact.active_pinned_share_count > 0);
  const canConfirmDelete =
    preview !== null &&
    preview.targets.length > 0 &&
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
            disabled={deleting || previewing}
            leadingIcon={<RotateCw />}
            onClick={() => void loadPreview(selectedNumbers)}
          >
            {t('web.versionsManage.refreshPreview')}
          </Button>
        ) : null}
        <Button
          variant="danger"
          disabled={!canConfirmDelete}
          loading={deleting}
          leadingIcon={<Trash2 />}
          onClick={() => void confirmDelete()}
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
          onClick={() => void loadPreview(selectedNumbers)}
        >
          {t('web.versionsManage.reviewButton', { count: selectedNumbers.length })}
        </Button>
      </>
    );

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!deleting) onOpenChange(next);
      }}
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
                versions: preview.targets.map((item) => `v${item.number}`).join(', '),
              })}
            </p>
            <p className="mt-1 text-fg-muted">
              {t('web.versionsManage.confirmStorage', {
                quota: formatBytes(preview.impact.quota_bytes),
                unique: formatBytes(preview.impact.unique_blob_bytes),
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
          {versions.data === undefined ? (
            versions.isError ? (
              <div className="flex flex-col items-start gap-2 py-2">
                <p role="alert" className="text-fg-muted text-sm">
                  {errorMessage(versions.error, t)}
                </p>
                <Button
                  size="sm"
                  variant="secondary"
                  leadingIcon={<RotateCw />}
                  onClick={() => void versions.refetch()}
                >
                  {t('web.common.retry')}
                </Button>
              </div>
            ) : (
              <div role="status" aria-label={t('web.review.versionsLoading')} className="space-y-2">
                <Skeleton className="h-12 w-full rounded-md" />
                <Skeleton className="h-12 w-full rounded-md" />
              </div>
            )
          ) : selectableNumbers.length === 0 && !versions.hasNextPage ? (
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
                      onClick={selectAllLoaded}
                      disabled={
                        selectedNumbers.length ===
                        Math.min(selectableNumbers.length, VERSION_CLEANUP_MAX_TARGETS)
                      }
                    >
                      {t('web.versionsManage.selectAll', {
                        count: Math.min(selectableNumbers.length, VERSION_CLEANUP_MAX_TARGETS),
                      })}
                    </Button>
                  ) : null}
                  {selectedNumbers.length > 0 ? (
                    <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                      {t('web.versionsManage.clearSelection')}
                    </Button>
                  ) : null}
                </div>
              </div>

              {selectedNumbers.length >= VERSION_CLEANUP_MAX_TARGETS ? (
                <p className="text-fg-muted text-xs">
                  {t('web.versionsManage.maxNotice', { max: VERSION_CLEANUP_MAX_TARGETS })}
                </p>
              ) : null}

              <ul className="flex max-h-80 flex-col divide-y divide-border overflow-y-auto rounded-lg border border-border">
                {list.map((v) => {
                  const isCurrent = v.is_current;
                  const canDel = !isCurrent && rights.deleteVersion(v, versionCount);
                  const checked = selected.has(v.number);
                  const limitReached = !checked && selected.size >= VERSION_CLEANUP_MAX_TARGETS;
                  return (
                    <li key={v.id} className="px-3 py-2.5">
                      <label
                        className={`flex items-start gap-3 ${canDel ? 'cursor-pointer' : 'cursor-not-allowed opacity-65'}`}
                      >
                        <input
                          type="checkbox"
                          className="mt-1 size-4 shrink-0 accent-danger"
                          checked={checked}
                          disabled={!canDel || limitReached}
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
