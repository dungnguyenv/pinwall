/**
 * Isolated postMessage + MessagePort protocol between the trusted Pinwall review viewer and an
 * artifact's direct iframe using `window.pinwall.storage`. Kept strictly separate from the
 * annotator comment channel (`protocol.ts`).
 */
import * as z from 'zod';
import {
  isJsonValue,
  PERSONAL_STORAGE_MAX_KEY_BYTES,
  PersonalStorageKey,
} from './api/personal-storage.ts';

export const STORAGE_PROTOCOL_VERSION = 1;
export const STORAGE_SDK_PATH = '__pinwall/storage.js';
export const STORAGE_META_NAME = 'pinwall-storage';

/** Initial handshake message sent from the direct artifact iframe to transfer a dedicated MessagePort. */
export const StorageConnectMessage = z.object({
  pinwallStorage: z.literal(STORAGE_PROTOCOL_VERSION),
  type: z.literal('connect'),
  proof: z.string().min(16).max(200),
});
export type StorageConnectMessage = z.infer<typeof StorageConnectMessage>;

const RequestId = z.string().min(1).max(64);

/** Requests accepted over the dedicated MessagePort after handshake verification. */
export const StoragePortRequest = z.discriminatedUnion('op', [
  z.object({
    pinwallStorage: z.literal(STORAGE_PROTOCOL_VERSION),
    id: RequestId,
    op: z.literal('status'),
  }),
  z.object({
    pinwallStorage: z.literal(STORAGE_PROTOCOL_VERSION),
    id: RequestId,
    op: z.literal('request_access'),
  }),
  z.object({
    pinwallStorage: z.literal(STORAGE_PROTOCOL_VERSION),
    id: RequestId,
    op: z.literal('get'),
    key: PersonalStorageKey,
  }),
  z.object({
    pinwallStorage: z.literal(STORAGE_PROTOCOL_VERSION),
    id: RequestId,
    op: z.literal('set'),
    key: PersonalStorageKey,
    value: z.unknown().refine((v) => isJsonValue(v), { message: 'Value must be valid JSON.' }),
    expectedRevision: z.number().int().min(0).optional(),
  }),
  z.object({
    pinwallStorage: z.literal(STORAGE_PROTOCOL_VERSION),
    id: RequestId,
    op: z.literal('delete'),
    key: PersonalStorageKey,
    expectedRevision: z.number().int().min(1).optional(),
  }),
  z.object({
    pinwallStorage: z.literal(STORAGE_PROTOCOL_VERSION),
    id: RequestId,
    op: z.literal('keys'),
    prefix: z.string().max(PERSONAL_STORAGE_MAX_KEY_BYTES).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    cursor: z.string().min(1).max(1000).optional(),
  }),
]);
export type StoragePortRequest = z.infer<typeof StoragePortRequest>;

export type StorageSdkErrorCode =
  | 'unavailable'
  | 'permission_required'
  | 'permission_denied'
  | 'invalid_request'
  | 'invalid_key'
  | 'invalid_value'
  | 'value_too_large'
  | 'quota_exceeded'
  | 'revision_conflict'
  | 'rate_limited'
  | 'disconnected';

export interface StoragePortReply {
  pinwallStorage: typeof STORAGE_PROTOCOL_VERSION;
  id: string;
  ok: boolean;
  result?: unknown;
  error?: {
    code: StorageSdkErrorCode;
    message: string;
    currentRevision?: number;
  };
}

export interface StoragePortEvent {
  pinwallStorage: typeof STORAGE_PROTOCOL_VERSION;
  type: 'disconnected' | 'revoked';
  reason?: string;
}

export function parseStorageConnect(data: unknown): StorageConnectMessage | null {
  const parsed = StorageConnectMessage.safeParse(data);
  return parsed.success ? parsed.data : null;
}

export function parseStoragePortRequest(data: unknown): StoragePortRequest | null {
  const parsed = StoragePortRequest.safeParse(data);
  return parsed.success ? parsed.data : null;
}
