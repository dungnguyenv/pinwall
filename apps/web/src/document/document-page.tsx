import { useQueryClient } from '@tanstack/react-query';
import { type ReactElement, type ReactNode, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router';
import { errorMessage } from '../api/client.ts';
import { useDocument } from '../api/documents.ts';
import type { ArtifactSummary } from '../api/dto.ts';
import { qk } from '../api/keys.ts';
import { useArtifact } from '../api/library.ts';
import { useMe, usePublicConfig } from '../api/session.ts';
import { useArtifactRights, useStandingRead } from '../api/spaces.ts';
import { reviewPath } from '../api/versions.ts';
import { PageHeader } from '../app/shell/page-header.tsx';
import { formatBytes } from '../lib/format.ts';
import { usePageTitle } from '../lib/page-title.ts';
import { LibraryPage, PageError } from '../pages/library-page.tsx';
import { Button, ErrorState, LoadingRegion, Skeleton } from '../ui/index.ts';
import { DocumentEditor } from './document-editor.tsx';
import { watchCleared } from './drafts.ts';
import { KeptDrafts } from './kept-drafts.tsx';
import { byteLength } from './text.ts';

/** Edits a Markdown artifact's newest version in the browser: `/a/:artifactId/edit`. */
export function DocumentPage(): ReactElement {
  const { artifactId = '' } = useParams();
  return <DocumentScreen key={artifactId} artifactId={artifactId} />;
}

/** The loading and the reasons not to edit, around the editor itself. */
function DocumentScreen({ artifactId }: { artifactId: string }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const me = useMe().data;
  const meId = me?.id;
  const query = useArtifact(artifactId);
  const artifact = query.data;
  usePageTitle(artifact ? t('web.document.pageTitle', { name: artifact.name }) : null);

  // Signed out in another tab: this one goes to sign in at once, not at its next request.
  useEffect(() => {
    if (meId === undefined) return;
    return watchCleared(meId, () => queryClient.setQueryData(qk.me, null));
  }, [meId, queryClient]);

  // An artifact that goes away while its document is being edited keeps the editor, and the text.
  if (!artifact) {
    if (!query.isError) return <DocumentSkeleton />;
    return (
      <LibraryPage>
        <div className="pt-5 md:pt-8">
          <PageError
            error={query.error}
            unavailableTitle={t('web.artifact.unavailable')}
            onRetry={() => void query.refetch()}
          />
          {me ? <KeptDrafts meId={me.id} artifactId={artifactId} /> : null}
        </div>
      </LibraryPage>
    );
  }
  if (!me) return <DocumentSkeleton />;
  // An editor belongs to who opened it: when someone else signs in, theirs starts anew.
  return <Document key={me.id} artifact={artifact} meId={me.id} />;
}

function Document({ artifact, meId }: { artifact: ArtifactSummary; meId: string }) {
  const { t } = useTranslation();
  const config = usePublicConfig().data;
  const role = useStandingRead(artifact.project_id);
  const rights = useArtifactRights(artifact);
  // The version being edited stays the one the page opened, whatever is published meanwhile.
  // `round` makes a fresh editor when the same version is loaded again.
  const [base, setBase] = useState({ n: artifact.current_version?.number ?? null, round: 0 });
  const allowed = artifact.kind === 'markdown' && rights.publish;
  // What may be edited is asked before the editor opens. From then on it stays, with the text.
  const [opened, setOpened] = useState(false);
  const document = useDocument(artifact.id, opened || allowed ? base.n : null);
  if (document.data && !opened) setOpened(true);
  const load = useCallback((n: number) => setBase(({ round }) => ({ n, round: round + 1 })), []);

  const refuse = (message: string) => (
    <Unavailable artifact={artifact} meId={meId}>
      {message}
    </Unavailable>
  );
  const refusal =
    artifact.kind !== 'markdown'
      ? t('web.document.notMarkdown')
      : role.standing !== null && !rights.publish
        ? t('web.document.noAccess')
        : null;
  if (!opened && refusal !== null) return refuse(refusal);
  if (!opened && role.standing === null) {
    if (role.error === null) return <DocumentSkeleton />;
    return <Failed message={errorMessage(role.error, t)} onRetry={role.retry} />;
  }
  if (base.n === null) return refuse(t('web.document.noVersion'));

  const max = config?.limits.max_inline_bytes ?? Number.POSITIVE_INFINITY;
  if (!document.data) {
    if (!document.isError) return <DocumentSkeleton />;
    const { status } = document.error;
    if (status === 400 || status === 404 || status === 410) {
      return refuse(errorMessage(document.error, t));
    }
    return (
      <Failed
        message={status === 429 ? t('web.document.busy') : errorMessage(document.error, t)}
        onRetry={() => void document.refetch()}
      />
    );
  }
  const size = byteLength(document.data.content);
  if (size > max) {
    return refuse(
      t('web.document.tooLargeToOpen', { size: formatBytes(size), max: formatBytes(max) }),
    );
  }
  return (
    <DocumentEditor
      key={`${document.data.version_id}:${base.round}`}
      artifact={artifact}
      meId={meId}
      document={document.data}
      maxBytes={max}
      refusal={refusal}
      onLoad={load}
    />
  );
}

/** Why this document cannot be edited, and the way back to it. */
function Unavailable({
  artifact,
  meId,
  children,
}: {
  artifact: ArtifactSummary;
  meId: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <LibraryPage>
      <div className="pt-5 md:pt-8">
        <PageHeader
          title={t('web.document.unavailable')}
          description={<span role="alert">{children}</span>}
        >
          <div>
            <Button asChild variant="secondary">
              <Link to={reviewPath(artifact.id)}>{t('web.document.backToReview')}</Link>
            </Button>
          </div>
        </PageHeader>
        <KeptDrafts meId={meId} artifactId={artifact.id} />
      </div>
    </LibraryPage>
  );
}

function Failed({ message, onRetry }: { message: string; onRetry(): void }) {
  return (
    <LibraryPage>
      <div className="pt-6 md:pt-10">
        <ErrorState message={message} onRetry={onRetry} />
      </div>
    </LibraryPage>
  );
}

/** The bar and the text, as grey shapes while the document loads. */
function DocumentSkeleton() {
  const { t } = useTranslation();
  return (
    <LoadingRegion label={t('web.document.loading')}>
      <div className="flex h-(--topbar-height) items-center gap-3 border-border border-b px-3">
        <Skeleton className="h-4 w-48 max-w-[40%]" />
        <div className="flex-1" />
        <Skeleton className="h-7 w-16" />
        <Skeleton className="h-7 w-16" />
      </div>
      <div className="mx-auto flex max-w-3xl flex-col gap-4 px-4 pt-20 md:px-8">
        <Skeleton className="h-7 w-2/3" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-1/2" />
      </div>
    </LoadingRegion>
  );
}
