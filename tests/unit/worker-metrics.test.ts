import { describe, it, expect } from 'vitest';
import type { WorkerMetricsSnapshot } from '../../src/shared/protocol';
import { processWorkerRequest } from '../../src/workers/pdf.worker';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';

/** Phase 1H / H0: dev/test worker counters (enabled in Vitest via __ALLPDF_METRICS__). */
async function call<T>(action: string, payload: unknown): Promise<T> {
  const { reply } = await processWorkerRequest({
    id: `t_${Math.random()}`,
    action: action as never,
    payload,
  });
  if (!reply.success) throw new Error(JSON.stringify(reply.error));
  return reply.result as T;
}

describe('H0: worker metrics', () => {
  it('counts renders per tile key, render time and open documents', async () => {
    await call('DEBUG_METRICS', { reset: true });
    const before = await call<WorkerMetricsSnapshot>('DEBUG_METRICS', {});
    expect(before.tileRenders).toBe(0);

    const docId = 'metrics_doc';
    await call('DOC_OPEN', { docId, buffer: createSyntheticPdf({ pageCount: 2, content: true }) });

    const tile = {
      docId,
      pageIndex: 0,
      tileX: 0,
      tileY: 0,
      tileW: 64,
      tileH: 64,
      scale: 1,
      generation: 1,
    };
    await call('PAGE_RENDER_TILE', tile);
    await call('PAGE_RENDER_TILE', tile);
    await call('PAGE_RENDER_TILE', { ...tile, pageIndex: 1 });
    await call('PAGE_RENDER_THUMBNAIL', { docId, pageIndex: 0 });

    const m = await call<WorkerMetricsSnapshot>('DEBUG_METRICS', { reset: true });
    expect(m.activeDocCount).toBeGreaterThanOrEqual(1);
    expect(m.tileRenders).toBe(3);
    const counts = Object.values(m.tileRenderCounts).sort();
    expect(counts).toEqual([1, 2]);
    expect(m.tileRenderMsTotal).toBeGreaterThan(0);
    expect(m.tileRenderMsMax).toBeGreaterThan(0);
    expect(m.thumbnailRenders).toBe(1);

    const after = await call<WorkerMetricsSnapshot>('DEBUG_METRICS', {});
    expect(after.tileRenders).toBe(0);

    // H0.1: a render that throws after its timing mark must not leave the mark behind
    await expect(call('PAGE_RENDER_TILE', { ...tile, pageIndex: 999 })).rejects.toThrow();
    expect((await call<WorkerMetricsSnapshot>('DEBUG_METRICS', {})).openTimingMarks).toBe(0);

    const docsBefore = after.activeDocCount;
    await call('DOC_CLOSE', { docId });
    const closed = await call<WorkerMetricsSnapshot>('DEBUG_METRICS', {});
    expect(closed.activeDocCount).toBe(docsBefore - 1);
  });
});
