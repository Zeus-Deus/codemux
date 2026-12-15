export class AsyncPromptQueue<T> implements AsyncIterable<T> {
  private queue: T[] = [];
  private closed = false;
  private resolveNext: ((value: IteratorResult<T>) => void) | null = null;
  private iteratorStarted = false;

  push(value: T): void {
    if (this.closed) {
      throw new Error("AsyncPromptQueue is closed");
    }
    if (this.resolveNext) {
      const resolve = this.resolveNext;
      this.resolveNext = null;
      resolve({ value, done: false });
      return;
    }
    this.queue.push(value);
  }

  isEmpty(): boolean {
    return this.queue.length === 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.resolveNext) {
      const resolve = this.resolveNext;
      this.resolveNext = null;
      resolve({ value: undefined as unknown as T, done: true });
    }
  }

  isClosed(): boolean {
    return this.closed;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    if (this.iteratorStarted) {
      throw new Error("AsyncPromptQueue can only be iterated once");
    }
    this.iteratorStarted = true;
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.queue.length > 0) {
          const value = this.queue.shift() as T;
          return Promise.resolve({ value, done: false });
        }
        if (this.closed) {
          return Promise.resolve({
            value: undefined as unknown as T,
            done: true,
          });
        }
        return new Promise<IteratorResult<T>>((resolve) => {
          this.resolveNext = resolve;
        });
      },
      return: (): Promise<IteratorResult<T>> => {
        this.close();
        return Promise.resolve({
          value: undefined as unknown as T,
          done: true,
        });
      },
    };
  }
}
