/**
 * Producer-consumer backpressure-decoupled `EventStream<T, R>` (`pi-ai` counterpart).
 *
 * Guarantees the In-Band Error Contract: network/WebSocket/SSE producers call `push()`
 * synchronously without blocking on downstream consumers, and report expected runtime
 * errors as typed stream events rather than throwing unhandled rejections across boundaries.
 */
export class EventStream<T, R = void> implements AsyncIterable<T> {
  private readonly queue: T[] = [];
  private readonly waiters: Array<(res: IteratorResult<T>) => void> = [];
  private ended = false;
  private finalResult!: R;
  private resultResolve!: (value: R) => void;
  private readonly resultPromise: Promise<R>;
  private readonly isTerminal?: (event: T) => boolean;
  private readonly extractResult?: (event: T) => R;

  constructor(
    isTerminal?: (event: T) => boolean,
    extractResult?: (event: T) => R
  ) {
    this.isTerminal = isTerminal;
    this.extractResult = extractResult;
    this.resultPromise = new Promise<R>((resolve) => {
      this.resultResolve = resolve;
    });
  }

  push(event: T): void {
    if (this.ended) return;

    if (this.isTerminal?.(event)) {
      this.ended = true;
      if (this.extractResult) {
        this.finalResult = this.extractResult(event);
      }
    }

    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: event, done: false });
    } else {
      this.queue.push(event);
    }

    if (this.ended) {
      this.flushTerminalWaiters();
      this.resultResolve(this.finalResult);
    }
  }

  end(result?: R): void {
    if (this.ended) return;
    this.ended = true;
    if (result !== undefined) {
      this.finalResult = result;
    }
    this.flushTerminalWaiters();
    this.resultResolve(this.finalResult);
  }

  get isClosed(): boolean {
    return this.ended;
  }

  result(): Promise<R> {
    return this.resultPromise;
  }

  private flushTerminalWaiters(): void {
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter({ value: undefined as unknown as T, done: true });
    }
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<T, void, unknown> {
    while (true) {
      if (this.queue.length > 0) {
        yield this.queue.shift()!;
        continue;
      }
      if (this.ended) {
        return;
      }
      const next = await new Promise<IteratorResult<T>>((resolve) => {
        this.waiters.push(resolve);
      });
      if (next.done) {
        return;
      }
      yield next.value;
    }
  }
}
