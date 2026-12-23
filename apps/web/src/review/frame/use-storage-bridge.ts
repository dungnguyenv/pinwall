import {
  PERSONAL_STORAGE_MAX_BYTES_PER_ARTIFACT,
  PERSONAL_STORAGE_MAX_KEY_BYTES,
  PERSONAL_STORAGE_MAX_KEYS_PER_ARTIFACT,
  PERSONAL_STORAGE_MAX_VALUE_BYTES,
  parseStorageConnect,
  parseStoragePortRequest,
  STORAGE_PROTOCOL_VERSION,
  type StoragePortEvent,
  type StoragePortReply,
  type StorageSdkErrorCode,
} from '@pinwall/shared';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../../api/client.ts';
import type { PersonalStorageStatus } from '../../api/dto.ts';
import {
  deletePersonalStorageKey,
  getPersonalStorageKey,
  isAccountMismatchError,
  listPersonalStorageKeys,
  setPersonalStorageKey,
} from '../../api/personal-storage.ts';

/** Cap on concurrent in-flight storage RPCs (including `request_access`) per frame port. */
const MAX_IN_FLIGHT = 16;

interface ValidProof {
  readonly proof: string;
  readonly expiresAt: number;
}

/**
 * One verified MessagePort bound strictly to the exact `(userId, artifactId, versionId, proof,
 * expiresAt)` that established it. Closing the port immediately invalidates all in-flight RPCs
 * and prevents reuse even if consent is later re-granted.
 */
interface ActivePort {
  readonly port: MessagePort;
  readonly scopeKey: string;
  readonly userId: string;
  readonly artifactId: string;
  readonly versionId: string;
  readonly proof: string;
  readonly expiresAt: number;
  inFlight: number;
  accessWaiters: Array<(granted: boolean) => void>;
  expiryTimer: number;
  closed: boolean;
}

export interface StorageBridgeOptions {
  /** Signed-in account id; changing accounts immediately tears down any active port. */
  userId: string;
  artifactId: string;
  /** The current version id when the viewer is showing the current version of an HTML artifact; else null. */
  currentVersionId: string | null;
  /** Grant-bound proof from the latest review grant (undefined for non-current/non-HTML/raw). */
  proof: string | undefined;
  /** Expiry timestamp (epoch ms) of `proof`. */
  expiresAt: number | undefined;
  /** Live consent status from the server for this artifact (may still be undefined while loading). */
  status: PersonalStorageStatus | undefined;
  /** Fetches authoritative status for the current `(userId, artifactId, currentVersionId)`. */
  loadStatus(): Promise<PersonalStorageStatus>;
  /** Called after a write/delete changes stored keys so status UI refreshes. */
  onMutated(): void;
  /** Called when the server rejects a call with `account_mismatch` (session switched in another tab). */
  onAccountMismatch(): void;
}

export interface StorageBridge {
  /** Attach alongside `useFrameBridge.frameRef` to track the direct artifact iframe. */
  setFrame(el: HTMLIFrameElement | null): void;
  /** Call alongside `useFrameBridge.onFrameLoad` so external navigation closes stale ports. */
  onFrameLoad(): void;
  /** True while the artifact has asked for personal storage and awaits the user's decision. */
  consentPromptOpen: boolean;
  /**
   * True once the current version's document has connected to the storage bridge (keeps the
   * review-menu Personal storage item reachable even after the user declines the banner).
   */
  hasActivity: boolean;
  /**
   * Synchronously records the newly granted status returned by `POST /grant`, updates bridge
   * state immediately before resolving pending `requestAccess()` waiters so an immediate follow-up
   * `get`/`set` in the same callback succeeds.
   */
  notifyGranted(updated: PersonalStorageStatus): void;
  /** Notify the bridge when the user declines the consent prompt for this version. */
  notifyDeclined(): void;
  /**
   * Notify the bridge when the user revokes access: immediately closes the active port and marks
   * consent off so the old port can never issue further requests even if re-granted later.
   */
  notifyRevoked(): void;
}

function makeScopeKey(userId: string, artifactId: string, versionId: string | null): string {
  return `${userId}:${artifactId}:${versionId ?? ''}`;
}

