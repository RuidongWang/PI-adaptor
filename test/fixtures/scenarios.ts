import { AsyncLocalStorage } from "node:async_hooks";
import { onTestFinished, vi } from "vitest";

type Check = () => void | Promise<void>;
type Cleanup = () => unknown;
const cleanups = new AsyncLocalStorage<Cleanup[]>();

// Fixture factories also serve standalone tests. Keep Vitest's normal lifetime there.
export function onScenarioFinished(cleanup: Cleanup) {
  const stack = cleanups.getStore();
  if (stack) stack.push(cleanup);
  else onTestFinished(async () => { await cleanup(); });
}

export function variants<T>(values: readonly T[], check: (value: T) => Promise<void>) {
  return values.map(value => ({ name: `${check.name}(${JSON.stringify(value)})`, run: () => check(value) }));
}

// Run related checks sequentially: a rejected request must not hide later inputs,
// and the previous server, timer or spy must not survive into the next fixture.
export async function checkScenarios(...checks: Array<Check | { name: string; run: Check }>) {
  const failures: Error[] = [];
  for (const check of checks) {
    const stack: Cleanup[] = [];
    const run = typeof check === "function" ? check : check.run;
    const record = (cause: unknown) => {
      failures.push(new Error(`${check.name}: ${String(cause)}`, { cause }));
    };
    const drain = async () => {
      for (const dispose of stack.splice(0).reverse()) {
        try { await dispose(); } catch (cause) { record(cause); }
      }
    };
    onTestFinished(drain); // Also release open handles if Vitest times out the test.
    try {
      await cleanups.run(stack, run);
    } catch (cause) {
      record(cause);
    } finally {
      if (vi.isFakeTimers()) vi.useRealTimers();
      vi.restoreAllMocks();
      await drain();
    }
  }
  if (failures.length) throw new AggregateError(failures, failures.map(f => f.message).join("\n"));
}
