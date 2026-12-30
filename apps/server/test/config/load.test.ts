import { describe, expect, test } from 'vitest';
import { loadConfig } from '../../src/config/load.ts';
import { parseDuration, parseList, parseSize } from '../../src/config/parse.ts';
import { ConfigError } from '../../src/config/types.ts';

function issuesOf(env: Record<string, string | undefined>): string[] {
  try {
    loadConfig(env);
  } catch (e) {
    return (e as ConfigError).issues;
  }
  throw new Error('expected ConfigError');
}

test('defaults', () => {
  const c = loadConfig({ PINWALL_DATA_DIR: '/tmp/pw' });
  expect(c.publicOrigin).toBe('http://localhost:8080');
  expect(c.database).toEqual({ kind: 'sqlite', path: '/tmp/pw/pinwall.db' });
  expect(c.storage).toEqual({ kind: 'local', dir: '/tmp/pw/blobs' });
  expect(c.isolation).toEqual({ mode: 'single-domain' });
  expect(c.limits.maxUploadBytes).toBe(95_000_000);
  expect(c.limits.maxInlineBytes).toBe(2_000_000);
  expect(c.access.recheckIntervalMs).toBe(12 * 3600_000);
  expect(c.oidc).toBeNull();
  expect(c.trustProxy).toBe(false);
  expect(c.liveStreamsPerAddress).toBe(20);
});

test('every remaining default matches the roadmap table', () => {
  const c = loadConfig({});
  expect(c.publicHttps).toBe(false);
  expect(c.listen).toEqual({ host: '0.0.0.0', port: 8080 });
  expect(c.dataDir).toBe('/data');
  expect(c.secretKey).toBeNull();
  expect(c.limits).toEqual({
    maxUploadBytes: 95_000_000,
    maxInlineBytes: 2_000_000,
    maxFileBytes: 50_000_000,
    maxVersionBytes: 500_000_000,
    maxFiles: 10_000,
    maxExpansionRatio: 100,
  });
  expect(c.ttl).toEqual({
    sessionMs: 30 * 86_400_000,
    previewMs: 12 * 3_600_000,
    uploadSessionMs: 10 * 60_000,
  });
  expect(c.access).toEqual({
    adminEmails: [],
    memberEmails: [],
    memberDomains: [],
    recheckIntervalMs: 12 * 3_600_000,
  });
  expect(c.metrics).toEqual({ port: 9464 });
  expect(c.logLevel).toBe('info');
  expect(c.webDir).toBeNull();
  expect(c.warnings).toEqual([]);
});

test('treats empty variables as unset', () => {
  const c = loadConfig({ PINWALL_PORT: '', PINWALL_PUBLIC_ORIGIN: '  ', PINWALL_STORAGE: '' });
  expect(c.listen.port).toBe(8080);
  expect(c.publicOrigin).toBe('http://localhost:8080');
  expect(c.storage.kind).toBe('local');
});

describe('_FILE secrets', () => {
  test('reads _FILE secrets, trimmed', () => {
    const c = loadConfig(
      {
        PINWALL_OIDC_ISSUER: 'https://idp.example',
        PINWALL_OIDC_CLIENT_ID: 'c',
        PINWALL_OIDC_CLIENT_SECRET_FILE: '/run/s',
      },
      { readFile: () => 's3cret\n' },
    );
    expect(c.oidc?.clientSecret).toBe('s3cret');
  });

  test('rejects both value and _FILE', () => {
    expect(() =>
      loadConfig(
        { PINWALL_SECRET_KEY: 'a'.repeat(64), PINWALL_SECRET_KEY_FILE: '/x' },
        { readFile: () => 'b' },
      ),
    ).toThrow(/PINWALL_SECRET_KEY.*only one/);
  });

  test('reports unreadable and empty files by variable name', () => {
    const env = { PINWALL_DATABASE_URL_FILE: '/run/db' };
    const unreadable = () => {
      throw Object.assign(new Error('boom'), { code: 'ENOENT' });
    };
    expect(() => loadConfig(env, { readFile: unreadable })).toThrow(
      /PINWALL_DATABASE_URL_FILE: cannot read \/run\/db \(ENOENT\)/,
    );
    expect(() => loadConfig(env, { readFile: () => ' \n' })).toThrow(
      /PINWALL_DATABASE_URL_FILE: .* is empty/,
    );
  });

  test('every secret accepts a _FILE variant', () => {
    const files: Record<string, string> = {
      '/s/db': 'postgres://u:p@h/db\n',
      '/s/ak': 'AKIA\n',
      '/s/sk': 'sekret\n',
      '/s/key': `${'ab'.repeat(32)}\n`,
    };
    const c = loadConfig(
      {
        PINWALL_DATABASE_URL_FILE: '/s/db',
        PINWALL_STORAGE: 's3',
        PINWALL_S3_BUCKET: 'b',
        PINWALL_S3_ACCESS_KEY_ID_FILE: '/s/ak',
        PINWALL_S3_SECRET_ACCESS_KEY_FILE: '/s/sk',
        PINWALL_SECRET_KEY_FILE: '/s/key',
      },
      { readFile: (path) => files[path] ?? '' },
    );
    expect(c.database).toMatchObject({ kind: 'postgres', url: 'postgres://u:p@h/db' });
    expect(c.storage).toMatchObject({ kind: 's3', accessKeyId: 'AKIA', secretAccessKey: 'sekret' });
    expect(c.secretKey?.equals(Buffer.alloc(32, 0xab))).toBe(true);
  });
});

test('collects every issue', () => {
  try {
    loadConfig({ PINWALL_ISOLATION: 'content-domain', PINWALL_STORAGE: 's3', PINWALL_PORT: 'x' });
  } catch (e) {
    expect((e as ConfigError).issues).toHaveLength(3);
    return;
  }
  throw new Error('expected ConfigError');
});

test('a ConfigError names each variable and joins the issues in its message', () => {
  const issues = issuesOf({ PINWALL_PORT: 'x', PINWALL_LOG_LEVEL: 'loud' });
  expect(issues).toHaveLength(2);
  expect(issues[0]).toMatch(/^PINWALL_PORT: /);
  expect(issues[1]).toMatch(/^PINWALL_LOG_LEVEL: /);
  try {
    loadConfig({ PINWALL_PORT: 'x' });
  } catch (e) {
    expect(e).toBeInstanceOf(ConfigError);
    expect((e as Error).message).toContain('PINWALL_PORT');
  }
});

