import { useQueryClient } from '@tanstack/react-query';
import { FileCode, FileWarning, ShieldAlert } from 'lucide-react';
import { type ReactElement, type ReactNode, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useParams } from 'react-router';
import { errorMessage } from '../../api/client.ts';
import type {
  ArtifactSummary,
  ContentGrant,
  LiveEvent,
  Me,
  VersionSummary,
} from '../../api/dto.ts';
import { qk } from '../../api/keys.ts';
import { useArtifact } from '../../api/library.ts';
import { replaceSession, useMe } from '../../api/session.ts';
import { reviewPath, useReviewGrant } from '../../api/versions.ts';
import { usePageTitle } from '../../lib/page-title.ts';
import { Button, EmptyState, ErrorState, LoadingRegion } from '../../ui/index.ts';
import { CONTENT_ALLOW, CONTENT_SANDBOX } from '../frame/sandbox.ts';
import { RELOAD_BEFORE_EXPIRY_MS } from '../frame/use-frame-bridge.ts';
import { useLiveEvents } from '../live/use-live-events.ts';
import { PersonalStorageConsentBanner } from './personal-storage-controls.tsx';
import { useArtifactPersonalStorage } from './use-artifact-personal-storage.ts';

function isTerminalAccessStatus(status: number): boolean {
  return status === 403 || status === 404 || status === 410;
}

/**
 * Minimal full-viewport loading placeholder without AppShell chrome, used while
 * artifact metadata, a cross-tab session swap, or the initial content grant loads.
 */
function StandaloneFallback(): ReactElement {
  const { t } = useTranslation();
  return (
    <LoadingRegion label={t('web.artifact.loading')}>
      <div className="h-dvh w-full bg-canvas" />
    </LoadingRegion>
  );
}

/**
 * Centered shell-free message for terminal or recoverable host errors on `/a/:artifactId/run`.
 */
function StandaloneMessage({ children }: { children: ReactNode }) {
  return (
    <main className="grid min-h-dvh w-full place-items-center bg-canvas px-4 py-8">{children}</main>
  );
}

/**
 * Standalone host for the current version of an HTML artifact at `/a/:artifactId/run`.
 * Renders only the sandboxed artifact frame (and the trusted personal-storage consent banner
 * when requested), with no Pinwall header, sidebar, comments, pins, version controls, device
 * simulation, or review shortcuts.
 */
export function StandaloneRunPage(): ReactElement {
  const { artifactId = '' } = useParams();
  const queryClient = useQueryClient();
  const me = useMe().data;
  const [syncedUserId, setSyncedUserId] = useState<string | null>(() => me?.id ?? null);

  // Triggered when another tab switches accounts and `/me` refreshes to a different `me.id`
  // (for example after `account_mismatch` invalidates `qk.me`): unmount the old frame first,
  // clear all previous-user queries (`artifact`, `preview`, `personal-storage`), and only then
  // mount the screen for the new user so cached grants or metadata never cross accounts.
  useEffect(() => {
    if (!me || me.id === syncedUserId) return;
    if (syncedUserId !== null) replaceSession(queryClient, me);
    setSyncedUserId(me.id);
  }, [me, syncedUserId, queryClient]);

  // `!me` occurs briefly after a 401 clears `qk.me` while `RequireAuth` redirects to `/signin`;
  // `me.id !== syncedUserId` holds for one commit while the previous user's frame unmounts and
  // `replaceSession` clears their cached queries.
  if (!me || me.id !== syncedUserId) return <StandaloneFallback />;

  return <StandaloneRunScreen key={`${artifactId}:${me.id}`} artifactId={artifactId} me={me} />;
}

