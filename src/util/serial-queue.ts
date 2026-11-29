/** Runs asynchronous work in submission order without letting one failure block later work. */
export class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  run<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.then(() => undefined, () => undefined);
    return result;
  }

  wait(): Promise<void> {
    return this.tail;
  }
}