test('loadConfig does not touch the filesystem for the data dir', () => {
  expect(() => loadConfig({ PINWALL_DATA_DIR: '/definitely/not/there' })).not.toThrow();
});

describe('origins', () => {
  test('public origin must be an origin', () => {
    expect(() => loadConfig({ PINWALL_PUBLIC_ORIGIN: 'https://a.example/sub' })).toThrow(/no path/);
    expect(loadConfig({ PINWALL_PUBLIC_ORIGIN: 'https://a.example/' }).publicOrigin).toBe(
      'https://a.example',
    );
  });

  test('public origin rejects other schemes, queries and non-URLs', () => {
    for (const bad of [
      'ftp://a.example',
      'a.example',
      'https://a.example?x=1',
      'https://u@a.example',
    ]) {
      expect(issuesOf({ PINWALL_PUBLIC_ORIGIN: bad })).toHaveLength(1);
    }
  });

  test('public origin keeps a non-default port and sets publicHttps', () => {
    const c = loadConfig({ PINWALL_PUBLIC_ORIGIN: 'https://a.example:8443' });
    expect(c.publicOrigin).toBe('https://a.example:8443');
    expect(c.publicHttps).toBe(true);
    expect(loadConfig({ PINWALL_PUBLIC_ORIGIN: 'https://a.example:443' }).publicOrigin).toBe(
      'https://a.example',
    );
  });

  test('content origin must not be the app host or its parent', () => {
    const base = {
      PINWALL_PUBLIC_ORIGIN: 'https://pinwall.example.com',
      PINWALL_ISOLATION: 'content-domain',
    };
    expect(() =>
      loadConfig({ ...base, PINWALL_CONTENT_ORIGIN: 'https://pinwall.example.com' }),
    ).toThrow();
    expect(() => loadConfig({ ...base, PINWALL_CONTENT_ORIGIN: 'https://example.com' })).toThrow();
    const ok = loadConfig({ ...base, PINWALL_CONTENT_ORIGIN: 'https://content.example.com' });
    expect(ok.warnings.join()).toMatch(/registrable domain/);
    expect(
      loadConfig({ ...base, PINWALL_CONTENT_ORIGIN: 'https://pw-content.net' }).warnings,
    ).toEqual([]);
  });

  test('content origin is split into scheme, host and port', () => {
    const base = { PINWALL_ISOLATION: 'content-domain' };
    expect(
      loadConfig({ ...base, PINWALL_CONTENT_ORIGIN: 'https://pw-content.net' }).isolation,
    ).toEqual({
      mode: 'content-domain',
      contentOrigin: { scheme: 'https', host: 'pw-content.net' },
    });
    expect(
      loadConfig({ ...base, PINWALL_CONTENT_ORIGIN: 'http://pw.localhost:8081' }).isolation,
    ).toEqual({
      mode: 'content-domain',
      contentOrigin: { scheme: 'http', host: 'pw.localhost', port: 8081 },
    });
  });

  test('content origin needs a domain name, a bare origin and a valid isolation mode', () => {
    const base = { PINWALL_ISOLATION: 'content-domain' };
    expect(() => loadConfig({ ...base, PINWALL_CONTENT_ORIGIN: 'http://127.0.0.1:9000' })).toThrow(
      /domain name/,
    );
    expect(() => loadConfig({ ...base, PINWALL_CONTENT_ORIGIN: 'https://c.net/x' })).toThrow(
      /no path/,
    );
    expect(() => loadConfig({ PINWALL_ISOLATION: 'sideways' })).toThrow(/PINWALL_ISOLATION/);
  });

  test('an https app refuses an http content origin, whose frames the browser would block', () => {
    const base = { PINWALL_ISOLATION: 'content-domain' };
    expect(
      issuesOf({
        ...base,
        PINWALL_PUBLIC_ORIGIN: 'https://pinwall.example',
        PINWALL_CONTENT_ORIGIN: 'http://pw-content.net',
      }),
    ).toEqual([expect.stringMatching(/^PINWALL_CONTENT_ORIGIN: must use https/)]);
    // Framing https content from an http app is not mixed content.
    expect(
      loadConfig({
        ...base,
        PINWALL_PUBLIC_ORIGIN: 'http://pinwall.localhost:8080',
        PINWALL_CONTENT_ORIGIN: 'https://pw-content.net',
      }).isolation,
    ).toMatchObject({ contentOrigin: { scheme: 'https' } });
    expect(
      loadConfig({
        ...base,
        PINWALL_PUBLIC_ORIGIN: 'https://pinwall.example',
        PINWALL_CONTENT_ORIGIN: 'https://pw-content.net',
      }).isolation,
    ).toMatchObject({ contentOrigin: { scheme: 'https' } });
  });

  test('a registrable domain under a private suffix counts as shared', () => {
    const c = loadConfig({
      PINWALL_PUBLIC_ORIGIN: 'https://app.team.github.io',
      PINWALL_ISOLATION: 'content-domain',
      PINWALL_CONTENT_ORIGIN: 'https://files.team.github.io',
    });
    expect(c.warnings.join()).toMatch(/registrable domain team\.github\.io/);
  });
});

