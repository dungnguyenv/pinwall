/**
 * The entry of the annotator bundle (`__pinwall/annotator.js`), which Pinwall adds to every HTML
 * page of a review grant. It boots at once, before the page's own scripts run.
 */
import { MCP_ATTRIBUTE } from '@pinwall/shared/protocol';
import { boot } from './boot.ts';
import { guard } from './guard.ts';
import { querySelector } from './pristine.ts';

/** This script's element. */
function scriptTag(): HTMLScriptElement | null {
  const current = document.currentScript as HTMLScriptElement | null;
  if (current?.src) return current;
  return querySelector(document, 'script[data-pinwall-annotator]') as HTMLScriptElement | null;
}

guard(() => {
  const tag = scriptTag();
  boot(window, { scriptSrc: tag?.src || null, mcpKey: tag?.getAttribute(MCP_ATTRIBUTE) || null });
})();
