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

/** True for files that look like PDFs by MIME type or extension. */
export function isPdfFile(file: Pick<File, 'name' | 'type'>): boolean {
  return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
}

/**
 * Phase 1H / H1b: which dropped file to open. One file opens at a time: the first
 * PDF in drop order; every other file (PDF or not) is reported back as ignored.
 */
export function choosePdfToOpen<F extends Pick<File, 'name' | 'type'>>(
  files: readonly F[]
): { pdf: F | null; ignored: F[] } {
  const pdf = files.find(isPdfFile) ?? null;
  return { pdf, ignored: files.filter((f) => f !== pdf) };
}

export class DocumentOpener {
  private state: OpenerState = IDLE;
  private ticket = 0;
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

  /**
   * Opens `source` as a new session. Every call takes a ticket; only the latest call
   * may change the session or the opener state, so the file the user chose last
   * always wins. An older open that finishes later is dropped and its document is
   * closed in the worker. A failed open leaves the current session as it was.
   */
  async open(source: OpenSource): Promise<void> {
    const ticket = ++this.ticket;
    this.setState({ status: 'loading', fileName: source.name });
    try {
      const bytes = await source.read();
      if (ticket !== this.ticket) return;
      const doc = await this.openPdf(bytes);
      if (ticket !== this.ticket) {
        await doc.close();
        return;
      }
      void this.store.openSession(doc, source.name);
      this.setState(IDLE);
    } catch (err) {
      if (ticket !== this.ticket) return;
      this.setState({ status: 'error', error: err });
    }
  }
}
