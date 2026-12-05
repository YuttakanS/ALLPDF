import { describe, expect, it } from 'vitest';
import { createWorkerDispatcher } from '../../src/workers/pdf.worker';
import type {
  PageRenderTilePayload,
  TilePriority,
  WorkerAction,
  WorkerMetricsSnapshot,
  WorkerRequestEnvelope,
  WorkerResponseEnvelope,
} from '../../src/shared/protocol';
import { createSyntheticPdf } from '../helpers/synthetic-pdf';

/**
 * Phase 1H / H2b: the worker's queued request handling with the real MuPDF engine.
 * Requests that arrive while the worker is busy are taken by priority; a newer
 * generation drops older queued tiles; every request is answered exactly once.
 */

function harness() {
  const replies: WorkerResponseEnvelope[] = [];
  const waiters = new Map<string, (r: WorkerResponseEnvelope) => void>();
  const dispatcher = createWorkerDispatcher((reply) => {
    replies.push(reply);
    waiters.get(reply.id)?.(reply);
  });
  let n = 0;
  const send = (action: WorkerAction, payload: unknown, id = `r${++n}`) => {
    const done = new Promise<WorkerResponseEnvelope>((resolve) => waiters.set(id, resolve));
    dispatcher.receive({ id, action, payload } as WorkerRequestEnvelope);
    return { id, done };
  };
  return { replies, send, dispatcher };
}

function tile(
  docId: string,
  generation: number,
  priority: TilePriority,
  row = 0
): PageRenderTilePayload {
  return {
    docId,
    pageIndex: 0,
    rotation: 0,
    tileX: 0,
    tileY: row * 64,
    tileW: 64,
    tileH: 64,
    scale: 1,
    generation,
    priority,
  };
}

async function openDoc(h: ReturnType<typeof harness>, docId: string) {
  const buffer = createSyntheticPdf({ pageCount: 3, content: true });
  const r = await h.send('DOC_OPEN', { docId, buffer }).done;
  expect(r.success).toBe(true);
  // Let the worker finish its turn, so the next request starts at once
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(h.dispatcher.pending).toBe(0);
}

describe('H2b: worker request queue', () => {
  it('requests that wait are taken by priority: on-screen tile, edge tile, thumbnail', async () => {
    const h = harness();
    await openDoc(h, 'd1');
    // The first request starts at once; the other three wait for it
    const busy = h.send('PAGE_RENDER_TILE', tile('d1', 1, 'edge', 0));
    const thumb = h.send('PAGE_RENDER_THUMBNAIL', { docId: 'd1', pageIndex: 1, maxDim: 40 });
    const edge = h.send('PAGE_RENDER_TILE', tile('d1', 1, 'edge', 1));
    const visible = h.send('PAGE_RENDER_TILE', tile('d1', 1, 'visible', 2));
    await Promise.all([busy.done, thumb.done, edge.done, visible.done]);
    const order = h.replies
      .map((r) => r.id)
      .filter((id) => [busy.id, thumb.id, edge.id, visible.id].includes(id));
    expect(order).toEqual([busy.id, visible.id, edge.id, thumb.id]);
    expect(h.replies.every((r) => r.success)).toBe(true);
    await h.send('DOC_CLOSE', { docId: 'd1' }).done;
  });

  it('a newer generation drops older queued tiles before they are rendered; each gets one answer', async () => {
    const h = harness();
    await openDoc(h, 'd2');
    const before = (await h.send('DEBUG_METRICS', { reset: true }).done)
      .result as WorkerMetricsSnapshot;
    expect(before.workerInFlight).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const running = h.send('PAGE_RENDER_TILE', tile('d2', 1, 'visible', 0));
    const queuedOld = h.send('PAGE_RENDER_TILE', tile('d2', 1, 'visible', 1));
    const queuedOld2 = h.send('PAGE_RENDER_TILE', tile('d2', 1, 'edge', 2));
    const otherDoc = h.send('PAGE_RENDER_THUMBNAIL', { docId: 'd2', pageIndex: 0, maxDim: 40 });
    const newer = h.send('PAGE_RENDER_TILE', tile('d2', 2, 'visible', 1));
    const late = h.send('PAGE_RENDER_TILE', tile('d2', 1, 'visible', 3));
    const all = await Promise.all(
      [running, queuedOld, queuedOld2, otherDoc, newer, late].map((r) => r.done)
    );

    const byId = new Map(all.map((r) => [r.id, r]));
    expect(byId.get(running.id)?.success).toBe(true); // already being rendered
    for (const stale of [queuedOld, queuedOld2, late]) {
      expect(byId.get(stale.id)?.success).toBe(false);
      expect(byId.get(stale.id)?.error?.stale).toBe(true);
    }
    expect(byId.get(newer.id)?.success).toBe(true);
    expect(byId.get(otherDoc.id)?.success).toBe(true); // thumbnails have no generation

    // Exactly one answer per request, nothing left in the queue
    const ids = h.replies.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    const m = (await h.send('DEBUG_METRICS', {}).done).result as WorkerMetricsSnapshot;
    expect(m.tileRenders).toBe(2);
    expect(m.staleDropped).toBe(3);
    expect(m.workerInFlight).toBe(0);
    expect(h.dispatcher.pending).toBe(0);
    await h.send('DOC_CLOSE', { docId: 'd2' }).done;
  });

  it('closing a document answers its queued requests as stale instead of rendering them', async () => {
    const h = harness();
    await openDoc(h, 'd3');
    const running = h.send('PAGE_RENDER_TILE', tile('d3', 1, 'visible', 0));
    const queued = h.send('PAGE_RENDER_TILE', tile('d3', 1, 'visible', 1));
    const thumb = h.send('PAGE_RENDER_THUMBNAIL', { docId: 'd3', pageIndex: 0, maxDim: 40 });
    const close = h.send('DOC_CLOSE', { docId: 'd3' });
    const [r1, r2, r3, r4] = await Promise.all([running.done, queued.done, thumb.done, close.done]);
    expect(r1.success).toBe(true);
    expect(r2.error?.stale).toBe(true);
    expect(r3.error?.stale).toBe(true);
    expect(r4.success).toBe(true);
    expect(h.dispatcher.pending).toBe(0);
  });
});
