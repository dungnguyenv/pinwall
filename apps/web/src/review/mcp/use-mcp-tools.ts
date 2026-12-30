import { useEffect, useState, useSyncExternalStore } from 'react';
import { allowMcpTools, callMcpTool } from '../../api/mcp-tools.ts';
import { McpChannel, type McpView } from './mcp-channel.ts';

const NONE: McpView = { approval: null, dialogOpen: false, connect: null };
const noop = () => () => {};

/**
 * The MCP channels of the version the frame shows: one `McpChannel` per version whose grant has
 * an MCP key, closed when the frame shows another version or the review closes. `onMcpPort` is
 * undefined without one, so the bridge closes the ports it gets at once.
 */
export function useMcpTools(
  artifactId: string,
  version: { id: string } | null,
  /** The key of the grant the frame shows; none when its page may not call tools. */
  mcpKey: string | undefined,
): {
  channel: McpChannel | null;
  view: McpView;
  onMcpPort: ((port: MessagePort, key: string) => void) | undefined;
} {
  const versionId = version?.id ?? null;
  const [channel, setChannel] = useState<McpChannel | null>(null);
  useEffect(() => {
    if (versionId === null || mcpKey === undefined) {
      setChannel(null);
      return;
    }
    const next = new McpChannel(versionId, mcpKey, {
      call: (body, signal) => callMcpTool(artifactId, body, signal),
      allow: (body) => allowMcpTools(artifactId, body),
    });
    setChannel(next);
    return () => next.close();
  }, [artifactId, versionId, mcpKey]);
  const view = useSyncExternalStore(
    channel?.subscribe ?? noop,
    channel?.getSnapshot ?? (() => NONE),
  );
  return { channel, view, onMcpPort: channel?.addPort };
}
