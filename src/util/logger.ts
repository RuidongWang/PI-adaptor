import { appendFileSync, chmodSync, mkdirSync, renameSync, statSync } from "node:fs";
import { appendFile, chmod, mkdir, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { SerialQueue } from "./serial-queue.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export type LogOptions = {
  code?: string | undefined;
  details?: Record<string, unknown> | undefined;
};

export type LogRecord = {
  ts: string;
  level: LogLevel;
  component: string;
  code?: string;
  message: string;
  details?: Record<string, unknown>;
};

export type OperationalLoggerOptions = {
  logPath: string;
  maxBytes?: number;
  maxFiles?: number;
};

export const DEFAULT_LOG_MAX_BYTES = 4 * 1024 * 1024;
export const DEFAULT_LOG_MAX_FILES = 2;
const MAX_MESSAGE_CHARS = 2048;
const MAX_DETAIL_STRING_CHARS = 1024;
const MAX_DETAIL_DEPTH = 4;

const SENSITIVE_KEY_PATTERN =
  /^(?:api[_-]?key|token|device[_-]?token|pairing[_-]?token|access[_-]?token|refresh[_-]?token|secret|password|passwd|authorization|cookie|set-cookie|private[_-]?key(?:pem)?|credential|x-api-key|x-goog-api-key)$/i;

