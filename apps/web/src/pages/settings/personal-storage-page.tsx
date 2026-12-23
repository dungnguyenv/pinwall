import { useQueryClient } from '@tanstack/react-query';
import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { errorMessage } from '../../api/client.ts';
import type { UserPersonalStorageSummary } from '../../api/dto.ts';
import { qk } from '../../api/keys.ts';
import {
  clearArtifactPersonalStorage,
  isAccountMismatchError,
  refreshPersonalStorage,
  revokePersonalStorage,
  useMyPersonalStorage,
} from '../../api/personal-storage.ts';
import { useMe } from '../../api/session.ts';
import { reviewPath } from '../../api/versions.ts';
import { formatBytes } from '../../lib/format.ts';
import { usePageTitle } from '../../lib/page-title.ts';
import {
  Badge,
  Button,
  ConfirmDialog,
  ErrorState,
  LoadingRegion,
  Skeleton,
  toast,
} from '../../ui/index.ts';
import { CardBody, SettingsCard } from './settings-card.tsx';

type StorageItem = UserPersonalStorageSummary['items'][number];

/**
 * `/settings/storage`: shows the signed-in user's total personal storage footprint and every
 * artifact where they hold saved data or an active grant, with per-artifact revocation and
 * confirmation-gated self-only data clearing.
 */
export function PersonalStoragePage() {
  const { t } = useTranslation();
  usePageTitle(t('web.personalStorage.settingsTitle'));
  const queryClient = useQueryClient();
  const me = useMe().data;
  const userId = me?.id;
  const query = useMyPersonalStorage(userId);
  const [clearingItem, setClearingItem] = useState<StorageItem | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  if (userId === undefined || query.isPending) {
    return (
      <LoadingRegion label={t('web.common.loading')}>
        <Skeleton className="h-44 w-full rounded-lg" />
      </LoadingRegion>
    );
  }
  if (query.isError) {
    return (
      <ErrorState
        title={t('web.personalStorage.settingsTitle')}
        message={errorMessage(query.error, t)}
        onRetry={() => void query.refetch()}
      />
    );
  }

  const summary = query.data;
  const pct =
    summary.max_total_bytes <= 0
      ? 0
      : Math.min(100, (summary.total_bytes / summary.max_total_bytes) * 100);

  async function revoke(item: StorageItem) {
    if (revokingId !== null || userId === undefined) return;
    setRevokingId(item.artifact_id);
    try {
      await revokePersonalStorage(userId, item.artifact_id);
      refreshPersonalStorage(queryClient, item.artifact_id);
      toast.success(t('web.personalStorage.revokedToast'));
    } catch (caught) {
      if (isAccountMismatchError(caught)) {
        void queryClient.invalidateQueries({ queryKey: qk.me });
      }
      toast.error(errorMessage(caught, t));
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <>
      <SettingsCard
        title={t('web.personalStorage.settingsTitle')}
        description={t('web.personalStorage.settingsDescription')}
      >
        <CardBody className="flex flex-col gap-3">
          <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
            <span className="font-medium text-base text-fg">
              {t('web.personalStorage.settingsTotal')}
            </span>
            <span className="text-fg-muted text-sm tabular-nums">
              {t('web.usage.ofLimit', {
                used: formatBytes(summary.total_bytes),
                limit: formatBytes(summary.max_total_bytes),
              })}
            </span>
          </div>
          {/* biome-ignore lint/a11y/useSemanticElements: styled meter bar matching usage-page.tsx */}
          <div
            role="meter"
            aria-label={t('web.personalStorage.settingsTotal')}
            aria-valuemin={0}
            aria-valuenow={Math.min(summary.total_bytes, summary.max_total_bytes)}
            aria-valuemax={summary.max_total_bytes}
            className="h-2 overflow-hidden rounded-full bg-selected"
          >
            <div className="h-full rounded-full bg-accent" style={{ width: `${pct}%` }} />
          </div>
          <p className="text-fg-muted text-sm">
            {t('web.personalStorage.settingsSummary', {
              count: summary.total_keys,
              artifacts: summary.artifact_count,
            })}
          </p>
        </CardBody>
      </SettingsCard>

      <SettingsCard title={t('web.personalStorage.settingsArtifacts')}>
        <CardBody>
          {summary.items.length === 0 ? (
            <p className="text-fg-muted text-sm">{t('web.personalStorage.settingsEmpty')}</p>
          ) : (
            <ul className="divide-y divide-border">
              {summary.items.map((item) => {
                const hasGrant = item.granted_version_id !== null;
                return (
                  <li
                    key={item.artifact_id}
                    className="flex flex-wrap items-start justify-between gap-3 py-3.5 first:pt-0 last:pb-0"
                  >
                    <div className="flex min-w-0 flex-1 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        {item.accessible && item.artifact_name !== null ? (
                          <Link
                            to={reviewPath(item.artifact_id)}
                            className="font-medium text-base text-fg hover:underline"
                          >
                            {item.artifact_name}
                          </Link>
                        ) : (
                          <span className="font-medium text-base text-fg-muted">
                            {t('web.personalStorage.inaccessibleArtifact')}
                          </span>
                        )}
                        {item.granted_for_current && item.current_version_number !== null ? (
                          <Badge tone="accent">
                            {t('web.personalStorage.accessActive', {
                              version: item.current_version_number,
                            })}
                          </Badge>
                        ) : hasGrant && item.current_version_number !== null ? (
                          <Badge>
                            {t('web.personalStorage.accessExpiredVersion', {
                              version: item.current_version_number,
                            })}
                          </Badge>
                        ) : (
                          <Badge>{t('web.personalStorage.accessOff')}</Badge>
                        )}
                      </div>
                      {item.accessible && item.project_name !== null ? (
                        <span className="text-fg-subtle text-xs">{item.project_name}</span>
                      ) : null}
                      <span className="text-fg-muted text-sm tabular-nums">
                        {t('web.personalStorage.usageSummary', {
                          count: item.entry_count,
                          used: formatBytes(item.used_bytes),
                          limit: formatBytes(item.max_bytes),
                        })}
                      </span>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {hasGrant ? (
                        <Button
                          size="sm"
                          variant="secondary"
                          loading={revokingId === item.artifact_id}
                          onClick={() => void revoke(item)}
                        >
                          {t('web.personalStorage.revoke')}
                        </Button>
                      ) : null}
                      {item.entry_count > 0 ? (
                        <Button
                          size="sm"
                          variant="danger"
                          leadingIcon={<Trash2 />}
                          onClick={() => setClearingItem(item)}
                        >
                          {t('web.personalStorage.clearButton')}
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </CardBody>
      </SettingsCard>

      <ConfirmDialog
        open={clearingItem !== null}
        onOpenChange={(open) => {
          if (!open) setClearingItem(null);
        }}
        tone="danger"
        title={t('web.personalStorage.clearTitle')}
        body={
          clearingItem?.accessible && clearingItem.artifact_name !== null
            ? t('web.personalStorage.clearBody', { name: clearingItem.artifact_name })
            : t('web.personalStorage.clearBodyInaccessible')
        }
        confirmLabel={t('web.personalStorage.clearConfirm')}
        errorMessage={(caught) => errorMessage(caught, t)}
        onConfirm={async () => {
          if (clearingItem === null || userId === undefined) return;
          try {
            await clearArtifactPersonalStorage(userId, clearingItem.artifact_id);
            refreshPersonalStorage(queryClient, clearingItem.artifact_id);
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
