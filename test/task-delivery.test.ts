import { execFile } from "node:child_process";
import { readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import type { AgentTurnRequest } from "../src/agent/driver.js";
import { checkScenarios, makeTempDirectory } from "./fixtures/scenarios.js";
import { hostFixture } from "./fixtures/extensions/host-fixture.js";
import { HostService } from "../src/server/host-service.js";
import { TaskNotifications } from "../src/server/task-notifications.js";
import { TurnEvidence } from "../src/server/turn-report.js";
import { sha256 } from "../src/util/id.js";
import { TokenUsage } from "../src/server/token-usage.js";

it("records token usage once across replay, deletion and restart", async () => {
  const driver = {
    appendsPrompt: false,
    start(request: AgentTurnRequest) {
      const wait = Promise.resolve().then(() => {
        for (const total of [10, 25, 25]) {
          request.onEvent({ kind: "agent.progress", payload: { progress: {
            phase: "running", requests: 2, sessionTokens: 9000,
            tokens: { input: total - 5, output: 5, cacheRead: 0, cacheWrite: 0, total }
          } } });
        }
        request.onEvent({ kind: "turn.completed", payload: {} });
      });
      return { turnId: request.turnId, abort: async () => undefined, wait: () => wait };
    }
  };
  const { service, config, sessionId, projectId, auth, root } = await hostFixture(driver);
  let host = service;
  try {
    const run = async (id: string) => {
      const result = await host.handle("turn/start", { sessionId: id, input: { text: "private prompt" } }, auth) as { turn: { id: string } };
      await vi.waitFor(async () => expect(await host.handle("turn/get", { turnId: result.turn.id }, auth))
        .toMatchObject({ turn: { status: "completed" } }));
      return result.turn.id;
    };
    const first = await run(sessionId);
    await host.handle("session/delete", { sessionId, confirmSessionId: sessionId }, auth);
    const page = await host.handle("usage/tokens", {}, auth) as { epoch: string; entries: unknown[] };
    expect(page).toMatchObject({ after: 0, hasMore: false, entries: [{ digest: sha256(first), tokens: { total: 25 } }] });
    const created = await host.handle("session/create", { projectId }, auth) as { session: { id: string } };
    const second = await run(created.session.id);
    await host.handle("project/delete", { projectId, confirmProjectId: projectId }, auth);
    await host.shutdown();
    host = new HostService(config, driver);
    await host.init();
    const all = await host.handle("usage/tokens", {}, auth);
    expect(all).toMatchObject({ epoch: page.epoch, entries: [{ digest: sha256(first) }, { digest: sha256(second) }] });
    for (const secret of [sessionId, projectId, created.session.id, first, second, "private prompt", "sessionTokens"]) {
      expect(JSON.stringify(all)).not.toContain(secret);
    }
    const cursor = { epoch: page.epoch, after: 1 };
    expect(await host.handle("usage/tokens", { epoch: "00000000-0000-4000-8000-000000000000", after: 1 }, auth)).toEqual(all);
    expect(await host.handle("usage/tokens", { epoch: page.epoch, after: 99 }, auth)).toEqual(all);
    expect(await host.handle("usage/tokens", cursor, auth)).toMatchObject({ after: 1, entries: [{ digest: sha256(second) }] });
    expect(await host.handle("usage/tokens", { ...cursor, after: 2 }, auth)).toMatchObject({ entries: [], hasMore: false });
    await expect(host.handle("usage/tokens", { after: -1 }, auth)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(host.handle("usage/tokens", { epoch: "invalid" }, auth)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await expect(host.handle("usage/tokens", {}, null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    const history = new TokenUsage(root);
    try {
      const rows = Array.from({ length: 251 }, (_, i) => ({ id: String(i), sessionId, status: "completed",
        createdAt: "2026-01-01T00:00:00Z", settledAt: "2026-01-01T00:01:00Z" }));
      history.record(rows);
      history.record(rows);
      const start = history.page({});
      expect(start.entries).toHaveLength(250);
      expect(start.hasMore).toBe(true);
      expect(history.page({ epoch: start.epoch, after: 250 })).toMatchObject({ entries: [{ digest: sha256("250") }], hasMore: false });
    } finally { history.close(); }
  } finally { await host.shutdown(); await rm(root, { recursive: true, force: true }); }
});

it("binds private notification locators to the original device and rechecks resolved approvals", async () => {
  const fixture = await hostFixture();
  const { root, auth, sessionId, config } = fixture;
  await fixture.service.shutdown();
  const settings = { deviceId: auth.device.deviceId, keyFile: join(root, "bark-key") };
  const receiver: { id: string; body: string }[] = [];
  const other = { device: { ...auth.device, deviceId: "other" } };
  const host = new HostService({ ...config, taskNotifications: settings }, {
    appendsPrompt: false,
    start(request) {
      const wait = (async () => {
        const approved = await request.requestApproval?.("bash", { command: "fixture-private-command" });
        request.onEvent({ kind: approved ? "turn.completed" : "turn.failed", payload: {} });
      })();
      return { turnId: request.turnId, abort: async () => undefined, wait: () => wait };
    }
  });
  vi.stubGlobal("fetch", async (_url: string, options: { body: string }) => {
    receiver.push(JSON.parse(options.body));
    return Response.json({ code: 200 });
  });
  try {
    await writeFile(settings.keyFile, "fixtureKeyOnly", { mode: 0o600 });
    await host.init();
    expect(await host.handle("task/notifications", {}, auth)).toMatchObject({ available: true, enabled: false });
    expect(await host.handle("task/notifications", { enabled: true }, other)).toMatchObject({ available: false, enabled: false });
    await host.handle("task/notifications", { enabled: true }, auth);
    const result = await host.handle("turn/start", { sessionId, input: { text: "fixture-private-prompt" } }, auth) as { turn: { id: string } };
    await vi.waitFor(() => expect(receiver).toHaveLength(1));
    const locator = receiver[0]!.id;
    await expect(host.handle("task/resolve", { locator }, other)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(host.handle("task/resolve", { locator, decision: "allow-once" }, auth)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const resolved = await host.handle("task/resolve", { locator }, auth) as { notice: { approvalId: string; revision: number } };
    expect(resolved).toMatchObject({ actionable: true, turn: { id: result.turn.id, status: "waiting_approval" } });
    await host.handle("approval/respond", { approvalId: resolved.notice.approvalId, expectedRevision: resolved.notice.revision, decision: "deny" }, auth);
    await vi.waitFor(() => expect(receiver).toHaveLength(2));
    expect(await host.handle("task/resolve", { locator }, auth)).toMatchObject({ actionable: false });
    expect(await host.handle("task/resolve", { locator: receiver[1]!.id }, auth)).toMatchObject({ actionable: false,
      notice: { kind: "failed" }, turn: { id: result.turn.id, status: "failed" } });
    expect(JSON.stringify(receiver)).not.toContain("fixture-private");
    expect(JSON.stringify(receiver)).not.toContain(sessionId);
    await host.handle("connection/revoke", { deviceId: settings.deviceId }, auth);
    await expect(host.handle("task/resolve", { locator }, auth)).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally { await host.shutdown(); vi.unstubAllGlobals(); await rm(root, { recursive: true, force: true }); }
});

it("reports only in-window workspace changes and verified Vitest results matching process status", async () => {
  await checkScenarios(assertionEvidence, workspaceChanges);
});

async function assertionEvidence() {
  async function verify(passed: boolean, exit: number, truncated = false) {
    const evidence = await TurnEvidence.begin();
    evidence.observe("tool.started", { itemId: "check", toolName: "bash", input: { command: "vitest run one.test.ts --reporter=json" } });
    const report = { success: passed, numTotalTests: 1, numPendingTests: 0, numPassedTests: Number(passed),
      numFailedTests: Number(!passed), testResults: [{ assertionResults: [{ status: passed ? "passed" : "failed" }] }] };
    evidence.observe("tool.completed", { itemId: "check", status: exit === 0 ? "completed" : "failed",
      result: { structuredContent: { output: JSON.stringify(report), exit_code: exit, truncated } } });
    return (await evidence.finish()).verification;
  }
  const cases = [
    [true, 0, false, { status: "passed", passed: 1 }],
    [false, 1, false, { status: "failed", failed: 1 }],
    [true, 1, false, { status: "unconfirmed" }],
    [false, 0, false, { status: "unconfirmed" }],
    [true, 0, true, { status: "unconfirmed" }]
  ] as const;
  for (const [passed, exit, truncated, expected] of cases) {
    expect.soft(await verify(passed, exit, truncated), JSON.stringify({ passed, exit, truncated })).toMatchObject(expected);
  }
}

it("deduplicates durable reminders, retries timeouts and stops delivery on expiry or revocation", async () => {
  await checkScenarios(retryTimeout, durableDelivery);
});

async function notificationSettings() {
  const root = await makeTempDirectory("pi-task-notifications-");
  const settings = { deviceId: "paired-phone", keyFile: join(root, "key") };
  await writeFile(settings.keyFile, "testDeviceKeyOnly", { mode: 0o600 });
  return { root, settings };
}

async function retryTimeout() {
  const { root, settings } = await notificationSettings();
  const task = { sessionId: "session", turnId: "turn", kind: "completed" as const };
  let eligible = true;
  const send = vi.fn(async (_body: object) => { throw new Error("timeout"); });
  const outbox = new TaskNotifications({ dataDir: root, settings, eligible: async () => eligible, send });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await outbox.preference(true);
    await outbox.enqueue({ ...task, turnId: "preference-off" }, now - 10);
    await outbox.enqueue(task);
    await outbox.start();
    await outbox.flush();
    await outbox.flush();
    expect(send).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 5001);
    await outbox.flush();
    expect(send).toHaveBeenCalledTimes(2);
    eligible = false;
    clock.mockReturnValue(now + 20000);
    await outbox.flush();
    expect(send).toHaveBeenCalledTimes(2);
    const locator = (send.mock.calls[0]![0] as { id: string }).id;
    clock.mockReturnValue(now + 86400001);
    expect(await outbox.resolve(locator, settings.deviceId)).toBeUndefined();
  } finally {
    clock.mockRestore();
    await outbox.close();
  }
}

it("pages turns without leaking cursors and reconciles a lost receipt without resubmission", async () => {
  const fixture = await hostFixture();
  const { service, auth, sessionId, root } = fixture;
  const other = { device: { ...auth.device, deviceId: "other" } };
  try {
    for (const key of ["first", "second"]) {
      const reply = await service.handle("turn/start", { sessionId, input: { text: "private prompt" },
        context: { requestId: key, idempotencyKey: key } }, auth) as { turn: { id: string } };
      await vi.waitFor(async () => expect(await service.handle("turn/get", { turnId: reply.turn.id }, auth))
        .toMatchObject({ turn: { status: "completed" } }));
      await vi.waitFor(async () => expect(await service.handle("turn/lookup", { sessionId, idempotencyKey: key }, auth))
        .toMatchObject({ turn: { id: reply.turn.id, status: "completed" } }));
      expect(await service.handle("turn/lookup", { sessionId, idempotencyKey: key }, other)).toEqual({ turn: null });
    }
    const page = await service.handle("turn/list", { limit: 1 }, auth) as { turns: { id: string }[]; nextCursor: string };
    expect(page).toMatchObject({ total: 2, nextCursor: expect.any(String) });
    expect(JSON.stringify(page)).not.toContain("private prompt");
    const params = { cursor: page.nextCursor, limit: 1 };
    await expect(service.handle("turn/list", params, other)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    await expect(service.handle("turn/list", { ...params, limit: 2 }, auth)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    const last = await service.handle("turn/list", params, auth) as typeof page;
    expect(last.turns[0]!.id).not.toBe(page.turns[0]!.id);
    expect(last.nextCursor).toBeUndefined();
    await expect(service.handle("turn/list", params, auth)).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    const turnId = last.turns[0]!.id;
    await expect(service.handle("turn/report", { turnId, sessionId: "other" }, auth)).rejects.toMatchObject({ code: "NOT_FOUND" });
    await vi.waitFor(async () => expect(await service.handle("turn/report", { turnId, sessionId }, auth))
      .toMatchObject({ state: "ready", evidence: { verification: { status: "unconfirmed" } } }));
    await service.handle("session/delete", { sessionId, confirmSessionId: sessionId }, auth);
    expect(await service.handle("turn/list", {}, auth)).toMatchObject({ turns: [] });
    await expect(service.handle("turn/report", { turnId, sessionId }, auth)).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally { await service.shutdown(); await rm(root, { recursive: true, force: true }); }
});

async function workspaceChanges() {
  const root = await makeTempDirectory("pi-task-review-");
  const git = promisify(execFile);
  await git("git", ["init", "-q", root]);
  await writeFile(join(root, "old.txt"), "pre-existing");
  await writeFile(join(root, "edit.txt"), "before");
  await writeFile(join(root, "delete.txt"), "gone");
  await git("git", ["-C", root, "add", "."]);
  await writeFile(join(root, "old.txt"), "unrelated dirty edit");
  const evidence = await TurnEvidence.begin(root);
  await writeFile(join(root, "edit.txt"), "after");
  await writeFile(join(root, "new.txt"), "new file");
  await writeFile(join(root, ".env"), "sensitive");
  await symlink("old.txt", join(root, "link"));
  await rm(join(root, "delete.txt"));
  evidence.observe("tool.started", { itemId: "test", toolName: "bash", input: { command: "pnpm exec vitest run example.test.ts --reporter=json" } });
  evidence.observe("tool.completed", { itemId: "test", status: "completed", result: { structuredContent: {
    exit_code: 0, truncated: false, output: JSON.stringify({ numTotalTests: 3, numPassedTests: 2, numFailedTests: 0,
      numPendingTests: 1, numTodoTests: 0, success: true, testResults: [{ assertionResults: ["passed", "skipped", "passed"].map(status => ({ status })) }] })
  } } });
  const result = await evidence.finish();
  expect(result.files.map(file => `${file.kind}:${file.path}`).sort()).toEqual(["added:new.txt", "deleted:delete.txt", "modified:edit.txt"]);
  expect(result.verification).toMatchObject({ status: "partial", passed: 2, skipped: 1, failed: 0 });
  expect(JSON.stringify(result)).not.toContain("unrelated dirty edit");
  const ambiguous = await TurnEvidence.begin(root);
  ambiguous.observe("tool.started", { itemId: "fake", toolName: "bash", input: { command: "echo tests passed" } });
  ambiguous.observe("tool.completed", { itemId: "fake", status: "completed", result: { text: "all tests passed" } });
  expect((await ambiguous.finish()).verification.status).toBe("unconfirmed");
}

async function durableDelivery() {
  const { root, settings } = await notificationSettings();
  const sent: string[] = [];
  let active = true;
  const options = {
    dataDir: root,
    settings,
    eligible: async () => active,
    send: async (body: object) => { sent.push(JSON.stringify(body)); }
  };
  const task = { sessionId: "private-session", turnId: "private-turn", kind: "approval" as const, approvalId: "private-approval", revision: 1 };
  const outbox = new TaskNotifications(options);
  try {
    expect(await outbox.preference()).toBe(false);
    await outbox.preference(true);
    await outbox.enqueue(task);
    await outbox.enqueue(task);
  } finally {
    await outbox.close();
  }
  const restarted = new TaskNotifications(options);
  try {
    await restarted.start();
    await vi.waitFor(() => expect(sent).toHaveLength(1));
    expect(sent[0]).not.toContain("private-");
    const url = new URL(JSON.parse(sent[0]!).url);
    expect(url.protocol).toBe("pi-ios:");
    const locator = url.pathname.split("/").at(-1)!;
    expect(await restarted.resolve(locator, settings.deviceId)).toMatchObject(task);
    expect(await restarted.resolve(locator, "another-phone")).toBeUndefined();
    active = false;
    await restarted.enqueue({ ...task, revision: 2 });
    await restarted.flush();
  } finally {
    await restarted.close();
  }
  expect(sent).toHaveLength(1);
  expect(await readFile(join(root, "meta", "task-notifications.json"), "utf8")).not.toContain("testDeviceKeyOnly");
}
