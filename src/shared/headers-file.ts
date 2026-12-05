/**
 * Phase 1H / H5: reads the `/*` block of a `_headers` file (the format of Cloudflare
 * Pages and Netlify): the response headers the host sends for every path.
 * `public/_headers` is the one place the headers are written; `vite preview` and the
 * test server read them from it, so tests run under the headers that are deployed.
 */
export function parseHeadersFile(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  let inAll = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      inAll = line.trim() === '/*';
      continue;
    }
    const at = line.indexOf(':');
    if (inAll && at > 0) headers[line.slice(0, at).trim()] = line.slice(at + 1).trim();
  }
  return headers;
}
