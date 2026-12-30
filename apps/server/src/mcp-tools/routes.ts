import type { Hono } from 'hono';
import type { AppEnv } from '../app.ts';
import { viewerTokenDiscovery, viewerTokenJwks } from './viewer-token.ts';

/** Runtimes refetch the keys now and then; an hour keeps a rotation short. */
const PUBLIC_CACHE = 'public, max-age=3600';

/**
 * The viewer tokens' issuer: its discovery document and keys, public and cached for an hour.
 * Both answer 404 while `PINWALL_MCP_SERVERS` is unset, so an instance without the feature
 * advertises no issuer.
 */
export function mountViewerTokens(app: Hono<AppEnv>): void {
  app.get('/viewer-tokens/.well-known/openid-configuration', (c) => {
    const { config } = c.var.deps;
    if (config.mcpServers.length === 0) return c.notFound();
    return c.json(viewerTokenDiscovery(config), 200, { 'Cache-Control': PUBLIC_CACHE });
  });
  app.get('/viewer-tokens/jwks.json', (c) => {
    const { config } = c.var.deps;
    if (config.mcpServers.length === 0 || config.secretKey === null) return c.notFound();
    return c.json(viewerTokenJwks(config.secretKey), 200, { 'Cache-Control': PUBLIC_CACHE });
  });
}
