import { HostError } from "../errors.js";
import { readJsonFile, writeJsonFileAtomic } from "./json-file.js";

export class CachedJsonDocument<T extends { version: number }> {
  private cache: Promise<T> | null = null;

  constructor(
    private readonly path: string,
    private readonly empty: () => T,
    private readonly version: number,
    private readonly unsupportedMessage: string
  ) {}

  load(): Promise<T> {
    if (this.cache) return this.cache;
    const loading = readJsonFile(this.path, this.empty()).then(value => {
      if (value.version !== this.version) throw new HostError("INTERNAL", this.unsupportedMessage);
      return value;
    });
    this.cache = loading;
    void loading.catch(() => {
      if (this.cache === loading) this.cache = null;
    });
    return loading;
  }

  async save(value: T): Promise<void> {
    try {
      await writeJsonFileAtomic(this.path, value, 0o600);
      this.cache = Promise.resolve(value);
    } catch (error) {
      this.cache = null;
      throw error;
    }
  }

  invalidate(): void {
    this.cache = null;
  }
}