describe('durations and limits', () => {
  test('recheck interval is between 5m and 24h', () => {
    const interval = (value: string) =>
      loadConfig({ PINWALL_ACCESS_RECHECK_INTERVAL: value }).access.recheckIntervalMs;
    expect(loadConfig({}).access.recheckIntervalMs).toBe(12 * 3_600_000);
    expect(interval('24h')).toBe(86_400_000);
    expect(interval('5m')).toBe(300_000);
    expect(issuesOf({ PINWALL_ACCESS_RECHECK_INTERVAL: '25h' })).toEqual([
      expect.stringMatching(/^PINWALL_ACCESS_RECHECK_INTERVAL: .*24h/),
    ]);
    for (const tooShort of ['299999ms', '1m', '1ms']) {
      expect(issuesOf({ PINWALL_ACCESS_RECHECK_INTERVAL: tooShort }), tooShort).toEqual([
        expect.stringMatching(/^PINWALL_ACCESS_RECHECK_INTERVAL: .*5m/),
      ]);
    }
    expect(() => loadConfig({ PINWALL_ACCESS_RECHECK_INTERVAL: '0' })).toThrow(
      /PINWALL_ACCESS_RECHECK_INTERVAL/,
    );
  });

  test('sizes, durations and counts are parsed from the environment', () => {
    const c = loadConfig({
      PINWALL_MAX_UPLOAD_BYTES: '10MB',
      PINWALL_MAX_FILES: '5',
      PINWALL_MAX_EXPANSION_RATIO: '20',
      PINWALL_SESSION_TTL: '1d',
      PINWALL_PREVIEW_TTL: '30m',
      PINWALL_UPLOAD_SESSION_TTL: '90s',
    });
    expect(c.limits).toMatchObject({
      maxUploadBytes: 10_000_000,
      maxFiles: 5,
      maxExpansionRatio: 20,
    });
    expect(c.ttl).toEqual({ sessionMs: 86_400_000, previewMs: 1_800_000, uploadSessionMs: 90_000 });
  });

  test('invalid sizes and counts are issues naming the variable', () => {
    const issues = issuesOf({
      PINWALL_MAX_FILE_BYTES: 'lots',
      PINWALL_MAX_FILES: '0',
      PINWALL_SESSION_TTL: 'soon',
    });
    expect(issues.map((i) => i.split(':')[0])).toEqual([
      'PINWALL_MAX_FILE_BYTES',
      'PINWALL_MAX_FILES',
      'PINWALL_SESSION_TTL',
    ]);
  });

  test('live streams per address: a whole number of at least 1', () => {
    expect(loadConfig({ PINWALL_LIVE_STREAMS_PER_ADDRESS: '200' }).liveStreamsPerAddress).toBe(200);
    for (const bad of ['0', '-5', 'many', '2.5']) {
      expect(issuesOf({ PINWALL_LIVE_STREAMS_PER_ADDRESS: bad }), bad).toEqual([
        expect.stringMatching(/^PINWALL_LIVE_STREAMS_PER_ADDRESS: /),
      ]);
    }
  });

  test('ports: the listener and metrics must differ, and metrics may be disabled', () => {
    expect(loadConfig({ PINWALL_METRICS_PORT: '0' }).metrics.port).toBe(0);
    expect(() => loadConfig({ PINWALL_PORT: '9000', PINWALL_METRICS_PORT: '9000' })).toThrow(
      /PINWALL_METRICS_PORT/,
    );
    expect(() => loadConfig({ PINWALL_PORT: '70000' })).toThrow(/PINWALL_PORT/);
  });

  test('log level and web dir', () => {
    const c = loadConfig({ PINWALL_LOG_LEVEL: 'debug', PINWALL_WEB_DIR: '/srv/web' });
    expect(c.logLevel).toBe('debug');
    expect(c.webDir).toBe('/srv/web');
  });
});

describe('database and storage', () => {
  const key = { PINWALL_SECRET_KEY: 'ab'.repeat(32) };

  test('postgres url and pool size', () => {
    expect(loadConfig({ ...key, PINWALL_DATABASE_URL: 'postgres://u:p@h/db' }).database).toEqual({
      kind: 'postgres',
      url: 'postgres://u:p@h/db',
      poolSize: 10,
    });
    expect(
      loadConfig({
        ...key,
        PINWALL_DATABASE_URL: 'postgresql://u:p@h/db',
        PINWALL_DATABASE_POOL_SIZE: '25',
      }).database,
    ).toMatchObject({ kind: 'postgres', poolSize: 25 });
  });

  test('postgres requires PINWALL_SECRET_KEY, since a generated key would not survive', () => {
    const issues = issuesOf({ PINWALL_DATABASE_URL: 'postgres://u:hunter2@h/db' });
    expect(issues).toEqual([expect.stringMatching(/^PINWALL_SECRET_KEY: required when /)]);
    expect(issues[0]).toContain('PINWALL_SECRET_KEY_FILE');
    expect(issues[0]).toMatch(/data dir/);
    expect(issues[0]).not.toContain('hunter2');

    const fromFile = loadConfig(
      { PINWALL_DATABASE_URL: 'postgres://u:p@h/db', PINWALL_SECRET_KEY_FILE: '/run/key' },
      { readFile: () => 'cd'.repeat(32) },
    );
    expect(fromFile.secretKey?.equals(Buffer.alloc(32, 0xcd))).toBe(true);
    // A key that is set but unusable is reported once, as itself.
    expect(
      issuesOf({ PINWALL_DATABASE_URL: 'postgres://u:p@h/db', PINWALL_SECRET_KEY: 'abcd' }),
    ).toEqual([expect.stringMatching(/^PINWALL_SECRET_KEY: must decode to at least 32 bytes/)]);
    // SQLite keeps generating the key next to the database.
    expect(loadConfig({ PINWALL_DATABASE_URL: 'sqlite:x.db' }).secretKey).toBeNull();
  });

  test('sqlite urls: absolute, relative to the data dir', () => {
    const env = { PINWALL_DATA_DIR: '/tmp/pw' };
    expect(loadConfig({ ...env, PINWALL_DATABASE_URL: 'sqlite:/var/lib/x.db' }).database).toEqual({
      kind: 'sqlite',
      path: '/var/lib/x.db',
    });
    expect(loadConfig({ ...env, PINWALL_DATABASE_URL: 'sqlite:other.db' }).database).toEqual({
      kind: 'sqlite',
      path: '/tmp/pw/other.db',
    });
  });

  test('unknown database schemes do not leak the url', () => {
    const issues = issuesOf({ PINWALL_DATABASE_URL: 'mysql://user:hunter2@h/db' });
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatch(/^PINWALL_DATABASE_URL: /);
    expect(issues[0]).not.toContain('hunter2');
  });

  test('s3 storage', () => {
    const c = loadConfig({
      PINWALL_STORAGE: 's3',
      PINWALL_S3_BUCKET: 'blobs',
      PINWALL_S3_ENDPOINT: 'http://minio:9000',
      PINWALL_S3_ACCESS_KEY_ID: 'k',
      PINWALL_S3_SECRET_ACCESS_KEY: 's',
      PINWALL_S3_FORCE_PATH_STYLE: 'true',
      PINWALL_S3_PREFIX: 'pw/',
    });
    expect(c.storage).toEqual({
      kind: 's3',
      bucket: 'blobs',
      region: 'us-east-1',
      endpoint: 'http://minio:9000',
      accessKeyId: 'k',
      secretAccessKey: 's',
      forcePathStyle: true,
      prefix: 'pw/',
    });
    expect(loadConfig({ PINWALL_STORAGE: 's3', PINWALL_S3_BUCKET: 'b' }).storage).toEqual({
      kind: 's3',
      bucket: 'b',
      region: 'us-east-1',
      forcePathStyle: false,
      prefix: '',
    });
  });

  test('s3 credentials come as a pair and the storage kind is checked', () => {
    expect(
      issuesOf({ PINWALL_STORAGE: 's3', PINWALL_S3_BUCKET: 'b', PINWALL_S3_ACCESS_KEY_ID: 'k' }),
    ).toEqual([expect.stringMatching(/^PINWALL_S3_SECRET_ACCESS_KEY: /)]);
    expect(() => loadConfig({ PINWALL_STORAGE: 'ftp' })).toThrow(/PINWALL_STORAGE/);
  });
});

