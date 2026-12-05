import type { ICommand } from './types';

export class CommandManager {
  private readonly historyLimit: number;
  private undoStack: ICommand[] = [];
  private redoStack: ICommand[] = [];
  private listeners = new Set<() => void>();
  /** The command running now: it is on neither stack while it notifies its listeners */
  private running: ICommand | null = null;

  constructor(historyLimit = 100) {
    this.historyLimit = historyLimit;
  }

  get canUndo(): boolean {
    return this.undoStack.length > 0;
  }

  get canRedo(): boolean {
    return this.redoStack.length > 0;
  }

  get undoCount(): number {
    return this.undoStack.length;
  }

  get redoCount(): number {
    return this.redoStack.length;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  private run(command: ICommand, step: 'execute' | 'undo'): void {
    this.running = command;
    try {
      command[step]();
    } finally {
      this.running = null;
    }
  }

  execute(command: ICommand): void {
    this.run(command, 'execute');
    this.undoStack.push(command);

    if (this.undoStack.length > this.historyLimit) {
      this.undoStack.shift();
    }

    // Any new command clears the redo history
    this.redoStack = [];
    this.notify();
  }

  undo(): boolean {
    const command = this.undoStack.pop();
    if (!command) return false;

    this.run(command, 'undo');
    this.redoStack.push(command);
    this.notify();
    return true;
  }

  redo(): boolean {
    const command = this.redoStack.pop();
    if (!command) return false;

    this.run(command, 'execute');
    this.undoStack.push(command);
    this.notify();
    return true;
  }

  /** H3: documents that an undo or redo step can bring back into the page list */
  referencedDocIds(): Set<string> {
    const ids = new Set<string>(this.running?.referencedDocIds?.() ?? []);
    for (const stack of [this.undoStack, this.redoStack]) {
      for (const command of stack) {
        for (const id of command.referencedDocIds?.() ?? []) ids.add(id);
      }
    }
    return ids;
  }

  clear(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.notify();
  }
}
