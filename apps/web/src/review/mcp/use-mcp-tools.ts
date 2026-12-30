import { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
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
  onMcpPort: ((port: MessagePort, key: string) => boolean) | undefined;
} {
  // Layout effects, run before the bridge's: the channel and its keys are in place before the
  // frame can load a document of the new grant and post its port.
  // The version whose page may call tools. A renewed grant for it keeps the channel and adds its
  // key (below), so the key is read through a ref rather than starting the channel over.
  const toolsVersion = version !== null && mcpKey !== undefined ? version.id : null;
  const [channel, setChannel] = useState<McpChannel | null>(null);
  const keyRef = useRef(mcpKey);
  keyRef.current = mcpKey;
  useLayoutEffect(() => {
    const key = keyRef.current;
    if (toolsVersion === null || key === undefined) {
      setChannel(null);
      return;
    }
    const next = new McpChannel(toolsVersion, key, {
      call: (body, signal) => callMcpTool(artifactId, body, signal),
      allow: (body) => allowMcpTools(artifactId, body),
    });
    setChannel(next);
    return () => next.close();
  }, [artifactId, toolsVersion]);
  useLayoutEffect(() => {
    if (channel !== null && mcpKey !== undefined) channel.allowKey(mcpKey);
  }, [channel, mcpKey]);
  const view = useSyncExternalStore(
    channel?.subscribe ?? noop,
    channel?.getSnapshot ?? (() => NONE),
  );
  return { channel, view, onMcpPort: channel?.addPort };
}