describe('proxy, secret key and access', () => {
  test('trust proxy accepts true or CIDR list', () => {
    expect(loadConfig({ PINWALL_TRUST_PROXY: 'true' }).trustProxy).toBe(true);
    expect(loadConfig({ PINWALL_TRUST_PROXY: 'false' }).trustProxy).toBe(false);
    expect(loadConfig({ PINWALL_TRUST_PROXY: '10.0.0.0/8, 172.16.0.0/12' }).trustProxy).toEqual([
      '10.0.0.0/8',
      '172.16.0.0/12',
    ]);
    expect(loadConfig({ PINWALL_TRUST_PROXY: '::1 fd00::/8 192.168.1.5' }).trustProxy).toEqual([
      '::1',
      'fd00::/8',
      '192.168.1.5',
    ]);
  });

  test('trust proxy rejects entries that are not addresses', () => {
    for (const bad of ['yes', '10.0.0.0/33', 'proxy.local', '10.0.0.0/x']) {
      expect(issuesOf({ PINWALL_TRUST_PROXY: bad })).toEqual([
        expect.stringMatching(/^PINWALL_TRUST_PROXY: /),
      ]);
    }
  });

  test('secret key decodes from hex or base64 and must be at least 32 bytes', () => {
    const bytes = Buffer.alloc(32, 9);
    expect(loadConfig({ PINWALL_SECRET_KEY: bytes.toString('hex') }).secretKey?.equals(bytes)).toBe(
      true,
    );
    expect(
      loadConfig({ PINWALL_SECRET_KEY: bytes.toString('base64') }).secretKey?.equals(bytes),
    ).toBe(true);
    expect(
      loadConfig({ PINWALL_SECRET_KEY: bytes.toString('base64url') }).secretKey?.equals(bytes),
    ).toBe(true);
    expect(() => loadConfig({ PINWALL_SECRET_KEY: 'abcd' })).toThrow(
      /PINWALL_SECRET_KEY.*32 bytes/,
    );
    expect(() => loadConfig({ PINWALL_SECRET_KEY: '!!!not a key!!!'.repeat(5) })).toThrow(
      /PINWALL_SECRET_KEY/,
    );
  });

  test('oidc lists and emails are normalized', () => {
    const c = loadConfig({
      PINWALL_OIDC_ISSUER: 'https://idp',
      PINWALL_OIDC_CLIENT_ID: 'c',
      PINWALL_OIDC_ROLES_CLAIM: 'groups',
      PINWALL_OIDC_ADMIN_GROUPS: 'admins, ops',
      PINWALL_ADMIN_EMAILS: 'A@X.com',
      PINWALL_OIDC_EXTRA_AUTH_PARAMS: 'access_type=offline',
    });
    expect(c.oidc).toMatchObject({
      adminGroups: ['admins', 'ops'],
      extraAuthParams: { access_type: 'offline' },
      scopes: ['openid', 'email', 'profile', 'offline_access'],
    });
    expect(c.access.adminEmails).toEqual(['a@x.com']);
  });

  test('oidc defaults and optional fields', () => {
    const c = loadConfig({
      PINWALL_OIDC_ISSUER: 'https://idp.example/realm',
      PINWALL_OIDC_CLIENT_ID: 'c',
      PINWALL_OIDC_SCOPES: 'openid groups',
      PINWALL_OIDC_DISPLAY_NAME: 'Company SSO',
      PINWALL_OIDC_ROLES_CLAIM: 'groups',
      PINWALL_OIDC_MEMBER_GROUPS: 'staff',
      PINWALL_OIDC_EXTRA_AUTH_PARAMS: 'access_type=offline&prompt=consent',
    });
    expect(c.oidc).toEqual({
      issuer: 'https://idp.example/realm',
      clientId: 'c',
      tokenAuthMethod: 'client_secret_basic',
      scopes: ['openid', 'groups'],
      displayName: 'Company SSO',
      extraAuthParams: { access_type: 'offline', prompt: 'consent' },
      allowHttpIssuer: false,
      rolesClaim: 'groups',
      adminGroups: [],
      memberGroups: ['staff'],
    });
    expect(
      loadConfig({ PINWALL_OIDC_ISSUER: 'https://idp', PINWALL_OIDC_CLIENT_ID: 'c' }).oidc,
    ).toMatchObject({
      displayName: 'Single sign-on',
      extraAuthParams: {},
      tokenAuthMethod: 'client_secret_basic',
    });
  });

  test('oidc token auth method is client_secret_basic or client_secret_post', () => {
    const oidc = { PINWALL_OIDC_ISSUER: 'https://idp', PINWALL_OIDC_CLIENT_ID: 'c' };
    expect(
      loadConfig({
        ...oidc,
        PINWALL_OIDC_CLIENT_SECRET: 's',
        PINWALL_OIDC_TOKEN_AUTH_METHOD: 'client_secret_post',
      }).oidc?.tokenAuthMethod,
    ).toBe('client_secret_post');
    expect(issuesOf({ ...oidc, PINWALL_OIDC_TOKEN_AUTH_METHOD: 'private_key_jwt' })).toEqual([
      expect.stringMatching(/^PINWALL_OIDC_TOKEN_AUTH_METHOD: must be /),
    ]);
    // A public client sends no secret: the method would do nothing.
    expect(issuesOf({ ...oidc, PINWALL_OIDC_TOKEN_AUTH_METHOD: 'client_secret_post' })).toEqual([
      expect.stringMatching(/^PINWALL_OIDC_TOKEN_AUTH_METHOD: applies only with /),
    ]);
  });

  test('oidc needs issuer and client id together and the openid scope', () => {
    expect(issuesOf({ PINWALL_OIDC_ISSUER: 'https://idp' })).toEqual([
      expect.stringMatching(/^PINWALL_OIDC_CLIENT_ID: /),
    ]);
    expect(issuesOf({ PINWALL_OIDC_CLIENT_ID: 'c' })).toEqual([
      expect.stringMatching(/^PINWALL_OIDC_ISSUER: /),
    ]);
    expect(
      issuesOf({
        PINWALL_OIDC_ISSUER: 'https://idp',
        PINWALL_OIDC_CLIENT_ID: 'c',
        PINWALL_OIDC_SCOPES: 'email profile',
      }),
    ).toEqual([expect.stringMatching(/^PINWALL_OIDC_SCOPES: .*openid/)]);
    expect(issuesOf({ PINWALL_OIDC_ISSUER: 'not a url', PINWALL_OIDC_CLIENT_ID: 'c' })).toEqual([
      expect.stringMatching(/^PINWALL_OIDC_ISSUER: /),
    ]);
  });

  test('group rules need a roles claim to read groups from', () => {
    const oidc = { PINWALL_OIDC_ISSUER: 'https://idp', PINWALL_OIDC_CLIENT_ID: 'c' };
    for (const groups of [
      { PINWALL_OIDC_ADMIN_GROUPS: 'admins' },
      { PINWALL_OIDC_MEMBER_GROUPS: 'staff' },
      { PINWALL_OIDC_ADMIN_GROUPS: 'admins', PINWALL_OIDC_MEMBER_GROUPS: 'staff' },
    ]) {
      expect(issuesOf({ ...oidc, ...groups }), Object.keys(groups).join()).toEqual([
        expect.stringMatching(
          /^PINWALL_OIDC_ROLES_CLAIM: required when PINWALL_OIDC_ADMIN_GROUPS or PINWALL_OIDC_MEMBER_GROUPS is set/,
        ),
      ]);
      expect(
        loadConfig({ ...oidc, ...groups, PINWALL_OIDC_ROLES_CLAIM: 'groups' }).oidc?.rolesClaim,
      ).toBe('groups');
    }
    // Blank lists are no rules; a roles claim alone is fine too.
    expect(loadConfig({ ...oidc, PINWALL_OIDC_ADMIN_GROUPS: ' , ' }).oidc?.adminGroups).toEqual([]);
    expect(loadConfig({ ...oidc, PINWALL_OIDC_ROLES_CLAIM: 'groups' }).oidc?.rolesClaim).toBe(
      'groups',
    );
  });

  test('an http: issuer is refused unless PINWALL_OIDC_ALLOW_HTTP_ISSUER is true', () => {
    const plain = {
      PINWALL_OIDC_ISSUER: 'http://idp.internal:8081/realms/x',
      PINWALL_OIDC_CLIENT_ID: 'c',
    };
    for (const env of [plain, { ...plain, PINWALL_OIDC_ALLOW_HTTP_ISSUER: 'false' }]) {
      expect(issuesOf(env)).toEqual([
        expect.stringMatching(
          /^PINWALL_OIDC_ISSUER: must use https:.*PINWALL_OIDC_ALLOW_HTTP_ISSUER=true/,
        ),
      ]);
    }
    // Loopback is no exception: a plain http: IdP is opted into, wherever it runs.
    expect(
      issuesOf({ PINWALL_OIDC_ISSUER: 'http://127.0.0.1:9000', PINWALL_OIDC_CLIENT_ID: 'c' }),
    ).toEqual([expect.stringMatching(/^PINWALL_OIDC_ISSUER: /)]);
    expect(issuesOf({ ...plain, PINWALL_OIDC_ALLOW_HTTP_ISSUER: 'sure' })).toEqual([
      expect.stringMatching(/^PINWALL_OIDC_ALLOW_HTTP_ISSUER: must be true or false/),
      expect.stringMatching(/^PINWALL_OIDC_ISSUER: must use https:/),
    ]);

    const allowed = loadConfig({ ...plain, PINWALL_OIDC_ALLOW_HTTP_ISSUER: 'true' });
    expect(allowed.oidc).toMatchObject({
      issuer: 'http://idp.internal:8081/realms/x',
      allowHttpIssuer: true,
    });
    expect(allowed.warnings).toEqual([
      expect.stringMatching(/PINWALL_OIDC_ALLOW_HTTP_ISSUER.*forge/),
    ]);

    // With an https: issuer the flag changes nothing and warns about nothing.
    const secure = loadConfig({
      PINWALL_OIDC_ISSUER: 'https://idp.example',
      PINWALL_OIDC_CLIENT_ID: 'c',
      PINWALL_OIDC_ALLOW_HTTP_ISSUER: 'true',
    });
    expect(secure.oidc).toMatchObject({ issuer: 'https://idp.example', allowHttpIssuer: true });
    expect(secure.warnings).toEqual([]);
  });

  test('access lists are lowercased, deduplicated and validated', () => {
    const c = loadConfig({
      PINWALL_ADMIN_EMAILS: 'Boss@Corp.com, boss@corp.com',
      PINWALL_MEMBER_EMAILS: 'a@x.com b@y.org',
      PINWALL_MEMBER_DOMAINS: '@Corp.com, example.org',
    });
    expect(c.access).toMatchObject({
      adminEmails: ['boss@corp.com'],
      memberEmails: ['a@x.com', 'b@y.org'],
      memberDomains: ['corp.com', 'example.org'],
    });
    expect(issuesOf({ PINWALL_ADMIN_EMAILS: 'not-an-email' })).toEqual([
      expect.stringMatching(/^PINWALL_ADMIN_EMAILS: .*not-an-email/),
    ]);
  });
});

