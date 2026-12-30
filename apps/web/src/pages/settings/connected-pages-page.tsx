import { PlugZap } from 'lucide-react';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../../api/client.ts';
import type { McpGrantItem } from '../../api/dto.ts';
import { useMcpGrants, useRevokeMcpGrant } from '../../api/mcp-tools.ts';
import { formatDate } from '../../lib/format.ts';
import { usePageTitle } from '../../lib/page-title.ts';
import {
  Button,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  LoadingRegion,
  Skeleton,
  toast,
} from '../../ui/index.ts';
import { CardBody, CardRows, Facts, SettingsCard } from './settings-card.tsx';
import { useRowDialog } from './use-row-dialog.ts';

/** `mcp:<server>/<tool>` as the dialog showed it: `server: tool`. */
function toolLabel(capability: string): string {
  return capability.replace(/^mcp:/, '').replace('/', ': ');
}

/** `/settings/connected-pages`: the pages the person allowed to call tools with their accounts. */
export function ConnectedPagesPage() {
  const { t } = useTranslation();
  usePageTitle(t('web.settings.connectedPages'));
  const grants = useMcpGrants();
  const revoke = useRevokeMcpGrant();
  const revoking = useRowDialog<McpGrantItem>();
  const [revokingAll, setRevokingAll] = useState(false);
  const nameOf = (item: McpGrantItem) => item.artifact_name ?? t('web.connectedPages.unknown');

  return (
    <SettingsCard
      title={t('web.connectedPages.title')}
      description={t('web.connectedPages.hint')}
      actions={
        grants.data !== undefined && grants.data.items.length > 0 ? (
          <Button variant="secondary" onClick={() => setRevokingAll(true)}>
            {t('web.connectedPages.revokeAll')}
          </Button>
        ) : null
      }
    >
      {grants.isPending ? (
        <div className="border-border border-t">
          <LoadingRegion label={t('web.connectedPages.loading')}>
            <div className="px-4 py-5 sm:px-5">
              <Skeleton className="h-14 w-full" />
            </div>
          </LoadingRegion>
        </div>
      ) : grants.isError ? (
        <CardBody>
          <ErrorState
            compact
            message={errorMessage(grants.error, t)}
            onRetry={() => void grants.refetch()}
          />
        </CardBody>
      ) : grants.data.items.length === 0 ? (
        <div className="border-border border-t">
          <EmptyState
            icon={<PlugZap />}
            title={t('web.connectedPages.emptyTitle')}
            description={t('web.connectedPages.emptyBody')}
          />
        </div>
      ) : (
        <CardRows label={t('web.connectedPages.listLabel')}>
          {grants.data.items.map((item) => (
            <li key={item.artifact_id} className="flex items-start gap-3 px-4 py-4 sm:px-5">
              <div className="min-w-0 flex-1">
                <p className="break-words font-medium text-base text-fg">{nameOf(item)}</p>
                <div className="mt-2">
                  <Facts
                    items={[
                      {
                        label: t('web.connectedPages.tools'),
                        value: item.capabilities.map(toolLabel).join(', '),
                      },
                      {
                        label: t('web.connectedPages.allowed'),
                        value: formatDate(item.created_at),
                      },
                    ]}
                  />
                </div>
              </div>
              <Button
                variant="ghost"
                size="sm"
                className="shrink-0 text-danger"
                aria-label={t('web.connectedPages.revokeNamed', { name: nameOf(item) })}
                onClick={() => revoking.show(item)}
              >
                {t('web.connectedPages.revoke')}
              </Button>
            </li>
          ))}
        </CardRows>
      )}
      <ConfirmDialog
        open={revoking.open}
        onOpenChange={revoking.onOpenChange}
        title={t('web.connectedPages.revokeTitle')}
        body={t('web.connectedPages.revokeBody', {
          name: revoking.item ? nameOf(revoking.item) : '',
        })}
        confirmLabel={t('web.connectedPages.revoke')}
        tone="danger"
        errorMessage={(error) => errorMessage(error, t)}
        onConfirm={async () => {
          if (!revoking.item) return;
          await revoke.mutateAsync(revoking.item.artifact_id);
          toast.success(t('web.connectedPages.revoked'));
        }}
      />
      <ConfirmDialog
        open={revokingAll}
        onOpenChange={setRevokingAll}
        title={t('web.connectedPages.revokeAllTitle')}
        body={t('web.connectedPages.revokeAllBody')}
        confirmLabel={t('web.connectedPages.revokeAll')}
        tone="danger"
        errorMessage={(error) => errorMessage(error, t)}
        onConfirm={async () => {
          await revoke.mutateAsync(null);
          toast.success(t('web.connectedPages.revoked'));
        }}
      />
    </SettingsCard>
  );
}
