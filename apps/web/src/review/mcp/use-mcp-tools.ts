import { useEffect, useState, useSyncExternalStore } from 'react';
import { allowMcpTools, callMcpTool } from '../../api/mcp-tools.ts';
import { McpChannel, type McpView } from './mcp-channel.ts';

const NONE: McpView = { approval: null, dialogOpen: false, connect: null };
const noop = () => () => {};

/**
 * The MCP channels of the version the frame shows: one `McpChannel` per version that declares
 * tools, closed when the frame shows another version or the review closes. `onMcpPort` is
 * undefined for a version without tools, so the bridge closes its ports at once.
 */
export function useMcpTools(
  artifactId: string,
  version: { id: string; mcp_tools: string[] } | null,
): {
  channel: McpChannel | null;
  view: McpView;
  onMcpPort: ((port: MessagePort) => void) | undefined;
} {
  const versionId = version !== null && version.mcp_tools.length > 0 ? version.id : null;
  const [channel, setChannel] = useState<McpChannel | null>(null);
  useEffect(() => {
    if (versionId === null) {
      setChannel(null);
      return;
    }
    const next = new McpChannel(versionId, {
      call: (body, signal) => callMcpTool(artifactId, body, signal),
      allow: (body) => allowMcpTools(artifactId, body),
    });
    setChannel(next);
    return () => next.close();
  }, [artifactId, versionId]);
  const view = useSyncExternalStore(
    channel?.subscribe ?? noop,
    channel?.getSnapshot ?? (() => NONE),
  );
  return { channel, view, onMcpPort: channel?.addPort };
}
