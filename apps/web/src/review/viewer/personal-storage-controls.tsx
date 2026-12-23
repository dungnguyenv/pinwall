import { useQueryClient } from '@tanstack/react-query';
import { Database, ShieldAlert, ShieldCheck, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import type { ArtifactSummary, PersonalStorageStatus } from '../../api/dto.ts';
import { qk } from '../../api/keys.ts';
import {
  clearArtifactPersonalStorage,
  grantPersonalStorage,
  isAccountMismatchError,
  refreshPersonalStorage,
  revokePersonalStorage,
  setPersonalStorageStatusCache,
} from '../../api/personal-storage.ts';
import { formatBytes } from '../../lib/format.ts';
import { Badge, Button, ConfirmDialog, Dialog, toast } from '../../ui/index.ts';

/**
 * Trusted host banner shown above the artifact frame when an HTML artifact asks to use
 * `window.pinwall.storage` on a version the user has not explicitly approved yet.
 */
export function PersonalStorageConsentBanner({
  userId,
  artifact,
  status,
  onGranted,
  onDeclined,
}: {
  userId: string;
  artifact: ArtifactSummary;
  status: PersonalStorageStatus;
  onGranted(updated: PersonalStorageStatus): void;
  onDeclined(): void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);

  const versionId = status.current_version_id;
  const versionNumber = status.current_version_number;
  if (versionId === null || versionNumber === null) return null;

  async function allow() {
    if (busy || versionId === null || versionNumber === null) return;
    setBusy(true);
    try {
      const updated = await grantPersonalStorage(userId, artifact.id, versionId);
      setPersonalStorageStatusCache(queryClient, userId, updated);
      onGranted(updated);
      toast.success(t('web.personalStorage.grantedToast', { version: versionNumber }));
    } catch (caught) {
      if (isAccountMismatchError(caught)) {
        void queryClient.invalidateQueries({ queryKey: qk.me });
      }
      toast.error(errorMessage(caught, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section
      aria-label={t('web.personalStorage.bannerTitle', { version: versionNumber })}
      className="flex flex-wrap items-center justify-between gap-3 border-border border-b bg-surface px-3 py-2.5 text-sm md:px-4"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <Database aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-accent-text" />
        <div className="min-w-0">
          <p className="font-medium text-fg">
            {t('web.personalStorage.bannerTitle', { version: versionNumber })}
          </p>
          <p className="text-fg-muted">
            {status.entry_count > 0
              ? t('web.personalStorage.bannerBodyExisting', {
                  version: versionNumber,
                  name: artifact.name,
                  count: status.entry_count,
                  size: formatBytes(status.used_bytes),
                })
              : t('web.personalStorage.bannerBody', {
                  name: artifact.name,
                })}
          </p>
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <Button size="sm" variant="secondary" disabled={busy} onClick={onDeclined}>
          {t('web.personalStorage.decline')}
        </Button>
        <Button size="sm" loading={busy} onClick={() => void allow()}>
          {t('web.personalStorage.allow', { version: versionNumber })}
        </Button>
      </div>
    </section>
  );
}

/**
 * Trusted host dialog opened from the review menu so the signed-in user can inspect their
 * personal storage usage for this artifact, grant/revoke access for the current version, or
 * permanently clear only their own saved data.
 */
export function ArtifactPersonalStorageDialog({
  userId,
  artifact,
  status,
  showingCurrent,
  open,
  onOpenChange,
  onGranted,
  onRevoked,
}: {
  userId: string;
  artifact: ArtifactSummary;
  status: PersonalStorageStatus | undefined;
  showingCurrent: boolean;
  open: boolean;
  onOpenChange(open: boolean): void;
  onGranted(updated: PersonalStorageStatus): void;
  onRevoked(): void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [clearing, setClearing] = useState(false);

  async function allowCurrent() {
    if (busy || !status?.current_version_id || !status.current_version_number) return;
    setBusy(true);
    try {
      const updated = await grantPersonalStorage(userId, artifact.id, status.current_version_id);
      setPersonalStorageStatusCache(queryClient, userId, updated);
      onGranted(updated);
      toast.success(
        t('web.personalStorage.grantedToast', { version: status.current_version_number }),
      );
    } catch (caught) {
      if (isAccountMismatchError(caught)) {
        void queryClient.invalidateQueries({ queryKey: qk.me });
      }
      toast.error(errorMessage(caught, t));
    } finally {
      setBusy(false);
    }
  }

  async function revoke() {
    if (busy) return;
    setBusy(true);
    try {
      await revokePersonalStorage(userId, artifact.id);
      if (status !== undefined) {
        setPersonalStorageStatusCache(queryClient, userId, {
          ...status,
          granted_version_id: null,
          granted_version_number: null,
          granted_for_current: false,
        });
      } else {
        refreshPersonalStorage(queryClient, artifact.id);
      }
      onRevoked();
      toast.success(t('web.personalStorage.revokedToast'));
    } catch (caught) {
      if (isAccountMismatchError(caught)) {
        void queryClient.invalidateQueries({ queryKey: qk.me });
      }
      toast.error(errorMessage(caught, t));
    } finally {
      setBusy(false);
    }
  }

  const currentNumber = status?.current_version_number ?? null;
  const grantedNumber = status?.granted_version_number ?? null;
  const hasGrant = status?.granted_version_id !== null && status?.granted_version_id !== undefined;

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={onOpenChange}
        size="md"
        title={t('web.personalStorage.dialogTitle')}
        description={t('web.personalStorage.dialogDescription', { name: artifact.name })}
        footer={
          <Button variant="secondary" onClick={() => onOpenChange(false)}>
            {t('web.common.close')}
          </Button>
        }
      >
        {status ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-2 rounded-lg border border-border bg-surface-muted/40 p-3.5 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-medium text-fg">
                  {status.granted_for_current ? (
                    <ShieldCheck aria-hidden="true" className="size-4 text-accent-text" />
                  ) : (
                    <ShieldAlert aria-hidden="true" className="size-4 text-fg-muted" />
                  )}
                  {status.granted_for_current && currentNumber !== null
                    ? t('web.personalStorage.statusGranted', { version: currentNumber })
                    : hasGrant && currentNumber !== null && grantedNumber !== null
                      ? t('web.personalStorage.statusNeedsRegrant', {
                          current: currentNumber,
                          granted: grantedNumber,
                        })
                      : t('web.personalStorage.statusOff')}
                </span>
                {status.granted_for_current && currentNumber !== null ? (
                  <Badge tone="accent">
                    {t('web.personalStorage.accessActive', { version: currentNumber })}
                  </Badge>
                ) : (
                  <Badge>{t('web.personalStorage.accessOff')}</Badge>
                )}
              </div>
              <p className="text-fg-muted tabular-nums">
                {t('web.personalStorage.usageSummary', {
                  count: status.entry_count,
                  used: formatBytes(status.used_bytes),
                  limit: formatBytes(status.max_bytes),
                })}
              </p>
              {!showingCurrent ? (
                <p className="text-fg-muted">{t('web.personalStorage.statusHistory')}</p>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {showingCurrent && !status.granted_for_current && currentNumber !== null ? (
                <Button size="sm" loading={busy} onClick={() => void allowCurrent()}>
                  {t('web.personalStorage.allow', { version: currentNumber })}
                </Button>
              ) : null}
              {hasGrant ? (
                <Button size="sm" variant="secondary" disabled={busy} onClick={() => void revoke()}>
                  {t('web.personalStorage.revoke')}
                </Button>
              ) : null}
              {status.entry_count > 0 ? (
                <Button
                  size="sm"
                  variant="danger"
                  leadingIcon={<Trash2 />}
                  disabled={busy}
                  onClick={() => setClearing(true)}
                >
                  {t('web.personalStorage.clearButton')}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}
      </Dialog>

      <ConfirmDialog
        open={clearing}
        onOpenChange={setClearing}
        tone="danger"
        title={t('web.personalStorage.clearTitle')}
        body={t('web.personalStorage.clearBody', { name: artifact.name })}
        confirmLabel={t('web.personalStorage.clearConfirm')}
        errorMessage={(caught) => errorMessage(caught, t)}
        onConfirm={async () => {
          try {
            await clearArtifactPersonalStorage(userId, artifact.id);
            refreshPersonalStorage(queryClient, artifact.id);
            toast.success(t('web.personalStorage.clearedToast'));
          } catch (caught) {
            if (isAccountMismatchError(caught)) {
              void queryClient.invalidateQueries({ queryKey: qk.me });
            }
            throw caught;
          }
        }}
      />
    </>
  );
}
