import { isWebhookAction } from '@pinwall/shared';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type ApiError, errorMessage, isApiError } from '../../api/client.ts';
import type { ArtifactSummary, VersionSummary } from '../../api/dto.ts';
import { runArtifactAction } from '../../api/library.ts';
import { ConfirmDialog, toast } from '../../ui/index.ts';

/** How a webhook send failed, when the server says so: the receiver or the network, not Pinwall. */
function outcomeOf(error: unknown): 'refused' | 'timeout' | 'unreachable' | null {
  const outcome = isApiError(error) ? error.details?.outcome : undefined;
  return outcome === 'refused' || outcome === 'timeout' || outcome === 'unreachable'
    ? outcome
    : null;
}

/** A failure the same request may get past: the receiver or the connection, or Pinwall's own network. */
function mayRetry(error: ApiError): boolean {
  return outcomeOf(error) !== null || error.status === 0;
}

/**
 * Asks before sending an artifact's webhook action for one version, then sends
 * it. The idempotency key is made once when the dialog mounts and goes with
 * every Send and Try again, so a retry never starts the workflow twice. Mount it
 * only while it is open.
 */
export function WebhookRunDialog({
  artifact,
  version,
  onClose,
}: {
  artifact: ArtifactSummary;
  version: VersionSummary;
  onClose(): void;
}) {
  const { t } = useTranslation();
  const [key] = useState(() => crypto.randomUUID());
  const [failure, setFailure] = useState<ApiError | null>(null);
  const retrying = failure !== null && mayRetry(failure);
  const action = artifact.external_action;
  const label = action !== undefined && isWebhookAction(action) ? action.label : '';

  const send = async () => {
    try {
      await runArtifactAction(artifact.id, { version_id: version.id, idempotency_key: key });
    } catch (error) {
      setFailure(isApiError(error) ? error : null);
      throw error;
    }
    toast.success(t('web.webhookRun.sent', { label }));
  };
  const describe = (error: unknown): string => {
    switch (outcomeOf(error)) {
      case 'refused': {
        const status = isApiError(error) ? error.details?.status : undefined;
        return typeof status === 'number'
          ? t('web.webhookRun.refused', { status })
          : errorMessage(error, t);
      }
      case 'timeout':
        return t('web.webhookRun.timeout');
      case 'unreachable':
        return t('web.webhookRun.unreachable');
      case null:
        return errorMessage(error, t);
    }
  };

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={t('web.webhookRun.title', { label })}
      body={t('web.webhookRun.body', { label, version: version.number, artifact: artifact.name })}
      confirmLabel={retrying ? t('web.webhookRun.retry') : t('web.webhookRun.send')}
      // Another failure (a missing webhook, the rate limit) is the same on a retry.
      confirmDisabled={failure !== null && !retrying}
      onConfirm={send}
      errorMessage={describe}
    />
  );
}
