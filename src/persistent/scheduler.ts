import type { PersistentState } from "./state.js";

// The worker owns the wait, so a disconnected phone never has to keep a timer alive.
export class Scheduler {
  private wake?: (reason: string) => void;
  constructor(private readonly state: PersistentState, private readonly publish: () => void,
              private readonly signal: AbortSignal) {}

  notify(message: string) {
    if (!this.wake) return false;
    this.wake(message);
    return true;
  }

  async wait(until: number, event?: string, toolSignal?: AbortSignal) {
    if (this.wake || !Number.isFinite(until) || until <= Date.now() || until - Date.now() > 86_400_000) {
      throw new Error("Only one wait up to 24 hours in the future is allowed");
    }
    const signal = toolSignal ? AbortSignal.any([this.signal, toolSignal]) : this.signal;
    signal.throwIfAborted();
    this.state.phase = event ? "waiting_event" : "sleeping";
    this.state.wakeAt = new Date(until).toISOString();
    if (event) this.state.event = event;
    this.publish();
    try {
      return await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => finish(event ? "Event wait timed out" : "Timer elapsed"), until - Date.now());
        const cancel = () => { clearTimeout(timer); reject(signal.reason); };
        const finish = (reason: string) => {
          clearTimeout(timer);
          signal.removeEventListener("abort", cancel);
          resolve(reason);
        };
        this.wake = finish;
        signal.addEventListener("abort", cancel, { once: true });
      });
    } finally {
      delete this.wake;
      delete this.state.event;
      delete this.state.wakeAt;
      this.state.phase = "working";
      if (!signal.aborted) this.publish();
    }
  }
}
