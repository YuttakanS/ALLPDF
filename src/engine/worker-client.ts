import { deserializeError } from '../shared/errors';
import type {
  ClientMetricsSnapshot,
  DebugMetricsPayload,
  WorkerMetricsSnapshot,
  DocCloseResult,
  DocOpenResult,
  DocPageSizeResult,
  PageSize,
  WorkerAction,
  WorkerRequestEnvelope,
  WorkerResponseEnvelope,
} from '../shared/protocol';

export interface IWorkerTransport {
  postMessage(message: WorkerRequestEnvelope, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<WorkerResponseEnvelope>) => void) | null;
  terminate?: () => void;
}

export class WorkerClient {
  private transport: IWorkerTransport;
  private pendingRequests = new Map<
    string,
    {
      resolve: (value: unknown) => void;
      reject: (reason: unknown) => void;
    }
  >();
  private messageCounter = 0;

  constructor(transport?: IWorkerTransport) {
    let workerInstance: Worker | null = null;
    if (transport) {
      this.transport = transport;
    } else {
      // Create standard Web Worker under Vite
      const worker = new Worker(new URL('../workers/pdf.worker.ts', import.meta.url), {
        type: 'module',
      });
      workerInstance = worker;
      this.transport = worker as unknown as IWorkerTransport;
    }

    this.transport.onmessage = (event: MessageEvent<WorkerResponseEnvelope>) => {
      this.handleMessage(event.data);
    };

    if (workerInstance) {
      workerInstance.onerror = (e) => {
        console.error('[WORKER ONERROR]:', e.message, e);
        for (const [id, req] of this.pendingRequests.entries()) {
          req.reject(new Error(`Worker execution failed: ${e.message}`));
          this.pendingRequests.delete(id);
        }
      };
    }
  }

  private handleMessage(response: WorkerResponseEnvelope): void {
    const pending = this.pendingRequests.get(response.id);
    if (!pending) return;

    this.pendingRequests.delete(response.id);

    if (response.success) {
      pending.resolve(response.result);
    } else if (response.error) {
      pending.reject(deserializeError(response.error));
    } else {
      pending.reject(new Error('Unknown worker error'));
    }
  }

  private nextId(): string {
    return `req_${++this.messageCounter}_${Date.now()}`;
  }

  send<TPayload, TResult>(
    action: WorkerAction,
    payload: TPayload,
    transferList: Transferable[] = []
  ): Promise<TResult> {
    const id = this.nextId();
    const envelope: WorkerRequestEnvelope<TPayload> = {
      id,
      action,
      payload,
    };

    return new Promise<TResult>((resolve, reject) => {
      this.pendingRequests.set(id, {
        resolve: resolve as (val: unknown) => void,
        reject,
      });
      if (__ALLPDF_METRICS__) {
        metricsNotePending(this, this.pendingRequests.size);
      }

      try {
        this.transport.postMessage(envelope as WorkerRequestEnvelope, transferList);
      } catch (err) {
        this.pendingRequests.delete(id);
        reject(err);
      }
    });
  }

  async openDoc(
    docId: string,
    buffer: ArrayBuffer,
    password?: string,
    maxBytes?: number
  ): Promise<DocOpenResult> {
    // Zero-copy transfer: buffer is transferred to the worker thread
    return this.send(
      'DOC_OPEN',
      { docId, buffer, password, maxBytes },
      [buffer]
    );
  }

  async pageSize(docId: string, pageIndex: number): Promise<PageSize> {
    const res = await this.send<
      { docId: string; pageIndex: number },
      DocPageSizeResult
    >('DOC_PAGE_SIZE', { docId, pageIndex });
    return res.size;
  }

  async renderTile(
    payload: import('../shared/protocol').PageRenderTilePayload
  ): Promise<import('../shared/protocol').PageRenderTileResult> {
    return this.send('PAGE_RENDER_TILE', payload);
  }

  async renderThumbnail(
    payload: import('../shared/protocol').PageRenderThumbnailPayload
  ): Promise<import('../shared/protocol').PageRenderThumbnailResult> {
    return this.send('PAGE_RENDER_THUMBNAIL', payload);
  }

  async closeDoc(docId: string): Promise<DocCloseResult> {
    return this.send('DOC_CLOSE', { docId });
  }

  async exportPages(
    pages: import('../shared/protocol').PageExportSpec[]
  ): Promise<import('../shared/protocol').DocExportPagesResult> {
    return this.send<
      import('../shared/protocol').DocExportPagesPayload,
      import('../shared/protocol').DocExportPagesResult
    >('DOC_EXPORT_PAGES', { pages });
  }

  terminate(): void {
    if (this.transport.terminate) {
      this.transport.terminate();
    }
    this.pendingRequests.clear();
  }
}

// ---------------------------------------------------------------------------
// Dev/test instrumentation (Phase 1H / H0). Every use is guarded by the
// compile-time constant `__ALLPDF_METRICS__` (false in production builds), so
// the bundler drops these module-level helpers as unused code.
// ---------------------------------------------------------------------------

/** Shape of `window.__ALLPDF_DEBUG__`, installed only when `__ALLPDF_METRICS__` is true. */
export interface AllpdfDebugHook {
  metrics: (reset?: boolean) => Promise<ClientMetricsSnapshot>;
}

const metricsPendingPeaks: WeakMap<WorkerClient, number> | null = __ALLPDF_METRICS__
  ? new WeakMap()
  : null;

function metricsNotePending(client: WorkerClient, pending: number): void {
  if (metricsPendingPeaks && pending > (metricsPendingPeaks.get(client) ?? 0)) {
    metricsPendingPeaks.set(client, pending);
  }
}

async function metricsSnapshotFor(
  client: WorkerClient,
  reset: boolean
): Promise<ClientMetricsSnapshot> {
  const pending = (client as unknown as { pendingRequests: Map<string, unknown> }).pendingRequests;
  const clientPending = pending.size;
  const clientPendingPeak = metricsPendingPeaks?.get(client) ?? 0;
  if (reset) metricsPendingPeaks?.set(client, 0);
  const worker = await client.send<DebugMetricsPayload, WorkerMetricsSnapshot>('DEBUG_METRICS', {
    reset,
  });
  return { ...worker, clientPending, clientPendingPeak };
}

let defaultClientInstance: WorkerClient | null = null;

export function getDefaultWorkerClient(): WorkerClient {
  if (!defaultClientInstance) {
    defaultClientInstance = new WorkerClient();
    if (__ALLPDF_METRICS__ && typeof window !== 'undefined') {
      const client = defaultClientInstance;
      // Merge: other dev/test hooks (render counters) live on the same object
      const w = window as unknown as { __ALLPDF_DEBUG__?: Partial<AllpdfDebugHook> };
      w.__ALLPDF_DEBUG__ = Object.assign(w.__ALLPDF_DEBUG__ ?? {}, {
        metrics: (reset?: boolean) => metricsSnapshotFor(client, reset === true),
      });
    }
  }
  return defaultClientInstance;
}

export function resetDefaultWorkerClient(): void {
  if (defaultClientInstance) {
    defaultClientInstance.terminate();
    defaultClientInstance = null;
  }
}
