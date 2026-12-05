/**
 * Phase 1H / H1a: component render counters, dev/test only.
 *
 * Call sites must be written as `if (__ALLPDF_METRICS__) countRender('name')`, so the
 * call and this module are removed from production builds. Read the counts in the
 * metrics build with `window.__ALLPDF_DEBUG__.renders(reset?)`.
 */

const counts: Map<string, number> | null = __ALLPDF_METRICS__ ? new Map() : null;

export function countRender(name: string): void {
  counts?.set(name, (counts.get(name) ?? 0) + 1);
}

export function renderCounts(reset = false): Record<string, number> {
  const snapshot = Object.fromEntries(counts ?? []);
  if (reset) counts?.clear();
  return snapshot;
}

if (__ALLPDF_METRICS__ && typeof window !== 'undefined') {
  const w = window as unknown as { __ALLPDF_DEBUG__?: Record<string, unknown> };
  w.__ALLPDF_DEBUG__ = Object.assign(w.__ALLPDF_DEBUG__ ?? {}, {
    renders: (reset?: boolean) => renderCounts(reset === true),
  });
}
