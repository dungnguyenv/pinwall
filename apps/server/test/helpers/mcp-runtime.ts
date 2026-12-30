import { createPublicKey, verify } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Server as McpServer } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  type CallToolResult,
  McpError,
  UrlElicitationRequiredError,
} from '@modelcontextprotocol/sdk/types.js';

/** What a token carried, after the runtime verified it. */
export type Claims = Record<string, unknown> & { sub: string; pinwall_tool: string; jti: string };

/** How the fake runtime answers a call of one tool. */
export type ToolBehaviour =
  | { kind: 'echo' }
  | { kind: 'error' }
  | { kind: 'connect'; url: string }
  | { kind: 'policy' }
  | { kind: 'huge' }
  | { kind: 'slow'; ms: number };

export interface FakeRuntime {
  /** The MCP endpoint, `http://127.0.0.1:<port>/mcp`. */
  url: string;
  /** Every request's `Authorization` header, as received. */
  authorizations: string[];
  /** The claims of every token that verified, one per HTTP request. */
  claims: Claims[];
  /** Tools called, by the runtime's name. */
  calls: string[];
  /** How each runtime tool answers; `echo` when not listed. */
  tools: Record<string, ToolBehaviour>;
  /** Refuse every request with 403, as AgentCore answers any token problem. */
  refuseAll: boolean;
  /**
   * Answer with an `mcp-session-id` as a runtime that keeps sessions does, and take `DELETE`.
   * The sessions are pretend: every request is still answered on its own.
   */
  sessionful: boolean;
  /** The session ids Pinwall ended with `DELETE`. */
  ended: string[];
  close(): Promise<void>;
}

function decode(part: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as Record<string, unknown>;
}

/**
 * The claims of `token` when it is a valid ES256 JWT for `issuer` and `audience` under one of
 * `jwks`, else null: what a runtime such as AgentCore checks before it looks at the call.
 */
export function verifyToken(
  token: string,
  o: { jwks: { keys: Record<string, unknown>[] }; issuer: string; audience: string; now: number },
): Claims | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [head = '', body = '', signature = ''] = parts;
  const header = decode(head);
  if (header.alg !== 'ES256') return null;
  const jwk = o.jwks.keys.find((key) => key.kid === header.kid);
  if (jwk === undefined) return null;
  const ok = verify(
    'sha256',
    Buffer.from(`${head}.${body}`),
    { key: createPublicKey({ key: jwk as never, format: 'jwk' }), dsaEncoding: 'ieee-p1363' },
    Buffer.from(signature, 'base64url'),
  );
  if (!ok) return null;
  const claims = decode(body) as Claims;
  const nowSeconds = Math.floor(o.now / 1000);
  if (claims.iss !== o.issuer || claims.aud !== o.audience) return null;
  if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds) return null;
  return claims;
}

function readBody(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      resolve(text === '' ? undefined : JSON.parse(text));
    });
    req.on('error', reject);
  });
}

/**
 * A stateless MCP runtime on 127.0.0.1 that verifies viewer tokens against `jwks()` and enforces
 * `pinwall_tool`, as the design asks of a runtime (§4.3).
 */
export async function startFakeRuntime(o: {
  jwks: () => Promise<{ keys: Record<string, unknown>[] }>;
  issuer: string;
  audience?: string;
}): Promise<FakeRuntime> {
  const runtime: FakeRuntime = {
    url: '',
    authorizations: [],
    claims: [],
    calls: [],
    tools: {},
    refuseAll: false,
    sessionful: false,
    ended: [],
    close: async () => {},
  };

  const server: Server = createServer((req, res) => {
    void (async () => {
      const authorization = req.headers.authorization ?? '';
      runtime.authorizations.push(authorization);
      const token = authorization.replace(/^Bearer /, '');
      const claims = runtime.refuseAll
        ? null
        : verifyToken(token, {
            jwks: await o.jwks(),
            issuer: o.issuer,
            audience: o.audience ?? runtime.url,
            now: Date.now(),
          });
      if (claims === null) {
        res.writeHead(403, { 'content-type': 'application/json' }).end('{"error":"denied"}');
        return;
      }
      runtime.claims.push(claims);
      if (runtime.sessionful) {
        if (req.method === 'DELETE') {
          runtime.ended.push(String(req.headers['mcp-session-id']));
          res.writeHead(200).end();
          return;
        }
        res.setHeader('mcp-session-id', 'session-1');
      }

      const mcp = new McpServer(
        { name: 'fake-runtime', version: '0.0.0' },
        { capabilities: { tools: {} } },
      );
      mcp.setRequestHandler(CallToolRequestSchema, async (request): Promise<CallToolResult> => {
        const name = request.params.name;
        // The policy a runtime enforces: the token is good for its one tool only.
        if (claims.pinwall_tool !== name) throw new McpError(-32002, 'Not allowed by policy');
        runtime.calls.push(name);
        const behaviour = runtime.tools[name] ?? { kind: 'echo' };
        switch (behaviour.kind) {
          case 'echo':
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ sub: claims.sub, arguments: request.params.arguments }),
                },
              ],
            };
          case 'error':
            return { content: [{ type: 'text', text: 'No such issue' }], isError: true };
          case 'connect':
            throw new UrlElicitationRequiredError([
              {
                mode: 'url',
                url: behaviour.url,
                elicitationId: 'elicit-1',
                message: 'Connect your account',
              },
            ]);
          case 'policy':
            throw new McpError(-32002, 'Not allowed by policy');
          case 'huge':
            return { content: [{ type: 'text', text: 'x'.repeat(1_200_000) }] };
          case 'slow':
            await new Promise((resolve) => setTimeout(resolve, behaviour.ms));
            return { content: [{ type: 'text', text: 'late' }] };
        }
      });
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.on('close', () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(
        req,
        res,
        req.method === 'POST' ? await readBody(req) : undefined,
      );
    })().catch(() => {
      if (!res.headersSent) res.writeHead(500).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  runtime.url = `http://127.0.0.1:${port}/mcp`;
  runtime.close = async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  };
  return runtime;
}
