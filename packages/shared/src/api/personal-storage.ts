import { z } from 'zod';
import { page, Timestamp, wellFormed } from './common.ts';

/**
 * Request header sent by the trusted Pinwall host on every personal-storage session API call so
 * the server verifies the active session cookie still belongs to the same account shown in the tab.
 * Never used to choose scope; the server always scopes by the authenticated session user.
 */
export const PERSONAL_STORAGE_USER_HEADER = 'x-pinwall-expected-user';

/** Maximum UTF-8 byte length of a personal storage key. */
export const PERSONAL_STORAGE_MAX_KEY_BYTES = 256;
/** Maximum UTF-8 byte length of one JSON-serialized value (256 KiB). */
export const PERSONAL_STORAGE_MAX_VALUE_BYTES = 256 * 1024;
/** Maximum keys stored per (user, artifact). */
export const PERSONAL_STORAGE_MAX_KEYS_PER_ARTIFACT = 1_000;
/** Maximum combined key + JSON value bytes per (user, artifact) (5 MiB). */
export const PERSONAL_STORAGE_MAX_BYTES_PER_ARTIFACT = 5 * 1024 * 1024;
/** Maximum combined key + JSON value bytes across all artifacts for one user (100 MiB). */
export const PERSONAL_STORAGE_MAX_BYTES_PER_USER = 100 * 1024 * 1024;

export const PersonalStorageKey = wellFormed(z.string().min(1).max(PERSONAL_STORAGE_MAX_KEY_BYTES))
  .refine((s) => !s.includes('\u0000'), {
    message: 'Invalid storage key.',
  })
  .refine((s) => new TextEncoder().encode(s).byteLength <= PERSONAL_STORAGE_MAX_KEY_BYTES, {
    message: `Storage key exceeds ${PERSONAL_STORAGE_MAX_KEY_BYTES} UTF-8 bytes.`,
  });

/** Any valid JSON value, including `null`. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export function isJsonValue(value: unknown, depth = 0): value is JsonValue {
  // Depth > 64 stops deeply nested or cyclic payloads passed over postMessage/MessagePort.
  if (depth > 64) return false;
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      // Sparse array holes (e.g. `new Array(2)`) are not valid JSON values.
      if (!(i in value) || !isJsonValue(value[i], depth + 1)) return false;
    }
    return true;
  }
  if (typeof value === 'object') {
    // Reject non-plain objects (Date, Map, Set, RegExp, Uint8Array, class instances) that
    // structured cloning transmits across MessagePort and JSON.stringify would silently coerce.
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return false;
    for (const v of Object.values(value as Record<string, unknown>)) {
      if (!isJsonValue(v, depth + 1)) return false;
    }
    return true;
  }
  return false;
}

/**
 * Runtime-validated JSON value schema. Uses a non-recursive union for OpenAPI / Hono type
 * generation while `isJsonValue` recursively validates arbitrary JSON depth at runtime.
 */
export const JsonValueSchema = z
  .union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(z.unknown()),
    z.record(z.string(), z.unknown()),
  ])
  .refine((value) => isJsonValue(value), {
    message: 'Value must be valid JSON.',
  });

export const PersonalStorageStatus = z.object({
  artifact_id: z.string(),
  supported: z.boolean(),
  current_version_id: z.string().nullable(),
  current_version_number: z.number().int().nullable(),
  granted_version_id: z.string().nullable(),
  granted_version_number: z.number().int().nullable(),
  granted_for_current: z.boolean(),
  entry_count: z.number().int(),
  used_bytes: z.number().int(),
  max_bytes: z.number().int(),
  max_keys: z.number().int(),
  max_value_bytes: z.number().int(),
});
export type PersonalStorageStatus = z.infer<typeof PersonalStorageStatus>;

export const PersonalStorageGrantRequest = z.object({
  version_id: z.string().min(1).max(100),
});
export type PersonalStorageGrantRequest = z.infer<typeof PersonalStorageGrantRequest>;

export const PersonalStorageGetRequest = z.object({
  version_id: z.string().min(1).max(100),
  key: PersonalStorageKey,
});
export type PersonalStorageGetRequest = z.infer<typeof PersonalStorageGetRequest>;