function StandaloneRunScreen({ artifactId, me }: { artifactId: string; me: Me }) {
  const { t } = useTranslation();
  const query = useArtifact(artifactId);
  const [deleted, setDeleted] = useState(false);
  usePageTitle(query.data?.name ?? null);
  const onDeleted = useCallback(() => setDeleted(true), []);

  if (deleted) {
    return (
      <StandaloneMessage>
        <EmptyState
          icon={<FileWarning />}
          title={t('web.artifact.unavailable')}
          description={t('web.review.artifactGone')}
          action={
            <Button asChild variant="secondary">
              <Link to="/">{t('web.library.goToAll')}</Link>
            </Button>
          }
        />
      </StandaloneMessage>
    );
  }

  const terminalError =
    query.isError && isTerminalAccessStatus(query.error.status) ? query.error : null;
  if (terminalError !== null) {
    return (
      <StandaloneMessage>
        <EmptyState
          icon={terminalError.status === 403 ? <ShieldAlert /> : <FileWarning />}
          title={t('web.artifact.unavailable')}
          description={errorMessage(terminalError, t)}
          action={
            <Button asChild variant="secondary">
              <Link to="/">{t('web.library.goToAll')}</Link>
            </Button>
          }
        />
      </StandaloneMessage>
    );
  }
  if (!query.data) {
    if (query.isError) {
      return (
        <StandaloneMessage>
          <ErrorState message={errorMessage(query.error, t)} onRetry={() => void query.refetch()} />
        </StandaloneMessage>
      );
    }
    return <StandaloneFallback />;
  }

  const artifact = query.data;
  if (artifact.kind !== 'html') {
    return (
      <StandaloneMessage>
        <EmptyState
          icon={<FileCode />}
          title={t('web.standalone.htmlOnlyTitle')}
          description={t('web.standalone.htmlOnlyDescription')}
          action={
            <Button asChild variant="secondary">
              <Link to={reviewPath(artifact.id)}>{t('web.standalone.openInReview')}</Link>
            </Button>
          }
        />
      </StandaloneMessage>
    );
  }
  if (artifact.current_version === null) {
    return (
      <StandaloneMessage>
        <EmptyState
          icon={<FileWarning />}
          title={t('web.review.noVersion')}
          action={
            <Button asChild variant="secondary">
              <Link to={reviewPath(artifact.id)}>{t('web.standalone.openInReview')}</Link>
            </Button>
          }
        />
      </StandaloneMessage>
    );
  }

  return (
    <StandaloneRunner
      artifact={artifact}
      currentVersion={artifact.current_version}
      me={me}
      onDeleted={onDeleted}
    />
  );
}

interface HeldGrant {
  readonly n: number;
  readonly grant: ContentGrant;
}

