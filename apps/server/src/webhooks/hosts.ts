/** One DNS label: letters, digits and dashes, no dash at either end. */
const LABEL = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A lowercase DNS name of at least two labels. An IPv4 address is none: its last label is a number. */
export function isHostName(value: string): boolean {
  const labels = value.split('.');
  return (
    value.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => LABEL.test(label)) &&
    !/^\d+$/.test(labels.at(-1) ?? '')
  );
}

/**
 * Whether `entry` (lowercase) may stand in `PINWALL_PROJECT_WEBHOOK_HOSTS`: a host name,
 * `*.` and a host name or a single label, or `*`.
 */
export function isHostPattern(entry: string): boolean {
  if (entry === '*') return true;
  if (!entry.startsWith('*.')) return isHostName(entry);
  const rest = entry.slice(2);
  return isHostName(rest) || (LABEL.test(rest) && !/^\d+$/.test(rest));
}

/**
 * Whether one of `patterns` covers `hostname`, as `URL.hostname` gives it. `*.example.com` covers
 * every name below `example.com`, not `example.com` itself. What is not a host name, such as an
 * address, is covered by none, `*` included.
 */
export function hostAllowed(patterns: readonly string[], hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!isHostName(host)) return false;
  return patterns.some((pattern) => {
    if (pattern === '*') return true;
    // The dot stays in the suffix, so `evil-example.com` is not below `example.com`.
    return pattern.startsWith('*.') ? host.endsWith(pattern.slice(1)) : host === pattern;
  });
}
