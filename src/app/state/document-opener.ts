import { PdfDocument } from '../../engine';
import { PdfEngineError, TooLargeError } from '../../shared/errors';
import { MAX_FILE_BYTES } from '../../shared/limits';
import type { SessionStore } from './session-store';

/**
 * Phase 1H / H1a.1 + H1b: opens files as new sessions (Open button, drop zone, demo
 * PDF, password dialog). Kept out of React so the order of concurrent opens and the
 * password flow can be unit-tested.
 *
 * Passwords: a password is only passed through `submitPassword` → `openPdf` → the
 * worker. It is never stored here, in the session store, in an error or in a log.
 */

/** A file to open. `read` returns fresh bytes on every call (the worker takes them). */
export interface OpenSource {
  name: string | null;
  /** Size in bytes when known without reading (a File); checked before `read` */
  size?: number;
  read: () => Promise<ArrayBuffer>;
}

export type OpenPdf = (bytes: ArrayBuffer, password?: string) => Promise<PdfDocument>;

export type OpenerState =
  | { status: 'idle' }
  | { status: 'loading'; fileName: string | null }
  | {
      status: 'needsPassword';
      fileName: string | null;
      /** The last password the user tried was wrong */
      wrongPassword: boolean;
      /** A password is being checked */
      checking: boolean;
    }
  | { status: 'error'; error: unknown };

const IDLE: OpenerState = { status: 'idle' };

/** True for files that look like PDFs by MIME type or extension. */
export function isPdfFile(file: Pick<File, 'name' | 'type'>): boolean {
  return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
}

/** `%PDF-`, the first bytes of every PDF file */
const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d];

/**
 * Phase 1H / H1b.1: a PDF by MIME type, extension or, when neither says so, by its
 * `%PDF-` header (e.g. a file named `report` with no MIME type). Only the first
 * 5 bytes are read, never the whole file.
 */
export async function looksLikePdf(file: Pick<File, 'name' | 'type' | 'slice'>): Promise<boolean> {
  if (isPdfFile(file)) return true;
  try {
    const head = new Uint8Array(await file.slice(0, PDF_HEADER.length).arrayBuffer());
    return head.length === PDF_HEADER.length && PDF_HEADER.every((byte, i) => head[i] === byte);
  } catch {
    return false; // unreadable (e.g. removed from disk): not something we can open
  }
}

/**
 * Phase 1H / H1b: which dropped file to open. One file opens at a time: the first
 * PDF in drop order; every other file (PDF or not) is reported back as ignored.
 * Headers are read one file at a time and only until the first PDF is found.
 */
export async function choosePdfToOpen<F extends Pick<File, 'name' | 'type' | 'slice'>>(
  files: readonly F[]
): Promise<{ pdf: F | null; ignored: F[] }> {
  let pdf: F | null = null;
  for (const file of files) {
    if (await looksLikePdf(file)) {
      pdf = file;
      break;
    }
  }
  return { pdf, ignored: files.filter((f) => f !== pdf) };
}

const hasCode = (err: unknown, code: string) => err instanceof PdfEngineError && err.code === code;

export class DocumentOpener {
  private state: OpenerState = IDLE;
  private ticket = 0;
  /** The protected file waiting for a password, with the ticket of its open */
  private pending: { ticket: number; source: OpenSource } | null = null;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly store: SessionStore,
    private readonly openPdf: OpenPdf = (bytes, password) => PdfDocument.open(bytes, { password })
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
   * always wins (also over a password dialog that is still open). An older open that
   * finishes later is dropped and its document is closed in the worker. A failed or
   * cancelled open leaves the current session as it was.
   */
  async open(source: OpenSource): Promise<void> {
    const ticket = ++this.ticket;
    this.pending = null;
    this.setState({ status: 'loading', fileName: source.name });
    await this.attempt(ticket, source);
  }

  /** Tries the password for the file waiting in the password dialog. */
  async submitPassword(password: string): Promise<void> {
    const pending = this.pending;
    const state = this.state;
    if (
      !pending ||
      pending.ticket !== this.ticket ||
      state.status !== 'needsPassword' ||
      state.checking
    ) {
      return;
    }
    this.setState({ ...state, checking: true });
    await this.attempt(pending.ticket, pending.source, password);
  }

  /** Closes the password dialog without opening anything; the current session stays. */
  cancelPassword(): void {
    if (this.state.status !== 'needsPassword') return;
    this.ticket++; // a password check still running is dropped
    this.pending = null;
    this.setState(IDLE);
  }

  /** Clears an error message. */
  dismissError(): void {
    if (this.state.status === 'error') this.setState(IDLE);
  }

  private async attempt(ticket: number, source: OpenSource, password?: string): Promise<void> {
    const isCurrent = () => ticket === this.ticket;
    try {
      // H3: a file over the ceiling is refused before its bytes are read into memory
      if (source.size !== undefined && source.size > MAX_FILE_BYTES) {
        throw new TooLargeError(source.size, MAX_FILE_BYTES);
      }
      const bytes = await source.read();
      if (!isCurrent()) return;
      const size = source.size ?? bytes.byteLength; // the worker takes the buffer
      const doc = await this.openPdf(bytes, password);
      if (!isCurrent()) {
        await doc.close();
        return;
      }
      this.pending = null;
      void this.store.openSession(doc, source.name, { bytes: size });
      this.setState(IDLE);
    } catch (err) {
      if (!isCurrent()) return;
      if (
        hasCode(err, 'EncryptedNeedsPassword') ||
        (password !== undefined && hasCode(err, 'WrongPassword'))
      ) {
        this.pending = { ticket, source };
        this.setState({
          status: 'needsPassword',
          fileName: source.name,
          wrongPassword: password !== undefined,
          checking: false,
        });
        return;
      }
      this.pending = null;
      this.setState({ status: 'error', error: err });
    }
  }
}