/** True only when `status` belongs strictly to `(artifactId, versionId)`. */
function isStatusAligned(
  status: PersonalStorageStatus | undefined,
  artifactId: string,
  versionId: string | null,
): status is PersonalStorageStatus {
  return (
    status !== undefined &&
    versionId !== null &&
    status.artifact_id === artifactId &&
    status.current_version_id === versionId
  );
}

function mapApiError(err: unknown): {
  code: StorageSdkErrorCode;
  message: string;
  currentRevision?: number;
} {
  if (err instanceof ApiError) {
    if (err.status === 401) {
      return { code: 'unavailable', message: 'Sign in required.' };
    }
    if (err.status === 403) {
      const reason = typeof err.details?.reason === 'string' ? err.details.reason : '';
      if (reason === 'storage_not_granted') {
        return {
          code: 'permission_required',
          message: 'Personal storage is not enabled for this version.',
        };
      }
      return { code: 'unavailable', message: err.message };
    }
    if (err.status === 409) {
      const rev =
        typeof err.details?.current_revision === 'number'
          ? err.details.current_revision
          : undefined;
      return {
        code: 'revision_conflict',
        message: err.message,
        ...(rev !== undefined ? { currentRevision: rev } : {}),
      };
    }
    if (err.status === 413) {
      return {
        code: err.code === 'quota_exceeded' ? 'quota_exceeded' : 'value_too_large',
        message: err.message,
      };
    }
    if (err.status === 429) {
      return { code: 'rate_limited', message: err.message };
    }
    if (err.status === 400) {
      return { code: 'invalid_key', message: err.message };
    }
  }
  return { code: 'unavailable', message: 'Personal storage request failed.' };
}

function limitsSnapshot(status: PersonalStorageStatus | undefined) {
  return {
    maxKeyBytes: PERSONAL_STORAGE_MAX_KEY_BYTES,
    maxValueBytes: status?.max_value_bytes ?? PERSONAL_STORAGE_MAX_VALUE_BYTES,
    maxKeys: status?.max_keys ?? PERSONAL_STORAGE_MAX_KEYS_PER_ARTIFACT,
    maxBytes: status?.max_bytes ?? PERSONAL_STORAGE_MAX_BYTES_PER_ARTIFACT,
  };
}

/**
 * Trusted host proxy for `window.pinwall.storage`, completely isolated from the comment channel.
 *
 * Security invariants:
 * - Only accepts `connect` from the direct artifact iframe (`event.source === frame.contentWindow`),
 *   never from nested iframes or other windows.
 * - Binds each `MessagePort` to the exact `(userId, artifactId, versionId, proof, expiresAt)` that
 *   created it; renewing a grant does not extend an older port's expiry.
 * - Closes and invalidates the active port immediately on revocation, expiry, external navigation,
 *   version switch, account switch, or unmount; in-flight replies for closed ports are discarded.
 * - Transfers all RPCs and replies exclusively over the dedicated `MessagePort`; never calls
 *   `postMessage('*')` with user data and never hands credentials to the artifact.
 */