test('parse helpers', () => {
  expect(parseDuration('15m')).toBe(900_000);
  expect(parseDuration('7d')).toBe(604_800_000);
  expect(parseSize('95MB')).toBe(95_000_000);
  expect(parseSize('2MiB')).toBe(2_097_152);
  expect(() => parseSize('lots')).toThrow();
});

test('parseDuration and parseSize accept bare numbers, decimals, case and spaces', () => {
  expect(parseDuration('1500')).toBe(1500);
  expect(parseDuration('250ms')).toBe(250);
  expect(parseDuration('30s')).toBe(30_000);
  expect(parseDuration('1.5h')).toBe(5_400_000);
  expect(parseDuration(' 2 H ')).toBe(7_200_000);
  expect(parseSize('1024')).toBe(1024);
  expect(parseSize('1.5GB')).toBe(1_500_000_000);
  expect(parseSize('64kib')).toBe(65_536);
  expect(parseSize('3 gib')).toBe(3 * 1024 ** 3);
  for (const bad of ['', '-5m', '12x', 'h', '1e3', '5 minutes']) {
    expect(() => parseDuration(bad)).toThrow();
  }
  expect(() => parseSize('5 lots')).toThrow();
  expect(() => parseSize('-1MB')).toThrow();
});

test('parseList splits on commas and whitespace and drops empties', () => {
  expect(parseList(undefined)).toEqual([]);
  expect(parseList('')).toEqual([]);
  expect(parseList(' a, b ,,c  d\n')).toEqual(['a', 'b', 'c', 'd']);
});

