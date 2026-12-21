import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, it, vi } from "vitest";
import { hostFixture } from "./fixtures/extensions/host-fixture.js";
import { HostService } from "../src/server/host-service.js";
import { TaskNotifications } from "../src/server/task-notifications.js";
import { TurnEvidence } from "../src/server/turn-report.js";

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

it("requires consistent process status and fresh Vitest assertion evidence", async () => {
  async function verify(passed: boolean, exit: number, truncated = false) {
    const evidence = await TurnEvidence.begin();
    evidence.observe("tool.started", { itemId: "check", toolName: "bash", input: { command: "vitest run one.test.ts --reporter=json" } });
    const report = { success: passed, numTotalTests: 1, numPendingTests: 0, numPassedTests: Number(passed),
      numFailedTests: Number(!passed), testResults: [{ assertionResults: [{ status: passed ? "passed" : "failed" }] }] };
    evidence.observe("tool.completed", { itemId: "check", status: exit === 0 ? "completed" : "failed",
      result: { structuredContent: { output: JSON.stringify(report), exit_code: exit, truncated } } });
    return (await evidence.finish()).verification;
  }
  expect(await verify(true, 0)).toMatchObject({ status: "passed", passed: 1 });
  expect(await verify(false, 1)).toMatchObject({ status: "failed", failed: 1 });
  expect(await verify(true, 1)).toMatchObject({ status: "unconfirmed" });
  expect(await verify(false, 0)).toMatchObject({ status: "unconfirmed" });
  expect(await verify(true, 0, true)).toMatchObject({ status: "unconfirmed" });
});

it("backs off after a timeout and cancels retries on revocation", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-task-retry-"));
  const settings = { deviceId: "paired-phone", keyFile: join(root, "key") };
  const task = { sessionId: "session", turnId: "turn", kind: "completed" as const };
  let eligible = true;
  const send = vi.fn(async (_body: object) => { throw new Error("timeout"); });
  const outbox = new TaskNotifications({ dataDir: root, settings, eligible: async () => eligible, send });
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    await writeFile(settings.keyFile, "testDeviceKeyOnly", { mode: 0o600 });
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
  } finally { clock.mockRestore(); await outbox.close(); await rm(root, { recursive: true, force: true }); }
});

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

it("reports only in-window workspace changes and verified test results", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-task-review-"));
  const git = promisify(execFile);
  try {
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
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("deduplicates durable reminders and checks binding and expiry before delivery", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-task-bark-"));
  const sent: string[] = [];
  let active = true;
  const settings = { deviceId: "paired-phone", keyFile: join(root, "key") };
  const options = { dataDir: root, settings, eligible: async () => active, send: async (body: object) => { sent.push(JSON.stringify(body)); } };
  const task = { sessionId: "private-session", turnId: "private-turn", kind: "approval" as const, approvalId: "private-approval", revision: 1 };
  try {
    await writeFile(settings.keyFile, "testDeviceKeyOnly", { mode: 0o600 });
    const outbox = new TaskNotifications(options);
    expect(await outbox.preference()).toBe(false);
    await outbox.preference(true);
    await outbox.enqueue(task);
    await outbox.enqueue(task);
    await outbox.close();
    const restarted = new TaskNotifications(options);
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
    await restarted.close();
    expect(sent).toHaveLength(1);
    expect(await readFile(join(root, "meta", "task-notifications.json"), "utf8")).not.toContain("testDeviceKeyOnly");
  } finally { await rm(root, { recursive: true, force: true }); }
});
