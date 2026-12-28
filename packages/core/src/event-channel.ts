import type { RunEvent } from "@llmcheck/spec";

/**
 * In-memory live pub/sub event channel with bounded ring buffer and automatic
 * disk-backed backfill when a subscriber resumes from an evicted sequence ID.
 */
export class RunEventChannel {
  private readonly history: RunEvent[] = [];
  private readonly waiters = new Set<() => void>();
  private closed = false;
  private seq = 0;

  constructor(
    private readonly getPersistedEvents?: (afterSeq: number) => RunEvent[],
    private readonly maxInMemoryEvents = 1000,
  ) {}

  nextSeq(): number {
    return ++this.seq;
  }

  emit(event: RunEvent): void {
    this.history.push(event);
    if (this.history.length > this.maxInMemoryEvents) {
      this.history.shift();
    }
    for (const wake of this.waiters) wake();
  }

  close(): void {
    this.closed = true;
    for (const wake of this.waiters) wake();
  }

  private async *iterateFrom(
    afterSeq: number,
    signal?: AbortSignal,
  ): AsyncGenerator<RunEvent> {
    let cursor = afterSeq;
    while (!signal?.aborted) {
      const oldestInMem = this.history[0]?.seq;
      if (
        this.getPersistedEvents &&
        (oldestInMem === undefined || oldestInMem > cursor + 1)
      ) {
        const persisted = this.getPersistedEvents(cursor);
        for (const ev of persisted) {
          if (signal?.aborted) return;
          if (ev.seq <= cursor) continue;
          cursor = ev.seq;
          yield ev;
        }
      }

      const pending = this.history.filter((e) => e.seq > cursor);
      for (const ev of pending) {
        if (signal?.aborted) return;
        cursor = ev.seq;
        yield ev;
      }

      if (this.closed) {
        const remaining = this.history.filter((e) => e.seq > cursor);
        for (const ev of remaining) {
          if (signal?.aborted) return;
          cursor = ev.seq;
          yield ev;
        }
        return;
      }

      await new Promise<void>((resolve) => {
        const wake = () => {
          this.waiters.delete(wake);
          signal?.removeEventListener("abort", wake);
          resolve();
        };
        this.waiters.add(wake);
        if (signal) {
          if (signal.aborted) {
            wake();
          } else {
            signal.addEventListener("abort", wake, { once: true });
          }
        }
      });
    }
  }

  subscribe(afterSeq = 0, signal?: AbortSignal): AsyncIterable<RunEvent> {
    return {
      [Symbol.asyncIterator]: () => this.iterateFrom(afterSeq, signal),
    };
  }
}