describe('webhooks', () => {
  const spec = {
    webhooks: [
      {
        name: 'multica-autopilot',
        owners: ['Lead@Example.com'],
        method: 'POST',
        url: 'https://multica.example/api/autopilot/webhooks/7f3c?source=pinwall',
        headers: { Authorization: 'Bearer abc' },
        body: {
          artifact_id: '{{artifact.id}}',
          artifact_name: '{{artifact.name}}',
          review_url: '{{review_url}}',
          version: '{{version.number}}',
          requested_by: '{{user.email}}',
        },
      },
    ],
  };
  const personal = { PINWALL_VISIBILITY: 'personal' };
  const entry = (o: Record<string, unknown> = {}) => ({
    name: 'w',
    owners: ['a@x.test'],
    url: 'https://h.test/p',
    ...o,
  });
  const withHooks = (webhooks: unknown[], env: Record<string, string> = personal) => ({
    ...env,
    PINWALL_WEBHOOKS: JSON.stringify({ webhooks }),
  });
  const refusal = (field: string) => [
    expect.stringMatching(new RegExp(`^PINWALL_WEBHOOKS: webhook "w": ${field}`)),
  ];

  test('unset gives no webhooks and no warning', () => {
    const c = loadConfig({});
    expect(c.webhooks).toEqual([]);
    expect(c.webhooksAllowHttp).toBe(false);
    expect(c.warnings).toEqual([]);
  });

  test('loads the spec example from the variable and from a file', () => {
    const json = JSON.stringify(spec);
    const direct = loadConfig({ ...personal, PINWALL_WEBHOOKS: json });
    const viaFile = loadConfig(
      { ...personal, PINWALL_WEBHOOKS_FILE: '/run/webhooks' },
      { readFile: () => `${json}\n` },
    );
    for (const c of [direct, viaFile]) {
      expect(c.webhooks).toEqual([
        {
          name: 'multica-autopilot',
          title: 'multica-autopilot',
          method: 'POST',
          url: 'https://multica.example/api/autopilot/webhooks/7f3c?source=pinwall',
          headers: { Authorization: 'Bearer abc' },
          body: spec.webhooks[0]?.body,
          owners: ['lead@example.com'],
        },
      ]);
      expect(c.warnings).toEqual([]);
    }
  });

  test('keeps a given title and method, and a webhook without headers or body', () => {
    const c = loadConfig(
      withHooks([entry({ title: 'Ship it', method: 'GET' })], { PINWALL_VISIBILITY: 'personal' }),
    );
    expect(c.webhooks).toEqual([
      {
        name: 'w',
        title: 'Ship it',
        method: 'GET',
        url: 'https://h.test/p',
        headers: {},
        owners: ['a@x.test'],
      },
    ]);
  });

  test('in team mode owners are empty', () => {
    const c = loadConfig(withHooks([{ name: 'w', url: 'https://h.test/p' }], {}));
    expect(c.webhooks[0]?.owners).toEqual([]);
  });

  test('an empty list is fine', () => {
    expect(loadConfig(withHooks([], {})).webhooks).toEqual([]);
  });

  test('refuses what is not JSON, without quoting it', () => {
    const issues = issuesOf({ PINWALL_WEBHOOKS: '{"webhooks": [ SECRET-TOKEN' });
    expect(issues).toEqual([expect.stringMatching(/^PINWALL_WEBHOOKS: .*JSON/)]);
    expect(issues.join()).not.toContain('SECRET-TOKEN');
  });

  test('refuses JSON of the wrong shape', () => {
    for (const value of ['[]', '"x"', 'null', '{}', '{"webhooks": {}}', '{"hooks": []}']) {
      expect(issuesOf({ PINWALL_WEBHOOKS: value }), value).toEqual([
        expect.stringMatching(/^PINWALL_WEBHOOKS: /),
      ]);
    }
    expect(issuesOf({ PINWALL_WEBHOOKS: '{"webhooks": [3]}' })).toEqual([
      expect.stringMatching(/^PINWALL_WEBHOOKS: webhooks\[0\]: /),
    ]);
  });

  test('refuses a bad name', () => {
    for (const name of ['W', 'a b', '-a', 'a'.repeat(41), '']) {
      expect(issuesOf(withHooks([entry({ name })])), name).toEqual([
        expect.stringMatching(/^PINWALL_WEBHOOKS: (webhook ".*"|webhooks\[0\]): name /),
      ]);
    }
    expect(issuesOf(withHooks([entry({ name: undefined })]))).toEqual([
      expect.stringMatching(/^PINWALL_WEBHOOKS: webhooks\[0\]: name is required/),
    ]);
  });

  test('refuses a duplicate name', () => {
    expect(issuesOf(withHooks([entry(), entry()]))).toEqual(refusal('name '));
  });

  test('refuses more than 50 webhooks', () => {
    const many = Array.from({ length: 51 }, (_, i) => entry({ name: `w${i}` }));
    expect(issuesOf(withHooks(many))).toEqual([expect.stringMatching(/^PINWALL_WEBHOOKS: .*50/)]);
    expect(loadConfig(withHooks(many.slice(0, 50))).webhooks).toHaveLength(50);
  });

  test('refuses a value over 64 KiB', () => {
    const big = withHooks([entry({ body: { pad: 'x'.repeat(65_536) } })]);
    expect(issuesOf(big)).toEqual([expect.stringMatching(/^PINWALL_WEBHOOKS: .*64 KiB/)]);
  });

  test('refuses a bad method', () => {
    for (const method of ['DELETE', 'post', 3]) {
      expect(issuesOf(withHooks([entry({ method })])), String(method)).toEqual(refusal('method '));
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'GET']) {
      expect(loadConfig(withHooks([entry({ method })])).webhooks[0]?.method).toBe(method);
    }
  });

  test('refuses a field it does not know', () => {
    expect(issuesOf(withHooks([entry({ retries: 3 })]))).toEqual(refusal('retries '));
  });

  test('refuses a bad URL and one with a user name or password', () => {
    for (const url of ['nope', '/relative', 'ftp://h.test/', 'file:///etc/passwd', 5]) {
      expect(issuesOf(withHooks([entry({ url })])), String(url)).toEqual(refusal('url '));
    }
    for (const url of ['https://user@h.test/p', 'https://user:pw@h.test/p']) {
      const issues = issuesOf(withHooks([entry({ url })]));
      expect(issues, url).toEqual(refusal('url '));
      expect(issues.join()).not.toContain('pw@');
    }
  });

  test('refuses an http: URL unless PINWALL_WEBHOOKS_ALLOW_HTTP is true', () => {
    const http = withHooks([entry({ url: 'http://h.internal/p' })]);
    expect(issuesOf(http)).toEqual([
      expect.stringMatching(
        /^PINWALL_WEBHOOKS: webhook "w": url .*https.*PINWALL_WEBHOOKS_ALLOW_HTTP=true/,
      ),
    ]);
    expect(issuesOf({ ...http, PINWALL_WEBHOOKS_ALLOW_HTTP: 'false' })).toHaveLength(1);

    const allowed = loadConfig({ ...http, PINWALL_WEBHOOKS_ALLOW_HTTP: 'true' });
    expect(allowed.webhooks[0]?.url).toBe('http://h.internal/p');
    expect(allowed.webhooksAllowHttp).toBe(true);
    expect(allowed.warnings).toEqual([
      expect.stringMatching(/PINWALL_WEBHOOKS_ALLOW_HTTP.*"w".*unencrypted/),
    ]);
    expect(allowed.warnings[0]).not.toContain('h.internal');
  });

  test('allowing http: warns about nothing when every URL is https:', () => {
    const c = loadConfig({ ...withHooks([entry()]), PINWALL_WEBHOOKS_ALLOW_HTTP: 'true' });
    expect(c.warnings).toEqual([]);
  });

  test('refuses a body with GET', () => {
    expect(issuesOf(withHooks([entry({ method: 'GET', body: { a: 1 } })]))).toEqual(
      refusal('body '),
    );
  });

  test('refuses each header Pinwall sets itself', () => {
    for (const name of [
      'Host',
      'content-length',
      'Connection',
      'TRANSFER-ENCODING',
      'Idempotency-Key',
    ]) {
      expect(issuesOf(withHooks([entry({ headers: { [name]: 'x' } })])), name).toEqual(
        refusal(`headers.${name} `),
      );
    }
  });

  test('refuses a header that is not a string, or has a bad name or a line break', () => {
    for (const headers of [{ A: 1 }, { 'A B': 'x' }, { A: 'x\r\nB: y' }, 'x']) {
      expect(issuesOf(withHooks([entry({ headers })])), JSON.stringify(headers)).toEqual(
        refusal('headers'),
      );
    }
  });

  test('refuses a header value fetch cannot send, naming the header and never the value', () => {
    const secret = 'Bearer s3cr3t\u2026';
    for (const value of [secret, 'caf\u00e9', 'a\u0001b', 'a\u007fb', '\u{1F600}']) {
      const issues = issuesOf(withHooks([entry({ headers: { Authorization: value } })]));
      expect(issues, JSON.stringify(value)).toEqual(refusal('headers.Authorization '));
      expect(JSON.stringify(issues)).not.toContain('s3cr3t');
    }
  });

  test('accepts a header value of printable ASCII, spaces and tabs', () => {
    const value = 'Bearer abc.DEF-123_~+/= "q"; a\tb';
    const c = loadConfig(withHooks([entry({ headers: { Authorization: value } })]));
    expect(c.webhooks[0]?.headers).toEqual({ Authorization: value });
  });

  test('refuses an unknown placeholder, and one in the host, path or a header', () => {
    expect(issuesOf(withHooks([entry({ body: { a: '{{nope}}' } })]))).toEqual(refusal('body '));
    expect(issuesOf(withHooks([entry({ url: 'https://h.test/p?a={{nope}}' })]))).toEqual(
      refusal('url '),
    );
    expect(issuesOf(withHooks([entry({ url: 'https://h.test/{{artifact.id}}' })]))).toEqual(
      refusal('url '),
    );
    expect(issuesOf(withHooks([entry({ url: 'https://{{user.id}}.h.test/' })]))).toEqual(
      refusal('url '),
    );
    expect(issuesOf(withHooks([entry({ headers: { X: '{{user.id}}' } })]))).toEqual(
      refusal('headers.X '),
    );
  });

  test('personal mode needs non-empty owners that are emails', () => {
    expect(issuesOf(withHooks([entry({ owners: undefined })]))).toEqual(refusal('owners '));
    expect(issuesOf(withHooks([entry({ owners: [] })]))).toEqual(refusal('owners '));
    expect(issuesOf(withHooks([entry({ owners: ['nobody'] })]))).toEqual(refusal('owners '));
    expect(issuesOf(withHooks([entry({ owners: 'a@x.test' })]))).toEqual(refusal('owners '));
  });

  test('team mode refuses owners', () => {
    expect(issuesOf(withHooks([entry()], {}))).toEqual(refusal('owners '));
    expect(issuesOf(withHooks([entry({ owners: [] })], { PINWALL_VISIBILITY: 'team' }))).toEqual(
      refusal('owners '),
    );
  });

  test('owners are lowercased and deduplicated', () => {
    const c = loadConfig(withHooks([entry({ owners: ['A@x.test', 'a@X.test', 'b@x.test'] })]));
    expect(c.webhooks[0]?.owners).toEqual(['a@x.test', 'b@x.test']);
  });

  test('reports every webhook that is wrong, each by name', () => {
    expect(
      issuesOf(withHooks([entry({ name: 'one', method: 'X' }), entry({ name: 'two', url: 'x' })])),
    ).toEqual([
      expect.stringMatching(/^PINWALL_WEBHOOKS: webhook "one": method /),
      expect.stringMatching(/^PINWALL_WEBHOOKS: webhook "two": url /),
    ]);
  });
});

