import { PdfDocument } from '../../engine';
import type { SessionStore } from './session-store';

/**
 * Phase 1H / H1a.1: opens files as new sessions (Open button, demo PDF). Moved out
 * of App.tsx so the order of concurrent opens can be unit-tested.
 */

/** A file to open. `read` returns fresh bytes on every call (the worker takes them). */
export interface OpenSource {
  name: string | null;
  read: () => Promise<ArrayBuffer>;
}

export type OpenPdf = (bytes: ArrayBuffer) => Promise<PdfDocument>;

export type OpenerState =
  | { status: 'idle' }
  | { status: 'loading'; fileName: string | null }
  | { status: 'error'; error: unknown };

const IDLE: OpenerState = { status: 'idle' };

export class DocumentOpener {
  private state: OpenerState = IDLE;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly store: SessionStore,
    private readonly openPdf: OpenPdf = (bytes) => PdfDocument.open(bytes)
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getState = (): OpenerState => this.state;

  private setState(next: OpenerState): void {
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  async open(source: OpenSource): Promise<void> {
    this.setState({ status: 'loading', fileName: source.name });
    try {
      const bytes = await source.read();
      const doc = await this.openPdf(bytes);
      void this.store.openSession(doc, source.name);
      this.setState(IDLE);
    } catch (err) {
      this.setState({ status: 'error', error: err });
    }
  }
}
