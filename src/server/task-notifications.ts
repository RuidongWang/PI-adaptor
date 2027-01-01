import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";
import { sha256, uuid } from "../util/id.js";
import { readJsonFile, writeJsonFileAtomic } from "../util/json-file.js";
import type { OperationalLogger } from "../util/logger.js";
import { SerialQueue } from "../util/serial-queue.js";

export type NotificationSettings = { deviceId: string; keyFile: string };
export type TurnNotice = {
  kind: "approval" | "completed" | "failed";
  sessionId: string;
  turnId: string;
  approvalId?: string;
  revision?: number;
};
export type WorkspaceNotice = { kind: "workspace"; projectId: string; runId: string; topicId: string; failed: boolean };
export type TaskNotice = TurnNotice | WorkspaceNotice;
type Entry = TaskNotice & { locator: string; attempts: number; next: number; expires: number; sent: boolean };
type State = { deviceId: string; enabled: boolean; enabledSince?: number; entries: Entry[] };

function sameNotice(entry: Entry, notice: TaskNotice) {
  if (notice.kind === "workspace") return entry.kind === "workspace" && entry.projectId === notice.projectId && entry.runId === notice.runId;
  return entry.kind === notice.kind && entry.turnId === notice.turnId &&
    entry.approvalId === notice.approvalId && entry.revision === notice.revision;
}
type Options = {
  dataDir: string;
  settings: NotificationSettings;
  needsInput?: (turnId: string) => boolean;
  eligible: (notice: TaskNotice) => Promise<boolean>;
  send?: (body: object) => Promise<void>;
  logger?: Pick<OperationalLogger, "warn">;
};

async function deliver(body: object) {
  const response = await fetch("https://api.day.app/push", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
  });
  if (!response.ok || (await response.json() as { code?: number }).code !== 200) throw new Error("Reminder not accepted");
}

async function readDeviceKey(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 256 || stat.mode & 0o077 || stat.uid !== process.getuid?.()) {
      throw new Error("Invalid notification key file permissions");
    }
    const key = (await handle.readFile("utf8")).trim();
    if (!/^[a-zA-Z0-9_-]{8,200}$/.test(key)) throw new Error("Invalid notification key");
    return key;
  } finally { await handle.close(); }
}

export class TaskNotifications {
  private readonly path: string;
  private readonly queue = new SerialQueue();
  private timer?: NodeJS.Timeout;
  private worker: Promise<void> | undefined;
  private running = false;

  constructor(private readonly options: Options) {
    this.path = join(options.dataDir, "meta", "task-notifications.json");
  }

  private async load(): Promise<State> {
    const empty: State = { deviceId: this.options.settings.deviceId, enabled: false, entries: [] };
    const state = await readJsonFile(this.path, empty);
    if (state.deviceId !== empty.deviceId) return empty;
    state.entries = state.entries.filter(entry => entry.expires > Date.now());
    return state;
  }

  async preference(enabled?: boolean) {
    return this.queue.run(async () => {
      const state = await this.load();
      if (enabled !== undefined) {
        if (enabled) {
          await readDeviceKey(this.options.settings.keyFile);
          if (!state.enabled) state.enabledSince = Date.now();
        } else {
          delete state.enabledSince;
          state.entries = [];
        }
        state.enabled = enabled;
        await writeJsonFileAtomic(this.path, state);
      }
      return state.enabled;
    });
  }

  async enqueue(notice: TaskNotice, occurredAt = Date.now()) {
    return this.enqueueBatch([{ notice, occurredAt }]);
  }

  async enqueueBatch(events: { notice: TaskNotice; occurredAt: number }[]) {
    await this.queue.run(async () => {
      const state = await this.load();
      if (!state.enabled || state.enabledSince === undefined) return;
      const now = Date.now();
      let changed = false;
      for (const { notice, occurredAt } of events) {
        if (!Number.isFinite(occurredAt) || occurredAt < state.enabledSince || occurredAt <= now - 86400000 ||
            state.entries.some(entry => sameNotice(entry, notice))) continue;
        changed = true;
        state.entries.push({ ...notice, locator: uuid(), sent: false, attempts: 0, next: now, expires: occurredAt + 86400000 });
      }
      if (!changed) return;
      state.entries = state.entries.slice(-1000);
      await writeJsonFileAtomic(this.path, state);
    });
    this.wake();
  }

  async resolve(locator: string, deviceId: string): Promise<TaskNotice | undefined> {
    if (deviceId !== this.options.settings.deviceId) return;
    return this.queue.run(async () => {
      const state = await this.load();
      const entry = state.enabled && state.entries.find(item => item.locator === locator);
      if (!entry) return;
      if (entry.kind === "workspace") {
        const { kind, projectId, topicId, runId, failed } = entry;
        return { kind, projectId, topicId, runId, failed };
      }
      const { kind, sessionId, turnId, approvalId, revision } = entry;
      return { kind, sessionId, turnId, ...(approvalId && revision !== undefined ? { approvalId, revision } : {}) };
    });
  }

  async start() {
    this.running = true;
    this.timer = setInterval(() => this.wake(), 5000);
    this.timer.unref();
    this.wake();
  }

  private wake() {
    if (this.running) {
      void this.flush().catch(() =>
        this.options.logger?.warn("task-notifications", "Task reminder queue unavailable", {
          code: "REMINDER_QUEUE_UNAVAILABLE"
        })
      );
    }
  }

  flush(): Promise<void> {
    this.worker ??= this.drain().finally(() => { this.worker = undefined; });
    return this.worker;
  }

  private async drain() {
    while (this.running) {
      const entry = await this.queue.run(async () => {
        const state = await this.load();
        return state.enabled && state.entries.find(item => !item.sent && item.attempts < 5 && item.next <= Date.now());
      });
      if (!entry) return;
      let done = false;
      try {
        const { deviceId, keyFile } = this.options.settings;
        const key = await readDeviceKey(keyFile);
        if (await this.options.eligible(entry) && this.running && await this.resolve(entry.locator, deviceId)) {
          await (this.options.send ?? deliver)({
            device_key: key, title: "PI-IOS", group: "PI-IOS", id: entry.locator,
            body: entry.kind === "workspace" ? (entry.failed ? "Bot 例行任务未完成，点按查看私聊" : "Bot 例行任务有新结果，点按查看私聊")
              : entry.kind === "approval" ? "有任务需要审批" : this.options.needsInput?.(entry.turnId) ? "持续任务需要你补充信息" : "任务已结束",
            url: `pi-ios://task/${sha256(deviceId).slice(0, 24)}/${entry.locator}`
          });
          done = true;
        } else done = this.running;
      } catch {
        this.options.logger?.warn("task-notifications", "Task reminder delivery deferred", {
          code: "REMINDER_DELIVERY_DEFERRED"
        });
      }
      await this.queue.run(async () => {
        const state = await this.load();
        const saved = state.entries.find(item => item.locator === entry.locator);
        if (!saved) return;
        saved.sent = done;
        saved.next = Date.now() + 5000 * 2 ** saved.attempts;
        saved.attempts++;
        await writeJsonFileAtomic(this.path, state);
      });
    }
  }

  async close() {
    this.running = false;
    clearInterval(this.timer);
    await this.worker?.catch(() => undefined);
    await this.queue.wait();
  }
}