function StandaloneRunner({
  artifact,
  currentVersion,
  me,
  onDeleted,
}: {
  artifact: ArtifactSummary;
  currentVersion: VersionSummary;
  me: Me;
  onDeleted(): void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const artifactId = artifact.id;
  const currentNumber = currentVersion.number;

  // Always follow the current version's review grant (with background renewal).
  const grant = useReviewGrant(artifactId, currentNumber);

  // `loaded` is the grant currently loaded in the iframe; `latest` is the newest grant for the
  // same version. A same-version renewal does not reload the iframe until `loaded` nears expiry,
  // avoiding disruptive mid-session reloads while keeping long-lived tabs working.
  const [loaded, setLoaded] = useState<HeldGrant | null>(null);
  const [latest, setLatest] = useState<HeldGrant | null>(null);
  const [expiredGrantUrl, setExpiredGrantUrl] = useState<string | null>(null);

  if (grant.data !== undefined) {
    if (latest === null || latest.n !== currentNumber || latest.grant !== grant.data) {
      setLatest({ n: currentNumber, grant: grant.data });
    }
    if (
      loaded === null ||
      loaded.n !== currentNumber ||
      (expiredGrantUrl === loaded.grant.url && grant.data.url !== loaded.grant.url)
    ) {
      setLoaded({ n: currentNumber, grant: grant.data });
    }
  }

  // When a renewed grant arrives for the same version, move the iframe over shortly before the
  // loaded grant expires so the page and storage bridge stay valid without unnecessary refreshes.
  useEffect(() => {
    if (
      loaded === null ||
      latest === null ||
      loaded.n !== latest.n ||
      loaded.grant.url === latest.grant.url
    ) {
      return;
    }
    const wait = loaded.grant.expires_at - RELOAD_BEFORE_EXPIRY_MS - Date.now();
    // `wait <= 0` happens if the browser slept past the renewal window or the grant was short-lived.
    if (wait <= 0) {
      setLoaded(latest);
      return;
    }
    const timer = window.setTimeout(() => setLoaded(latest), wait);
    return () => window.clearTimeout(timer);
  }, [loaded, latest]);

  // Mark `loaded` expired once its `expires_at` passes so a transient renewal failure (5xx/offline)
  // lets the user keep working while the loaded grant is valid, then surfaces a retry prompt once
  // it actually expires.
  useEffect(() => {
    if (loaded === null) return;
    const remaining = loaded.grant.expires_at - Date.now();
    // `remaining <= 0` happens if a grant is already expired after tab suspension or clock jump.
    if (remaining <= 0) {
      setExpiredGrantUrl(loaded.grant.url);
      return;
    }
    const timer = window.setTimeout(() => setExpiredGrantUrl(loaded.grant.url), remaining);
    return () => window.clearTimeout(timer);
  }, [loaded]);

  // Opening the standalone page counts as opening the artifact for Recent.
  useEffect(() => {
    if (grant.data) void queryClient.invalidateQueries({ queryKey: qk.recent });
  }, [grant.data, queryClient]);

  const loadedExpired = loaded !== null && expiredGrantUrl === loaded.grant.url;
  const grantDenied = grant.isError && isTerminalAccessStatus(grant.error.status);
  // Explicit denial (403/404/410) tears down the frame immediately even when TanStack Query keeps
  // the previous grant in `grant.data` after a background renewal fails; transient errors block
  // only when no valid loaded grant remains.
  const blockingError =
    grant.isError && (grantDenied || grant.data === undefined || loadedExpired)
      ? grant.error
      : null;

  // Shared personal-storage host wiring. Passing `null` on a blocking grant error immediately
  // closes any active storage port, and passing `latest` keeps renewed proofs valid while tearing
  // down storage whenever `currentNumber` moves ahead of the loaded grant.
  const storage = useArtifactPersonalStorage({
    artifact,
    userId: me.id,
    shownNumber: currentNumber,
    heldGrant: blockingError !== null ? null : latest,
  });

  // Subscribe to artifact live events only for version changes and deletion; never fetch comments.
  const eventsPath = `/api/v1/artifacts/${encodeURIComponent(artifactId)}/events`;
  const invalidateArtifactAndStorage = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: qk.artifact(artifactId) });
    void queryClient.invalidateQueries({ queryKey: qk.personalStorageStatusPrefix(artifactId) });
  }, [queryClient, artifactId]);

  useLiveEvents(eventsPath, {
    onEvent: (e: LiveEvent) => {
      switch (e.type) {
        case 'version.published':
        case 'version.deleted':
          invalidateArtifactAndStorage();
          break;
        case 'artifact.deleted':
          void queryClient.invalidateQueries({ queryKey: qk.artifactLists, refetchType: 'none' });
          onDeleted();
          break;
        default:
          break;
      }
    },
    onResync: invalidateArtifactAndStorage,
  });

  if (blockingError !== null) {
    if (isTerminalAccessStatus(blockingError.status)) {
      const forbidden = blockingError.status === 403;
      return (
        <StandaloneMessage>
          <EmptyState
            icon={forbidden ? <ShieldAlert /> : <FileWarning />}
            title={t('web.review.previewFailed')}
            description={errorMessage(blockingError, t)}
            action={
              <Button asChild variant="secondary">
                <Link to={forbidden ? '/' : reviewPath(artifactId)}>
                  {t(forbidden ? 'web.library.goToAll' : 'web.standalone.openInReview')}
                </Link>
              </Button>
            }
          />
        </StandaloneMessage>
      );
    }
    return (
      <StandaloneMessage>
        <ErrorState
          title={t('web.review.previewFailed')}
          message={errorMessage(blockingError, t)}
          onRetry={() => void grant.refetch()}
        />
      </StandaloneMessage>
    );
  }

  if (loaded === null) return <StandaloneFallback />;

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-canvas">
      {storage.consentBannerStatus !== null ? (
        <div className="shrink-0">
          <PersonalStorageConsentBanner
            userId={me.id}
            artifact={artifact}
            status={storage.consentBannerStatus}
            onGranted={storage.bridge.notifyGranted}
            onDeclined={storage.bridge.notifyDeclined}
          />
        </div>
      ) : null}
      <main className="min-h-0 flex-1">
        <iframe
          ref={storage.bridge.setFrame}
          title={t('web.review.frameTitle', { name: artifact.name, number: loaded.n })}
          src={loaded.grant.url}
          sandbox={CONTENT_SANDBOX}
          allow={CONTENT_ALLOW}
          referrerPolicy="no-referrer"
          onLoad={storage.bridge.onFrameLoad}
          className="block size-full border-0"
          style={{ colorScheme: 'light', backgroundColor: 'Canvas' }}
        />
      </main>
    </div>
  );
}
