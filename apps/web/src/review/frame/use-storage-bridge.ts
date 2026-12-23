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
  listPersonalStorageKeys,
  setPersonalStorageKey,
} from '../../api/personal-storage.ts';

/** Cap on concurrent in-flight storage RPCs per frame port to prevent runaway scripts. */
const MAX_IN_FLIGHT = 16;

interface ValidProof {
  proof: string;
  expiresAt: number;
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
  /** Live consent status from the server for this artifact. */
  status: PersonalStorageStatus | undefined;
  /** Called after a write/delete changes stored keys so status UI refreshes. */
  onMutated(): void;
}

export interface StorageBridge {
  /** Attach alongside `useFrameBridge.frameRef` to track the direct artifact iframe. */
  setFrame(el: HTMLIFrameElement | null): void;
  /** Call alongside `useFrameBridge.onFrameLoad` so external navigation closes stale ports. */
  onFrameLoad(): void;
  /** True while the artifact has asked for personal storage and awaits the user's decision. */
  consentPromptOpen: boolean;
  /** Notify the bridge when the user explicitly grants access in the trusted host UI. */
  notifyGranted(): void;
  /** Notify the bridge when the user declines the consent prompt in this viewer session. */
  notifyDeclined(): void;
  /** Notify the bridge when the user revokes access, closing/invalidating active access immediately. */
  notifyRevoked(): void;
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
 * - Requires a grant-bound `proof` matching an active, unexpired review grant for the current
 *   version of this HTML artifact, preventing externally navigated pages from reusing the
 *   `WindowProxy`.
 * - Transfers all RPCs and replies exclusively over the dedicated `MessagePort`; never calls
 *   `postMessage('*')` with user data.
 * - Never sends credentials, session tokens, or arbitrary API capabilities to the frame.
 * - Closes and invalidates the port on external navigation, version switch, grant expiry, account
 *   change, unmount or revocation.
 */
export function useStorageBridge(opts: StorageBridgeOptions): StorageBridge {
  const optsRef = useRef(opts);
  optsRef.current = opts;

  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const portRef = useRef<MessagePort | null>(null);
  const inFlightRef = useRef(0);
  const connectedBeforeLoadRef = useRef(false);
  const validProofsRef = useRef<ValidProof[]>([]);
  const declinedVersionRef = useRef<string | null>(null);
  const pendingAccessWaitersRef = useRef<Array<(granted: boolean) => void>>([]);
  const [consentPromptOpen, setConsentPromptOpen] = useState(false);

  const resolveAccessWaiters = useCallback((granted: boolean) => {
    const waiters = pendingAccessWaitersRef.current;
    pendingAccessWaitersRef.current = [];
    for (const resolve of waiters) resolve(granted);
  }, []);

  const closePort = useCallback(
    (reason: string) => {
      const port = portRef.current;
      portRef.current = null;
      inFlightRef.current = 0;
      connectedBeforeLoadRef.current = false;
      resolveAccessWaiters(false);
      if (port !== null) {
        const ev: StoragePortEvent = {
          pinwallStorage: STORAGE_PROTOCOL_VERSION,
          type: 'disconnected',
          reason,
        };
        try {
          port.postMessage(ev);
        } catch {
          // Port may already be detached when the iframe document unloaded.
        }
        port.onmessage = null;
        port.close();
      }
    },
    [resolveAccessWaiters],
  );

  // Scope reset: switching user, artifact, or version (or leaving the current version) tears down
  // all valid proofs, pending prompts and the active port immediately.
  const scopeKey = `${opts.userId}:${opts.artifactId}:${opts.currentVersionId ?? ''}`;
  const prevScopeRef = useRef(scopeKey);
  useEffect(() => {
    if (prevScopeRef.current !== scopeKey) {
      prevScopeRef.current = scopeKey;
      validProofsRef.current = [];
      declinedVersionRef.current = null;
      setConsentPromptOpen(false);
      closePort('Scope changed.');
    }
  }, [scopeKey, closePort]);

  // Register grant proof and schedule expiry cleanup; supports review grant renewal seamlessly by
  // retaining the previous unexpired proof alongside the newly issued proof for the same version.
  useEffect(() => {
    if (
      opts.currentVersionId === null ||
      opts.proof === undefined ||
      opts.expiresAt === undefined
    ) {
      validProofsRef.current = [];
      closePort('Personal storage unavailable for this view.');
      return;
    }
    const now = Date.now();
    const kept = validProofsRef.current.filter(
      (item) => item.expiresAt > now && item.proof !== opts.proof,
    );
    // Keep at most the loaded grant and the latest renewed grant.
    const next = [...kept.slice(-1), { proof: opts.proof, expiresAt: opts.expiresAt }];
    validProofsRef.current = next;

    const latestExpiry = Math.max(...next.map((item) => item.expiresAt));
    const delay = Math.max(0, latestExpiry - now);
    const timer = window.setTimeout(() => {
      validProofsRef.current = validProofsRef.current.filter((item) => item.expiresAt > Date.now());
      if (validProofsRef.current.length === 0) {
        closePort('Preview grant expired.');
      }
    }, delay);
    return () => window.clearTimeout(timer);
  }, [opts.currentVersionId, opts.proof, opts.expiresAt, closePort]);

  // Close the port on unmount.
  useEffect(() => () => closePort('Viewer unmounted.'), [closePort]);

  const sendReply = useCallback((port: MessagePort, reply: StoragePortReply) => {
    if (portRef.current !== port) return;
    try {
      port.postMessage(reply);
    } catch {
      // Ignored if the iframe navigated away mid-flight.
    }
  }, []);

  const handlePortMessage = useCallback(
    async (port: MessagePort, event: MessageEvent) => {
      if (portRef.current !== port) return;
      const req = parseStoragePortRequest(event.data);
      if (req === null) {
        const rawId =
          event.data &&
          typeof event.data === 'object' &&
          typeof (event.data as { id?: unknown }).id === 'string'
            ? (event.data as { id: string }).id
            : null;
        if (rawId !== null) {
          sendReply(port, {
            pinwallStorage: STORAGE_PROTOCOL_VERSION,
            id: rawId,
            ok: false,
            error: { code: 'invalid_request', message: 'Invalid storage request.' },
          });
        }
        return;
      }

      const cur = optsRef.current;
      const versionId = cur.currentVersionId;
      if (versionId === null) {
        sendReply(port, {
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

      const granted = cur.status?.granted_for_current === true;

      if (req.op === 'status') {
        sendReply(port, {
          pinwallStorage: STORAGE_PROTOCOL_VERSION,
          id: req.id,
          ok: true,
          result: {
            available: true,
            granted,
            limits: limitsSnapshot(cur.status),
          },
        });
        return;
      }

      if (req.op === 'request_access') {
        if (granted) {
          sendReply(port, {
            pinwallStorage: STORAGE_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            result: { granted: true },
          });
          return;
        }
        if (declinedVersionRef.current === versionId) {
          sendReply(port, {
            pinwallStorage: STORAGE_PROTOCOL_VERSION,
            id: req.id,
            ok: true,
            result: { granted: false },
          });
          return;
        }
        setConsentPromptOpen(true);
        const decided = await new Promise<boolean>((resolve) => {
          pendingAccessWaitersRef.current.push(resolve);
        });
        sendReply(port, {
          pinwallStorage: STORAGE_PROTOCOL_VERSION,
          id: req.id,
          ok: true,
          result: { granted: decided },
        });
        return;
      }

      if (!granted) {
        // Surface a quiet host prompt once if the user has not already declined this version.
        if (declinedVersionRef.current !== versionId) {
          setConsentPromptOpen(true);
        }
        sendReply(port, {
          pinwallStorage: STORAGE_PROTOCOL_VERSION,
          id: req.id,
          ok: false,
          error: {
            code:
              declinedVersionRef.current === versionId
                ? 'permission_denied'
                : 'permission_required',
            message: 'Personal storage requires explicit permission for this version.',
          },
        });
        return;
      }

      if (inFlightRef.current >= MAX_IN_FLIGHT) {
        sendReply(port, {
          pinwallStorage: STORAGE_PROTOCOL_VERSION,
          id: req.id,
          ok: false,
          error: { code: 'rate_limited', message: 'Too many concurrent storage requests.' },
        });
        return;
      }

      inFlightRef.current += 1;
      try {
        switch (req.op) {
          case 'get': {
            const res = await getPersonalStorageKey(cur.artifactId, versionId, req.key);
            sendReply(port, {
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
              cur.artifactId,
              versionId,
              req.key,
              req.value,
              req.expectedRevision,
            );
            cur.onMutated();
            sendReply(port, {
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
              cur.artifactId,
              versionId,
              req.key,
              req.expectedRevision,
            );
            if (res.deleted) cur.onMutated();
            sendReply(port, {
              pinwallStorage: STORAGE_PROTOCOL_VERSION,
              id: req.id,
              ok: true,
              result: { deleted: res.deleted },
            });
            break;
          }
          case 'keys': {
            const res = await listPersonalStorageKeys(cur.artifactId, versionId, {
              prefix: req.prefix,
              limit: req.limit,
              cursor: req.cursor,
            });
            sendReply(port, {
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
        sendReply(port, {
          pinwallStorage: STORAGE_PROTOCOL_VERSION,
          id: req.id,
          ok: false,
          error: mapApiError(caught),
        });
      } finally {
        inFlightRef.current = Math.max(0, inFlightRef.current - 1);
      }
    },
    [sendReply],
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

      const now = Date.now();
      const matched = validProofsRef.current.some(
        (item) => item.expiresAt > now && item.proof === connect.proof,
      );
      if (!matched) {
        incomingPort.close();
        return;
      }

      // Replace any previous document's port (e.g. multi-page navigation inside the same artifact).
      closePort('Replaced by new page connection.');
      portRef.current = incomingPort;
      connectedBeforeLoadRef.current = true;
      incomingPort.onmessage = (portEvent) => {
        void handlePortMessage(incomingPort, portEvent);
      };
    };

    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [closePort, handlePortMessage]);

  const setFrame = useCallback((el: HTMLIFrameElement | null) => {
    frameRef.current = el;
  }, []);

  const onFrameLoad = useCallback(() => {
    if (connectedBeforeLoadRef.current) {
      // The document that just loaded already completed a valid handshake ahead of `load`.
      connectedBeforeLoadRef.current = false;
      return;
    }
    // A new document loaded without a valid handshake (e.g. navigated to an external page or a page
    // without the storage SDK): tear down the previous document's port immediately.
    closePort('Frame navigated.');
  }, [closePort]);

  const notifyGranted = useCallback(() => {
    declinedVersionRef.current = null;
    setConsentPromptOpen(false);
    resolveAccessWaiters(true);
  }, [resolveAccessWaiters]);

  const notifyDeclined = useCallback(() => {
    declinedVersionRef.current = optsRef.current.currentVersionId;
    setConsentPromptOpen(false);
    resolveAccessWaiters(false);
  }, [resolveAccessWaiters]);

  const notifyRevoked = useCallback(() => {
    declinedVersionRef.current = optsRef.current.currentVersionId;
    setConsentPromptOpen(false);
    resolveAccessWaiters(false);
    const port = portRef.current;
    if (port !== null) {
      const ev: StoragePortEvent = {
        pinwallStorage: STORAGE_PROTOCOL_VERSION,
        type: 'revoked',
        reason: 'Personal storage access was revoked.',
      };
      try {
        port.postMessage(ev);
      } catch {
        // Ignored if the iframe document is already gone.
      }
    }
  }, [resolveAccessWaiters]);

  return useMemo(
    () => ({
      setFrame,
      onFrameLoad,
      consentPromptOpen,
      notifyGranted,
      notifyDeclined,
      notifyRevoked,
    }),
    [setFrame, onFrameLoad, consentPromptOpen, notifyGranted, notifyDeclined, notifyRevoked],
  );
}
