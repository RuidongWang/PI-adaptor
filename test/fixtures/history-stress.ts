import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "vitest";

function setting(name: string, fallback: number, min: number, max: number): number {
  const text = process.env[name] ?? String(fallback);
  const value = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be a decimal integer between ${min} and ${max}`);
  }
  return value;
}

const seed = setting("PI_STRESS_SEED", 20261201, 0, 0xffffffff);
const cases = setting("PI_STRESS_CASES", 64, 1, 10_000);

export class Trial {
  private state: number;

  constructor(readonly index: number) {
    this.state = (seed + Math.imul(index, 0x9e3779b9)) >>> 0;
  }

  int(min: number, max: number): number {
    this.state = (Math.imul(1664525, this.state) + 1013904223) >>> 0;
    return min + Math.floor(this.state / 0x100000000 * (max - min + 1));
  }

  pick<T>(values: readonly T[]): T {
    return values[this.int(0, values.length - 1)]!;
  }

  text(): string {
    const alphabet = ["中", "e\u0301", "🙂", "\"", "\\", "\n", "π", "x"];
    return Array.from({ length: this.int(1, 18) }, () => this.pick(alphabet)).join("");
  }
}

export function rule(name: string, check: (trial: Trial) => Promise<void> | void) {
  it(name, { timeout: 15_000 + cases * 1_000 }, async () => {
    for (let index = 0; index < cases; index++) {
      try {
        await check(new Trial(index));
      } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`${name}: PI_STRESS_SEED=${seed} PI_STRESS_CASES=${index + 1}, trial=${index}\n${detail}`, { cause });
      }
    }
  });
}

export async function withDirectory(check: (root: string) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "pi-history-property-"));
  try { await check(root); }
  finally { await rm(root, { recursive: true, force: true }); }
}

export function signal() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}