export function useStorageBridge(opts: StorageBridgeOptions): StorageBridge {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const scopeKey = makeScopeKey(opts.userId, opts.artifactId, opts.currentVersionId);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;

  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const activePortRef = useRef<ActivePort | null>(null);
  const connectedBeforeLoadRef = useRef(false);
  const validProofsRef = useRef<ValidProof[]>([]);
  const declinedVersionRef = useRef<string | null>(null);
  const syncedStatusRef = useRef<{ scopeKey: string; status: PersonalStorageStatus } | null>(null);
  const statusLoadRef = useRef<{
    scopeKey: string;
    promise: Promise<PersonalStorageStatus>;
  } | null>(null);
  const [consentPromptOpen, setConsentPromptOpen] = useState(false);
  const [hasActivity, setHasActivity] = useState(false);

  // Keep synced status up to date when the aligned React Query status prop updates.
  if (isStatusAligned(opts.status, opts.artifactId, opts.currentVersionId)) {
    const prev = syncedStatusRef.current;
    if (prev === null || prev.scopeKey !== scopeKey || prev.status !== opts.status) {
      syncedStatusRef.current = { scopeKey, status: opts.status };
    }
  } else if (syncedStatusRef.current !== null && syncedStatusRef.current.scopeKey !== scopeKey) {
    syncedStatusRef.current = null;
  }

  const readAlignedStatus = useCallback(
    (
      expectedScopeKey: string,
      artifactId: string,
      versionId: string,
    ): PersonalStorageStatus | null => {
      const synced = syncedStatusRef.current;
      if (
        synced !== null &&
        synced.scopeKey === expectedScopeKey &&
        isStatusAligned(synced.status, artifactId, versionId)
      ) {
        return synced.status;
      }
      const fromProp = optsRef.current.status;
      if (
        scopeKeyRef.current === expectedScopeKey &&
        isStatusAligned(fromProp, artifactId, versionId)
      ) {
        syncedStatusRef.current = { scopeKey: expectedScopeKey, status: fromProp };
        return fromProp;
      }
      return null;
    },
    [],
  );

  const resolveActiveWaiters = useCallback((granted: boolean) => {
    const active = activePortRef.current;
    if (active === null || active.accessWaiters.length === 0) return;
    const waiters = active.accessWaiters;
    active.accessWaiters = [];
    for (const resolve of waiters) resolve(granted);
  }, []);

  const closeActivePort = useCallback(
    (reason: string, eventType: StoragePortEvent['type'] = 'disconnected') => {
      const active = activePortRef.current;
      activePortRef.current = null;
      connectedBeforeLoadRef.current = false;
      if (active === null || active.closed) return;
      active.closed = true;
      window.clearTimeout(active.expiryTimer);
      active.inFlight = 0;
      const waiters = active.accessWaiters;
      active.accessWaiters = [];
      for (const resolve of waiters) resolve(false);

      const ev: StoragePortEvent = {
        pinwallStorage: STORAGE_PROTOCOL_VERSION,
        type: eventType,
        reason,
      };
      try {
        active.port.postMessage(ev);
      } catch {
        // Triggered if the iframe document already unloaded and detached its MessagePort.
      }
      active.port.onmessage = null;
      active.port.close();
    },
    [],
  );

  const isPortAlive = useCallback((active: ActivePort): boolean => {
    return (
      !active.closed &&
      activePortRef.current === active &&
      scopeKeyRef.current === active.scopeKey &&
      Date.now() < active.expiresAt
    );
  }, []);

  const sendReply = useCallback(
    (active: ActivePort, reply: StoragePortReply) => {
      if (!isPortAlive(active)) return;
      try {
        active.port.postMessage(reply);
      } catch {
        // Triggered if the iframe navigated away while an async host operation was completing.
      }
    },
    [isPortAlive],
  );

  // If status arrives asynchronously with `granted_for_current === true` while `request_access`
  // waiters are pending (e.g. an already-consented artifact reloaded and requested access before
  // `GET /status` finished), resolve those waiters immediately and close the banner.
  useEffect(() => {
    if (
      isStatusAligned(opts.status, opts.artifactId, opts.currentVersionId) &&
      opts.status.granted_for_current
    ) {
      declinedVersionRef.current = null;
      setConsentPromptOpen(false);
      resolveActiveWaiters(true);
    }
  }, [opts.status, opts.artifactId, opts.currentVersionId, resolveActiveWaiters]);

  // Scope reset: switching user, artifact, or version (or leaving the current version) tears down
  // all valid proofs, pending status loads, prompts and the active port immediately.
  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      validProofsRef.current = [];
      declinedVersionRef.current = null;
      syncedStatusRef.current = null;
      statusLoadRef.current = null;
      setConsentPromptOpen(false);
      setHasActivity(false);
      closeActivePort('Scope changed.', 'disconnected');
    }
  }, [scopeKey, closeActivePort]);

  // Register grant proof for the current version; supports preview grant renewal without extending
  // an already-connected port's own grant expiry.
  useEffect(() => {
    if (
      opts.currentVersionId === null ||
      opts.proof === undefined ||
      opts.expiresAt === undefined
    ) {
      validProofsRef.current = [];
      closeActivePort('Personal storage unavailable for this view.', 'disconnected');
      return;
    }
    const now = Date.now();
    const kept = validProofsRef.current.filter(
      (item) => item.expiresAt > now && item.proof !== opts.proof,
    );
    validProofsRef.current = [...kept.slice(-1), { proof: opts.proof, expiresAt: opts.expiresAt }];
  }, [opts.currentVersionId, opts.proof, opts.expiresAt, closeActivePort]);

  // Close the port on unmount.
  useEffect(() => () => closeActivePort('Viewer unmounted.', 'disconnected'), [closeActivePort]);

  /**
   * Returns the authoritative status aligned to `active`'s exact `(userId, artifactId, versionId)`,
   * fetching once if React Query has not finished loading yet. Discards stale results if scope or
   * port changed mid-flight.
   */
  const ensureAlignedStatus = useCallback(
    async (active: ActivePort): Promise<PersonalStorageStatus | null> => {
      const immediate = readAlignedStatus(active.scopeKey, active.artifactId, active.versionId);
      if (immediate !== null) return immediate;

      let inflight = statusLoadRef.current;
      if (inflight === null || inflight.scopeKey !== active.scopeKey) {
        const promise = optsRef.current.loadStatus();
        inflight = { scopeKey: active.scopeKey, promise };
        statusLoadRef.current = inflight;
      }

      try {
        const loaded = await inflight.promise;
        if (statusLoadRef.current === inflight) statusLoadRef.current = null;
        if (!isPortAlive(active)) return null;
        if (!isStatusAligned(loaded, active.artifactId, active.versionId)) return null;
        // Never overwrite a newer synchronous decision (e.g. allow/revoke) made while loading.
        if (readAlignedStatus(active.scopeKey, active.artifactId, active.versionId) === null) {
          syncedStatusRef.current = { scopeKey: active.scopeKey, status: loaded };
        }
        return readAlignedStatus(active.scopeKey, active.artifactId, active.versionId);
      } catch (caught) {
        if (statusLoadRef.current === inflight) statusLoadRef.current = null;
        if (isAccountMismatchError(caught)) {
          closeActivePort('Signed-in account changed.', 'disconnected');
          optsRef.current.onAccountMismatch();
          return null;
        }
        throw caught;
      }
    },
    [readAlignedStatus, isPortAlive, closeActivePort],
  );

  const handlePortMessage = useCallback(
    async (active: ActivePort, event: MessageEvent) => {
      if (!isPortAlive(active)) {
        if (!active.closed && Date.now() >= active.expiresAt) {
          closeActivePort('Preview grant expired.', 'disconnected');
        }
        return;
      }

      const req = parseStoragePortRequest(event.data);
      if (req === null) {
        // Triggered by a malformed or non-JSON payload posted directly over the MessagePort.
        const raw =
          event.data && typeof event.data === 'object'
            ? (event.data as { id?: unknown; op?: unknown })
            : null;
        if (raw !== null && typeof raw.id === 'string') {
          sendReply(active, {
            pinwallStorage: STORAGE_PROTOCOL_VERSION,
            id: raw.id,
            ok: false,
            error: {
              code: raw.op === 'set' ? 'invalid_value' : 'invalid_request',
              message: raw.op === 'set' ? 'Value must be plain JSON.' : 'Invalid storage request.',
            },
          });
        }
        return;
      }

      if (active.inFlight >= MAX_IN_FLIGHT) {
        sendReply(active, {
          pinwallStorage: STORAGE_PROTOCOL_VERSION,
          id: req.id,
          ok: false,
          error: { code: 'rate_limited', message: 'Too many concurrent storage requests.' },
        });
        return;
      }

      active.inFlight += 1;
      try {
        const status = await ensureAlignedStatus(active);
        if (!isPortAlive(active)) return;
        if (status === null) {
          sendReply(active, {
            pinwallStorage: STORAGE_PROTOCOL_VERSION,
            id: req.id,
            ok: false,
            error: {
              code: 'unavailable',
              message: 'Personal storage is only available on the current HTML version.',
            },
          });
          return;
        }

        const granted = status.granted_for_current === true;

        if (req.op === 'status') {
          sendReply(active, {
            pinwallStorage: STORAGE_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            result: {
              available: true,
              granted,
              limits: limitsSnapshot(status),
            },
          });
          return;
        }

        if (req.op === 'request_access') {
          if (granted) {
            sendReply(active, {
              pinwallStorage: STORAGE_PROTOCOL_VERSION,
              id: req.id,
              ok: true,
              result: { granted: true },
            });
            return;
          }
          if (declinedVersionRef.current === active.versionId) {
            sendReply(active, {
              pinwallStorage: STORAGE_PROTOCOL_VERSION,
              id: req.id,
              ok: true,
              result: { granted: false },
            });
            return;
          }
          setConsentPromptOpen(true);
          const decided = await new Promise<boolean>((resolve) => {
            active.accessWaiters.push(resolve);
          });
          if (!isPortAlive(active)) return;
          sendReply(active, {
            pinwallStorage: STORAGE_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            result: { granted: decided },
          });
          return;
        }

        if (!granted) {
          if (declinedVersionRef.current !== active.versionId) {
            setConsentPromptOpen(true);
          }
          sendReply(active, {
            pinwallStorage: STORAGE_PROTOCOL_VERSION,
            id: req.id,
            ok: false,
            error: {
              code:
                declinedVersionRef.current === active.versionId
                  ? 'permission_denied'
                  : 'permission_required',
              message: 'Personal storage requires explicit permission for this version.',
            },
          });
          return;
        }

        switch (req.op) {
          case 'get': {
            const res = await getPersonalStorageKey(
              active.userId,
              active.artifactId,
              active.versionId,
              req.key,
            );
            if (!isPortAlive(active)) return;
            sendReply(active, {
              pinwallStorage: STORAGE_PROTOCOL_VERSION,
              id: req.id,
              ok: true,
              result: res.found
                ? {
                    found: true,
                    key: res.key,
                    value: res.value,
                    revision: res.revision,
                    byteSize: res.byte_size,
                    updatedAt: res.updated_at,
                  }
                : { found: false, key: res.key },
            });
            break;
          }
          case 'set': {
            const res = await setPersonalStorageKey(
              active.userId,
              active.artifactId,
              active.versionId,
              req.key,
              req.value,
              req.expectedRevision,
            );
            if (!isPortAlive(active)) return;
            optsRef.current.onMutated();
            sendReply(active, {
              pinwallStorage: STORAGE_PROTOCOL_VERSION,
              id: req.id,
              ok: true,
              result: {
                key: res.key,
                revision: res.revision,
                byteSize: res.byte_size,
                updatedAt: res.updated_at,
              },
            });
            break;
          }
          case 'delete': {
            const res = await deletePersonalStorageKey(
              active.userId,
              active.artifactId,
              active.versionId,
              req.key,
              req.expectedRevision,
            );
            if (!isPortAlive(active)) return;
            if (res.deleted) optsRef.current.onMutated();
            sendReply(active, {
              pinwallStorage: STORAGE_PROTOCOL_VERSION,
              id: req.id,
              ok: true,
              result: { deleted: res.deleted },
            });
            break;
          }
          case 'keys': {
            const res = await listPersonalStorageKeys(
              active.userId,
              active.artifactId,
              active.versionId,
              {
                prefix: req.prefix,
                limit: req.limit,
                cursor: req.cursor,
              },
            );
            if (!isPortAlive(active)) return;
            sendReply(active, {
              pinwallStorage: STORAGE_PROTOCOL_VERSION,
              id: req.id,
              ok: true,
              result: {
                items: res.items.map((item) => ({
                  key: item.key,
                  revision: item.revision,
                  byteSize: item.byte_size,
                  updatedAt: item.updated_at,
                })),
                nextCursor: res.next_cursor,
              },
            });
            break;
          }
        }
      } catch (caught) {
        if (isAccountMismatchError(caught)) {
          closeActivePort('Signed-in account changed.', 'disconnected');
          optsRef.current.onAccountMismatch();
          return;
        }
        if (!isPortAlive(active)) return;
        sendReply(active, {
          pinwallStorage: STORAGE_PROTOCOL_VERSION,
          id: req.id,
          ok: false,
          error: mapApiError(caught),
        });
      } finally {
        active.inFlight = Math.max(0, active.inFlight - 1);
      }
    },
    [isPortAlive, closeActivePort, sendReply, ensureAlignedStatus],
  );

  // Listen only for the initial MessagePort handshake from the direct artifact iframe.
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const root = frameRef.current?.contentWindow ?? null;
      // Reject nested frames and unrelated windows strictly: only the direct content iframe may connect.
      if (root === null || event.source !== root) return;
      const connect = parseStorageConnect(event.data);
      if (connect === null) return;
      if (event.ports.length !== 1) return;
      const incomingPort = event.ports[0];
      if (incomingPort === undefined) return;

      const cur = optsRef.current;
      const versionId = cur.currentVersionId;
      const now = Date.now();
      validProofsRef.current = validProofsRef.current.filter((item) => item.expiresAt > now);
      const matched =
        versionId === null
          ? undefined
          : validProofsRef.current.find((item) => item.proof === connect.proof);
      if (matched === undefined || versionId === null) {
        incomingPort.close();
        return;
      }

      // Replace any previous document's port (e.g. multi-page navigation or reconnect after revoke).
      closeActivePort('Replaced by new page connection.', 'disconnected');

      const active: ActivePort = {
        port: incomingPort,
        scopeKey: makeScopeKey(cur.userId, cur.artifactId, versionId),
        userId: cur.userId,
        artifactId: cur.artifactId,
        versionId,
        proof: matched.proof,
        expiresAt: matched.expiresAt,
        inFlight: 0,
        accessWaiters: [],
        expiryTimer: 0,
        closed: false,
      };
      active.expiryTimer = window.setTimeout(
        () => {
          if (activePortRef.current === active) {
            closeActivePort('Preview grant expired.', 'disconnected');
          }
        },
        Math.max(0, matched.expiresAt - now),
      );
      activePortRef.current = active;
      connectedBeforeLoadRef.current = true;
      setHasActivity(true);
      incomingPort.onmessage = (portEvent) => {
        void handlePortMessage(active, portEvent);
      };
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [closeActivePort, handlePortMessage]);

  const setFrame = useCallback((el: HTMLIFrameElement | null) => {
    frameRef.current = el;
  }, []);

  const onFrameLoad = useCallback(() => {
    if (connectedBeforeLoadRef.current) {
      // The document that just loaded already completed a valid handshake ahead of `load`.
      connectedBeforeLoadRef.current = false;
      return;
    }
    // A new document loaded without a valid handshake (e.g. external navigation or a page without
    // the storage SDK): tear down the previous document's port immediately.
    closeActivePort('Frame navigated.', 'disconnected');
  }, [closeActivePort]);

  const notifyGranted = useCallback(
    (updated: PersonalStorageStatus) => {
      const cur = optsRef.current;
      const expectedScope = makeScopeKey(cur.userId, cur.artifactId, cur.currentVersionId);
      if (!isStatusAligned(updated, cur.artifactId, cur.currentVersionId)) return;
      syncedStatusRef.current = { scopeKey: expectedScope, status: updated };
      declinedVersionRef.current = null;
      setConsentPromptOpen(false);
      resolveActiveWaiters(updated.granted_for_current);
    },
    [resolveActiveWaiters],
  );

  const notifyDeclined = useCallback(() => {
    declinedVersionRef.current = optsRef.current.currentVersionId;
    setConsentPromptOpen(false);
    resolveActiveWaiters(false);
  }, [resolveActiveWaiters]);

  const notifyRevoked = useCallback(() => {
    const cur = optsRef.current;
    const expectedScope = makeScopeKey(cur.userId, cur.artifactId, cur.currentVersionId);
    const prev = syncedStatusRef.current;
    if (prev !== null && prev.scopeKey === expectedScope) {
      syncedStatusRef.current = {
        scopeKey: expectedScope,
        status: {
          ...prev.status,
          granted_version_id: null,
          granted_version_number: null,
          granted_for_current: false,
        },
      };
    } else {
      syncedStatusRef.current = null;
    }
    declinedVersionRef.current = cur.currentVersionId;
    setConsentPromptOpen(false);
    closeActivePort('Personal storage access was revoked.', 'revoked');
  }, [closeActivePort]);

  return useMemo(
    () => ({
      setFrame,
      onFrameLoad,
      consentPromptOpen,
      hasActivity,
      notifyGranted,
      notifyDeclined,
      notifyRevoked,
    }),
    [
      setFrame,
      onFrameLoad,
      consentPromptOpen,
      hasActivity,
      notifyGranted,
      notifyDeclined,
      notifyRevoked,
    ],
  );
}