describe('PINWALL_MCP_SERVERS', () => {
  const server = (o: Record<string, unknown> = {}) => ({
    name: 'Linear',
    url: 'https://gateway.example/mcp?key=SECRET-TOKEN',
    tools: { list_issues: 'linear___list_issues' },
    ...o,
  });
  const withServers = (servers: unknown[], env: Record<string, string> = {}) => ({
    ...env,
    PINWALL_MCP_SERVERS: JSON.stringify({ servers }),
  });

  test('unset is off', () => {
    const c = loadConfig({});
    expect(c.mcpServers).toEqual([]);
    expect(c.mcpAllowHttp).toBe(false);
  });

  test('loads the design example from the variable and from a file, with defaults', () => {
    const json = JSON.stringify({
      servers: [
        server({
          title: 'Linear issues',
          audience: 'https://gateway.example',
          tools: { list_issues: 'linear___list_issues', get_issue: 'linear___get_issue' },
          connect_origins: ['https://bedrock-agentcore.eu-west-1.amazonaws.com'],
        }),
        server({ name: 'GitHub', url: 'https://gh.example/mcp', tools: { whoami: 'gh___whoami' } }),
      ],
    });
    const direct = loadConfig({ PINWALL_MCP_SERVERS: json });
    const viaFile = loadConfig(
      { PINWALL_MCP_SERVERS_FILE: '/run/mcp' },
      { readFile: () => `${json}\n` },
    );
    for (const c of [direct, viaFile]) {
      expect(c.mcpServers).toEqual([
        {
          name: 'Linear',
          title: 'Linear issues',
          url: 'https://gateway.example/mcp?key=SECRET-TOKEN',
          audience: 'https://gateway.example',
          tools: { list_issues: 'linear___list_issues', get_issue: 'linear___get_issue' },
          connectOrigins: ['https://bedrock-agentcore.eu-west-1.amazonaws.com'],
        },
        {
          name: 'GitHub',
          title: 'GitHub',
          url: 'https://gh.example/mcp',
          audience: 'https://gh.example/mcp',
          tools: { whoami: 'gh___whoami' },
          connectOrigins: [],
        },
      ]);
    }
  });

  test('servers of one runtime may share an audience', () => {
    const c = loadConfig(
      withServers([
        server({ audience: 'gw' }),
        server({ name: 'GitHub', url: 'https://gateway.example/other', audience: 'gw' }),
      ]),
    );
    expect(c.mcpServers.map((m) => m.audience)).toEqual(['gw', 'gw']);
  });

  test('refuses bad values, naming the server and field and never the URL', () => {
    const cases: [unknown[], RegExp][] = [
      [[server({ name: 'a__b' })], /server "a__b": name /],
      [[server({ url: 'ftp://x' })], /server "Linear": url must be an absolute https/],
      [[server({ url: 'https://u:p@x/mcp' })], /url must not contain a user name/],
      [[server({ tools: {} })], /tools must list at least one tool/],
      [[server({ tools: { 'a b': 'x' } })], /tools has a name/],
      [[server({ tools: { ok: 'bad name' } })], /tools\.ok must be/],
      [
        [server({ connect_origins: ['https://x.example/path'] })],
        /connect_origins must hold origins/,
      ],
      [
        [server({ connect_complete_url: 'https://x' })],
        /connect_complete_url is not a server field/,
      ],
      [[server(), server({ name: 'linear' })], /server "linear": name is used by another server/],
      [
        [
          server({ audience: 'shared' }),
          server({ name: 'GitHub', url: 'https://gh.example/mcp', audience: 'shared' }),
        ],
        /server "GitHub": audience is used by a server at another origin/,
      ],
      [[{ url: 'https://x', tools: { a: 'a' } }], /servers\[0\]: name is required/],
    ];
    for (const [servers, pattern] of cases) {
      const issues = issuesOf(withServers(servers));
      expect(issues, String(pattern)).toEqual([expect.stringMatching(pattern)]);
      expect(issues.join('\n')).not.toContain('SECRET-TOKEN');
    }
    expect(issuesOf({ PINWALL_MCP_SERVERS: '{"servers": [ SECRET-TOKEN' })).toEqual([
      expect.stringMatching(/^PINWALL_MCP_SERVERS: is not valid JSON/),
    ]);
    expect(issuesOf({ PINWALL_MCP_SERVERS: '[]' })).toEqual([
      expect.stringMatching(/^PINWALL_MCP_SERVERS: must be a JSON object with a servers list/),
    ]);
  });

  test('refuses an http: URL unless PINWALL_MCP_ALLOW_HTTP is true, and then warns', () => {
    const http = withServers([server({ url: 'http://127.0.0.1:9/mcp' })]);
    expect(issuesOf(http)).toEqual([
      expect.stringMatching(
        /^PINWALL_MCP_SERVERS: server "Linear": url must use https.*PINWALL_MCP_ALLOW_HTTP=true/,
      ),
    ]);
    const allowed = loadConfig({ ...http, PINWALL_MCP_ALLOW_HTTP: 'true' });
    expect(allowed.mcpServers).toHaveLength(1);
    expect(allowed.warnings).toEqual([
      expect.stringMatching(/PINWALL_MCP_ALLOW_HTTP.*"Linear".*unencrypted/),
    ]);
  });
});
