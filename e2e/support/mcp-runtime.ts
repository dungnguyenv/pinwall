import { createServer, type IncomingMessage, type Server } from 'node:http';

/*
 * A stand-in MCP runtime for the review suite: just enough JSON-RPC over HTTP (initialize, the
 * initialized notification, tools/call with JSON answers) for Pinwall's MCP client. It does not
 * verify the viewer token; the server tests do that against a real SDK server. It records each
 * call's tool and token subject, which `GET /calls` answers, so a spec can tell that a call never
 * reached the runtime.
 */

export interface RecordedCall {
  tool: string;
  sub: string | null;
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>);
      } catch {
        resolve(null);
      }
    });
  });
}

/** The `sub` claim of a bearer JWT, read without checking it. */
function subjectOf(authorization: string | undefined): string | null {
  const payload = authorization?.replace(/^Bearer /, '').split('.')[1];
  if (payload === undefined) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as {
      sub?: unknown;
    };
    return typeof claims.sub === 'string' ? claims.sub : null;
  } catch {
    return null;
  }
}

/** Starts the runtime on 127.0.0.1:`port`; its endpoint is `/mcp`. */
export async function startMcpRuntime(port: number): Promise<{ close(): Promise<void> }> {
  const calls: RecordedCall[] = [];
  const server: Server = createServer((req, res) => {
    void (async () => {
      if (req.method === 'GET' && req.url === '/calls') {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(calls));
        return;
      }
      if (req.url !== '/mcp') {
        res.writeHead(404).end();
        return;
      }
      if (!req.headers.authorization?.startsWith('Bearer ')) {
        res.writeHead(401).end();
        return;
      }
      if (req.method === 'DELETE') {
        res.writeHead(200).end();
        return;
      }
      if (req.method !== 'POST') {
        // No server-to-client stream.
        res.writeHead(405).end();
        return;
      }
      const message = await readJson(req);
      if (message === null || message.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const params = (message.params ?? {}) as Record<string, unknown>;
      let result: unknown;
      if (message.method === 'initialize') {
        result = {
          protocolVersion: params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'e2e-runtime', version: '0.0.0' },
        };
      } else if (message.method === 'tools/call') {
        const tool = String(params.name);
        calls.push({ tool, sub: subjectOf(req.headers.authorization) });
        const args = params.arguments ?? {};
        result = {
          content: [{ type: 'text', text: JSON.stringify(args) }],
          structuredContent: { echo: args },
        };
      } else {
        res.writeHead(200, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: message.id,
            error: { code: -32601, message: 'Method not found' },
          }),
        );
        return;
      }
      res
        .writeHead(200, { 'content-type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    })();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The calls the runtime on `port` received so far. */
export async function runtimeCalls(port: number): Promise<RecordedCall[]> {
  const res = await fetch(`http://127.0.0.1:${port}/calls`);
  return (await res.json()) as RecordedCall[];
}
