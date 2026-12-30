import {
  createECDH,
  createHash,
  createPrivateKey,
  type KeyObject,
  randomBytes,
  sign,
} from 'node:crypto';
import type { Config } from '../config/types.ts';
import { publicUrl } from '../http/public-url.ts';
import { deriveKey } from '../lib/crypto.ts';

/** How long a viewer token lives. AgentCore refuses tokens with about 61 seconds or less left. */
export const VIEWER_TOKEN_TTL_SECONDS = 120;
/** The `client_id` claim, which AgentCore's `allowedClients` checks. */
export const VIEWER_TOKEN_CLIENT_ID = 'pinwall';

/** The order of P-256's group: a private key is a number from 1 to this, exclusive. */
const P256_ORDER = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');

export interface PublicJwk {
  kty: 'EC';
  crv: 'P-256';
  x: string;
  y: string;
  kid: string;
  alg: 'ES256';
  use: 'sig';
}

interface SigningKey {
  privateKey: KeyObject;
  publicJwk: PublicJwk;
}

/** `<PINWALL_PUBLIC_ORIGIN>/viewer-tokens`: apart from the origin, which issues `/mcp`'s tokens. */
export function viewerTokenIssuer(config: Pick<Config, 'publicOrigin'>): string {
  return publicUrl(config, '/viewer-tokens');
}

const keys = new WeakMap<Buffer, SigningKey>();

/**
 * The ES256 key viewer tokens are signed with, derived from the instance secret: HKDF gives 32
 * bytes, used as the P-256 private key when they are a valid one (all but about one secret in
 * 2^32), else derived again with a counter. Rotating the secret rotates the key.
 */
export function viewerTokenKey(secret: Buffer): SigningKey {
  const known = keys.get(secret);
  if (known !== undefined) return known;
  for (let i = 0; ; i++) {
    const d = deriveKey(secret, i === 0 ? 'viewer-token-signing' : `viewer-token-signing:${i}`);
    const value = BigInt(`0x${d.toString('hex')}`);
    if (value === 0n || value >= P256_ORDER) continue;
    const ecdh = createECDH('prime256v1');
    ecdh.setPrivateKey(d);
    const point = ecdh.getPublicKey(); // 0x04, then x and y
    const x = point.subarray(1, 33).toString('base64url');
    const y = point.subarray(33, 65).toString('base64url');
    // RFC 7638: the required members, in lexical order, without whitespace.
    const kid = createHash('sha256')
      .update(JSON.stringify({ crv: 'P-256', kty: 'EC', x, y }))
      .digest('base64url');
    const key: SigningKey = {
      privateKey: createPrivateKey({
        key: { kty: 'EC', crv: 'P-256', x, y, d: d.toString('base64url') },
        format: 'jwk',
      }),
      publicJwk: { kty: 'EC', crv: 'P-256', x, y, kid, alg: 'ES256', use: 'sig' },
    };
    keys.set(secret, key);
    return key;
  }
}

/** The key set `jwks_uri` serves. */
export function viewerTokenJwks(secret: Buffer): { keys: PublicJwk[] } {
  return { keys: [viewerTokenKey(secret).publicJwk] };
}

/**
 * The discovery document: only what a verifier needs. Pinwall offers no login at this issuer, so
 * it names no authorization or token endpoint.
 */
export function viewerTokenDiscovery(config: Pick<Config, 'publicOrigin'>) {
  const issuer = viewerTokenIssuer(config);
  return {
    issuer,
    jwks_uri: `${issuer}/jwks.json`,
    id_token_signing_alg_values_supported: ['ES256'],
    subject_types_supported: ['public'],
    response_types_supported: ['id_token'],
  };
}

export interface ViewerTokenClaims {
  /** The viewer's user id. */
  sub: string;
  aud: string;
  artifactId: string;
  versionId: string;
  /** The runtime's name of the one tool the token is for. */
  runtimeTool: string;
}

/**
 * Signs a viewer token for one call (design §4.1). `now` is epoch milliseconds. Returns the token
 * and its `jti`, which goes in the log line of the call; the token itself never goes anywhere but
 * the runtime.
 */
export function signViewerToken(
  config: Pick<Config, 'publicOrigin'> & { secretKey: Buffer | null },
  claims: ViewerTokenClaims,
  now: number,
): { token: string; jti: string } {
  if (config.secretKey === null) throw new Error('The instance secret is not loaded');
  const key = viewerTokenKey(config.secretKey);
  const iat = Math.floor(now / 1000);
  const jti = randomBytes(16).toString('base64url');
  const part = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const input = `${part({ alg: 'ES256', typ: 'JWT', kid: key.publicJwk.kid })}.${part({
    iss: viewerTokenIssuer(config),
    sub: claims.sub,
    aud: claims.aud,
    iat,
    exp: iat + VIEWER_TOKEN_TTL_SECONDS,
    jti,
    client_id: VIEWER_TOKEN_CLIENT_ID,
    pinwall_artifact: claims.artifactId,
    pinwall_version: claims.versionId,
    pinwall_tool: claims.runtimeTool,
  })}`;
  const signature = sign('sha256', Buffer.from(input), {
    key: key.privateKey,
    dsaEncoding: 'ieee-p1363',
  });
  return { token: `${input}.${signature.toString('base64url')}`, jti };
}
