import { useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../api/client.ts';
import type { ArtifactSummary } from '../api/dto.ts';
import { qk } from '../api/keys.ts';
import { deleteArtifact } from '../api/versions.ts';
import { ConfirmDialog, toast } from '../ui/index.ts';

/**
 * Asks before deleting an artifact, then refreshes library lists, project counts and folders.
 * Callers that display the artifact itself pass `onDeleted` to navigate away; library lists
 * omit it so the user stays on the current list and filters.
 */
export function DeleteArtifactDialog({
  artifact,
  open,
  onOpenChange,
  onDeleted,
  onCloseAutoFocus,
}: {
  artifact: ArtifactSummary;
  open: boolean;
  onOpenChange(open: boolean): void;
  onDeleted?(): void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      onCloseAutoFocus={onCloseAutoFocus}
      tone="danger"
      title={t('web.review.deleteArtifact.title', { name: artifact.name })}
      body={t('web.review.deleteArtifact.body', { name: artifact.name })}
      confirmLabel={t('web.review.deleteArtifact.confirm')}
      errorMessage={(caught) => errorMessage(caught, t)}
      onConfirm={async () => {
        await deleteArtifact(artifact.id);
        // Counts and lists change; the artifact's own queries are left alone, since it is gone.
        void queryClient.invalidateQueries({ queryKey: qk.artifactLists });
        void queryClient.invalidateQueries({ queryKey: qk.projectLists });
        void queryClient.invalidateQueries({ queryKey: qk.project(artifact.project_id) });
        void queryClient.invalidateQueries({ queryKey: qk.folders(artifact.project_id) });
        onDeleted?.();
        toast.success(t('web.review.deleteArtifact.done', { name: artifact.name }));
      }}
    />
  );
}