export function redactText(input: string, maxChars = MAX_MESSAGE_CHARS): string {
  let text = input
    // PEM private key blocks
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED_PRIVATE_KEY]")
    // Authorization / API key headers
    .replace(/\b(Authorization\s*:\s*Bearer\s+)[^\s"',;}\]]+/gi, "$1[REDACTED]")
    .replace(/\b(Authorization\s*:\s*(?:Basic|Token)\s+)[^\s"',;}\]]+/gi, "$1[REDACTED]")
    .replace(/\b(x-api-key|x-goog-api-key|api-key)(\s*[:=]\s*)[^\s"',;}\]]+/gi, "$1$2[REDACTED]")
    // Standalone Bearer tokens
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{6,}/gi, "$1[REDACTED]")
    // PI-adaptor tokens
    .replace(/\b(?:pdt2|ppt2)\.[A-Za-z0-9._~+/=-]+/g, "[REDACTED]")
    // Common provider API keys (OpenAI, Anthropic, Google, generic sk-...)
    .replace(/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{8,}\b/g, "[REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "[REDACTED]")
    // JSON-formatted secret fields
    .replace(
      /("(?:apiKey|api_key|token|deviceToken|pairingToken|secret|password|authorization|privateKey|privateKeyPem|x-api-key)"\s*:\s*)"[^"]*"/gi,
      '$1"[REDACTED]"'
    )
    // Query / key=value secret fields
    .replace(/\b(apiKey|api_key|token|secret|password|key)=([^\s&;,)"']+)/gi, "$1=[REDACTED]");

  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars)}…`;
  }
  return text;
}

export function redactValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactText(value, MAX_DETAIL_STRING_CHARS);
  if (typeof value === "number" || typeof value === "boolean") return value;
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message, MAX_DETAIL_STRING_CHARS)
    };
  }
  if (depth >= MAX_DETAIL_DEPTH) return "[TRUNCATED]";
  if (Array.isArray(value)) {
    return value.slice(0, 32).map((entry) => redactValue(entry, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (count >= 32) break;
      if (entry === undefined) continue;
      out[key] = SENSITIVE_KEY_PATTERN.test(key) ? "[REDACTED]" : redactValue(entry, depth + 1);
      count++;
    }
    return out;
  }
  return redactText(String(value), MAX_DETAIL_STRING_CHARS);
}

export class OperationalLogger {
  readonly logPath: string;
  private readonly maxBytes: number;
  private readonly maxFiles: number;
  private readonly writes = new SerialQueue();
  private dirReady = false;

  constructor(options: OperationalLoggerOptions) {
    this.logPath = options.logPath;
    this.maxBytes = Math.max(1024, options.maxBytes ?? DEFAULT_LOG_MAX_BYTES);
    this.maxFiles = Math.max(1, options.maxFiles ?? DEFAULT_LOG_MAX_FILES);
  }

  private formatLine(level: LogLevel, component: string, message: string, options?: LogOptions): string {
    const record: LogRecord = {
      ts: new Date().toISOString(),
      level,
      component: redactText(component, 128),
      ...(options?.code ? { code: redactText(options.code, 128) } : {}),
      message: redactText(message, MAX_MESSAGE_CHARS),
      ...(options?.details ? { details: redactValue(options.details) as Record<string, unknown> } : {})
    };
    return `${JSON.stringify(record)}\n`;
  }

  log(level: LogLevel, component: string, message: string, options?: LogOptions): void {
    let line: string;
    try {
      line = this.formatLine(level, component, message, options);
    } catch {
      return;
    }
    void this.writes.run(async () => {
      await this.writeAsync(line);
    }).catch(() => undefined);
  }

  debug(component: string, message: string, options?: LogOptions): void {
    this.log("debug", component, message, options);
  }

  info(component: string, message: string, options?: LogOptions): void {
    this.log("info", component, message, options);
  }

  warn(component: string, message: string, options?: LogOptions): void {
    this.log("warn", component, message, options);
  }

  error(component: string, message: string, options?: LogOptions): void {
    this.log("error", component, message, options);
  }

  /** Synchronous best-effort write for fatal crash handlers right before process.exit(). */
  logSync(level: LogLevel, component: string, message: string, options?: LogOptions): void {
    try {
      const line = this.formatLine(level, component, message, options);
      const lineBytes = Buffer.byteLength(line, "utf8");
      if (!this.dirReady) {
        mkdirSync(dirname(this.logPath), { recursive: true, mode: 0o700 });
        this.dirReady = true;
      }
      this.rotateSyncIfNeeded(lineBytes);
      appendFileSync(this.logPath, line, { encoding: "utf8", mode: 0o600 });
      try { chmodSync(this.logPath, 0o600); } catch { /* best effort */ }
    } catch {
      // Logging must never crash the daemon.
    }
  }

  flush(): Promise<void> {
    return this.writes.wait();
  }

  private async ensureDir(): Promise<void> {
    if (this.dirReady) return;
    await mkdir(dirname(this.logPath), { recursive: true, mode: 0o700 });
    this.dirReady = true;
  }

  private async rotateIfNeeded(incomingBytes: number): Promise<void> {
    const info = await stat(this.logPath).catch(() => null);
    if (!info || info.size + incomingBytes <= this.maxBytes) return;
    if (this.maxFiles <= 1) {
      await rename(this.logPath, `${this.logPath}.tmp`).catch(() => undefined);
      return;
    }
    for (let index = this.maxFiles - 1; index >= 1; index--) {
      const source = index === 1 ? this.logPath : `${this.logPath}.${index - 1}`;
      const target = `${this.logPath}.${index}`;
      await rename(source, target).catch(() => undefined);
    }
  }

  private rotateSyncIfNeeded(incomingBytes: number): void {
    let size = 0;
    try {
      size = statSync(this.logPath).size;
    } catch {
      return;
    }
    if (size + incomingBytes <= this.maxBytes) return;
    for (let index = this.maxFiles - 1; index >= 1; index--) {
      const source = index === 1 ? this.logPath : `${this.logPath}.${index - 1}`;
      const target = `${this.logPath}.${index}`;
      try { renameSync(source, target); } catch { /* best effort */ }
    }
  }

  private async writeAsync(line: string): Promise<void> {
    try {
      await this.ensureDir();
      const lineBytes = Buffer.byteLength(line, "utf8");
      await this.rotateIfNeeded(lineBytes);
      let created = false;
      try {
        await stat(this.logPath);
      } catch {
        created = true;
      }
      await appendFile(this.logPath, line, { encoding: "utf8", mode: 0o600 });
      if (created) {
        await chmod(this.logPath, 0o600).catch(() => undefined);
      }
    } catch {
      this.dirReady = false;
    }
  }
}

export function createHostLogger(logsDir: string, options?: Omit<OperationalLoggerOptions, "logPath">): OperationalLogger {
  return new OperationalLogger({
    logPath: join(logsDir, "pi-adaptor.log"),
    ...options
  });
}