export const PersonalStorageGetResult = z
  .object({
    found: z.boolean(),
    key: z.string(),
    value: z.unknown().optional(),
    revision: z.number().int().min(1).optional(),
    byte_size: z.number().int().min(0).optional(),
    updated_at: Timestamp.optional(),
  })
  .superRefine((data, ctx) => {
    if (data.found) {
      if (data.value === undefined || !isJsonValue(data.value)) {
        ctx.addIssue({
          code: 'custom',
          path: ['value'],
          message: 'Missing or invalid JSON value when found is true.',
        });
      }
      if (data.revision === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['revision'],
          message: 'Missing revision when found is true.',
        });
      }
      if (data.byte_size === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['byte_size'],
          message: 'Missing byte_size when found is true.',
        });
      }
      if (data.updated_at === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['updated_at'],
          message: 'Missing updated_at when found is true.',
        });
      }
    }
  });
export type PersonalStorageGetResult =
  | { found: false; key: string }
  | {
      found: true;
      key: string;
      value: JsonValue;
      revision: number;
      byte_size: number;
      updated_at: number;
    };

export const PersonalStorageSetRequest = z.object({
  version_id: z.string().min(1).max(100),
  key: PersonalStorageKey,
  value: JsonValueSchema,
  /** Optional optimistic concurrency check: 0 requires the key not to exist yet. */
  expected_revision: z.number().int().min(0).optional(),
});
export type PersonalStorageSetRequest = z.infer<typeof PersonalStorageSetRequest>;

export const PersonalStorageSetResult = z.object({
  key: z.string(),
  revision: z.number().int().min(1),
  byte_size: z.number().int().min(0),
  updated_at: Timestamp,
});
export type PersonalStorageSetResult = z.infer<typeof PersonalStorageSetResult>;

export const PersonalStorageDeleteRequest = z.object({
  version_id: z.string().min(1).max(100),
  key: PersonalStorageKey,
  expected_revision: z.number().int().min(1).optional(),
});
export type PersonalStorageDeleteRequest = z.infer<typeof PersonalStorageDeleteRequest>;

export const PersonalStorageDeleteResult = z.object({
  deleted: z.boolean(),
});
export type PersonalStorageDeleteResult = z.infer<typeof PersonalStorageDeleteResult>;

export const PersonalStorageKeyItem = z.object({
  key: z.string(),
  revision: z.number().int().min(1),
  byte_size: z.number().int().min(0),
  updated_at: Timestamp,
});
export type PersonalStorageKeyItem = z.infer<typeof PersonalStorageKeyItem>;

export const PersonalStorageKeyList = page(PersonalStorageKeyItem);
export type PersonalStorageKeyList = z.infer<typeof PersonalStorageKeyList>;

export const PersonalStorageClearResult = z.object({
  deleted_keys: z.number().int(),
  freed_bytes: z.number().int(),
});
export type PersonalStorageClearResult = z.infer<typeof PersonalStorageClearResult>;

export const UserPersonalStorageArtifact = z.object({
  artifact_id: z.string(),
  /** Null when the user can no longer view the artifact, so its name is not leaked. */
  artifact_name: z.string().nullable(),
  project_id: z.string().nullable(),
  project_name: z.string().nullable(),
  accessible: z.boolean(),
  entry_count: z.number().int(),
  used_bytes: z.number().int(),
  max_bytes: z.number().int(),
  updated_at: Timestamp.nullable(),
  granted_version_id: z.string().nullable(),
  granted_version_number: z.number().int().nullable(),
  current_version_id: z.string().nullable(),
  current_version_number: z.number().int().nullable(),
  granted_for_current: z.boolean(),
});
export type UserPersonalStorageArtifact = z.infer<typeof UserPersonalStorageArtifact>;

export const UserPersonalStorageSummary = z.object({
  total_bytes: z.number().int(),
  max_total_bytes: z.number().int(),
  total_keys: z.number().int(),
  artifact_count: z.number().int(),
  items: z.array(UserPersonalStorageArtifact),
});
export type UserPersonalStorageSummary = z.infer<typeof UserPersonalStorageSummary>;
