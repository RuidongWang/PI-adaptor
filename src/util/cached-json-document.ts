import { HostError } from "../errors.js";
import { readJsonFile, writeJsonFileAtomic } from "./json-file.js";

export class CachedJsonDocument<T extends { version: number }> {
  private cache: T | null = null;

  constructor(
    private readonly path: string,
    private readonly empty: () => T,
    private readonly version: number,
    private readonly unsupportedMessage: string
  ) {}

  async load(): Promise<T> {
    if (this.cache) return this.cache;
    const value = await readJsonFile(this.path, this.empty());
    if (value.version !== this.version) throw new HostError("INTERNAL", this.unsupportedMessage);
    this.cache = value;
    return value;
  }

  async save(value: T): Promise<void> {
    try {
      await writeJsonFileAtomic(this.path, value, 0o600);
      this.cache = value;
    } catch (error) {
      this.cache = null;
      throw error;
    }
  }

  invalidate(): void {
    this.cache = null;
  }
}
