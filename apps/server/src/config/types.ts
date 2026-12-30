/** Whether every member sees every project (`team`), or each person has a space of their own. */
export type Visibility = 'team' | 'personal';

/** One admin-defined webhook, as `PINWALL_WEBHOOKS` gives it after validation. */
export interface WebhookConfig {
  /** What artifacts store. Unique. */
  name: string;
  /** Shown to editors; `name` when none was given. */
  title: string;
  method: 'POST' | 'PUT' | 'PATCH' | 'GET';
  /** Secret: may carry a token in its path or query. Never shown or logged. */
  url: string;
  /** Secret: static headers, no placeholders. Never shown or logged. */
  headers: Record<string, string>;
  /** Any JSON value; `{{placeholders}}` only inside its string values. */
  body?: unknown;
  /** Lowercased; empty in team mode. */
  owners: string[];
}

/** One MCP server pages may call tools of, as `PINWALL_MCP_SERVERS` gives it after validation. */
export interface McpServerConfig {
  /** What pages write in `mcp__<name>__<tool>`. Unique, case ignored. */
  name: string;
  /** Shown to viewers; `name` when none was given. */
  title: string;
  /** The runtime's MCP endpoint. May carry a token in its query: never shown or logged. */
  url: string;
  /** The viewer token's `aud`; `url` when none was given. */
  audience: string;
  /** The allowlist: the page's tool name → the runtime's name for it. */
  tools: Record<string, string>;
  /** Origins a connect URL may have; empty means no Connect button. */
  connectOrigins: string[];
}

export interface Config {
  /** Origin only, no trailing slash, e.g. "https://pinwall.example". */
  publicOrigin: string;
  publicHttps: boolean;
  listen: { host: string; port: number };
  dataDir: string;
  database: { kind: 'sqlite'; path: string } | { kind: 'postgres'; url: string; poolSize: number };
  storage:
    | { kind: 'local'; dir: string }
    | {
        kind: 's3';
        bucket: string;
        region: string;
        endpoint?: string;
        accessKeyId?: string;
        secretAccessKey?: string;
        forcePathStyle: boolean;
        prefix: string;
      };
  isolation:
    | { mode: 'single-domain' }
    | {
        mode: 'content-domain';
        contentOrigin: { scheme: 'http' | 'https'; host: string; port?: number };
      };
  /**
   * `null` means `ensureSecretKey` generates and persists one. Only with SQLite: `loadConfig`
   * requires a key when the database is Postgres.
   */
  secretKey: Buffer | null;
  trustProxy: false | true | string[];
  /** `PINWALL_LIVE_STREAMS_PER_ADDRESS`: how many live streams one client address may hold open. */
  liveStreamsPerAddress: number;
  oidc: null | {
    issuer: string;
    clientId: string;
    clientSecret?: string;
    /** `PINWALL_OIDC_TOKEN_AUTH_METHOD`: how the client secret goes to the token endpoint. */
    tokenAuthMethod: 'client_secret_basic' | 'client_secret_post';
    scopes: string[];
    displayName: string;
    extraAuthParams: Record<string, string>;
    /** `PINWALL_OIDC_ALLOW_HTTP_ISSUER`: an `http:` issuer was explicitly allowed. */
    allowHttpIssuer: boolean;
    rolesClaim?: string;
    adminGroups: string[];
    memberGroups: string[];
  };
  access: {
    adminEmails: string[];
    memberEmails: string[];
    memberDomains: string[];
    recheckIntervalMs: number;
  };
  /** `PINWALL_VISIBILITY`. Changing it takes a restart. */
  visibility: Visibility;
  /**
   * `PINWALL_SHARE_LINKS`: who may expose content outside Pinwall (share links, raw links, pages
   * opened top-level). `members`: everyone, as in 1.0; `approved`: admins and approved members.
   */
  shareLinks: 'members' | 'approved';
  /**
   * `PINWALL_EVERYONE_PROJECTS`, `personal` mode only: an owner may make a project visible to
   * everyone who signs in, as a viewer. With `shareLinks` `approved`, only the projects of owners
   * who may expose content are.
   */
  everyoneProjects: boolean;
  /**
   * `PINWALL_ABUSE_CONTACT`: where people report abuse, an email address or an http(s) URL. Shown
   * on the pages for links that are gone or not found. `null`: no abuse line anywhere.
   */
  abuseContact: string | null;
  /** `PINWALL_TERMS_URL`: an http(s) URL of the terms of use, linked from the sign-in page. */
  termsUrl: string | null;
  /** `PINWALL_PRIVACY_URL`: an http(s) URL of the privacy notice, linked from the sign-in page. */
  privacyUrl: string | null;
  /** `PINWALL_WEBHOOKS`: the webhooks an artifact's action may run; `[]` when unset. */
  webhooks: WebhookConfig[];
  /** `PINWALL_WEBHOOKS_ALLOW_HTTP`: an `http:` webhook URL was explicitly allowed. */
  webhooksAllowHttp: boolean;
  /** `PINWALL_MCP_SERVERS`: the runtimes pages may call tools through; `[]` (off) when unset. */
  mcpServers: McpServerConfig[];
  /** `PINWALL_MCP_ALLOW_HTTP`: an `http:` runtime URL was explicitly allowed. */
  mcpAllowHttp: boolean;
  limits: {
    maxUploadBytes: number;
    maxInlineBytes: number;
    maxFileBytes: number;
    maxVersionBytes: number;
    maxFiles: number;
    maxExpansionRatio: number;
  };
  /**
   * `PINWALL_QUOTA_BYTES`, `PINWALL_QUOTA_ARTIFACTS` and `PINWALL_QUOTA_FILES`: what one person
   * may store, as the total size of their versions, their number of artifacts and the files of
   * all their versions. 0 means no limit.
   */
  quota: { bytes: number; artifacts: number; files: number };
  ttl: { sessionMs: number; previewMs: number; uploadSessionMs: number };
  metrics: { port: number };
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace';
  webDir: string | null;
  /** Non-fatal notes the server logs at start. */
  warnings: string[];
}

/** Thrown once by `loadConfig` with every problem found, so an operator fixes them in one pass. */
export class ConfigError extends Error {
  override readonly name = 'ConfigError';

  constructor(readonly issues: string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `- ${issue}`).join('\n')}`);
  }
}
