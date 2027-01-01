import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { readFile, writeFile } from "node:fs/promises";
import { projectFixture, pairOwner } from "./fixtures/host.js";
import { persistedText } from "./fixtures/scenarios.js";
import { scriptedProvider } from "./fixtures/extensions/scripted-provider.js";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import { HostService } from "../src/server/host-service.js";
import { validateParams } from "../src/server/contract.js";
import { Workspace, type Dependencies } from "../src/workspace/service.js";
import { makeRoutine, nextFire, type RoutineResult } from "../src/workspace/routines.js";
import { emptyBoard, type Board } from "../src/workspace/state.js";
import { ProviderStore } from "../src/providers/store.js";
import { workspaceModel } from "../src/workspace/model.js";

const model = { providerId: "p", modelId: "m", baseUrl: "https://local.invalid" };
const solo = { ...model, dispatch: "direct", botId: "dev", name: "日报", goal: "摘要", timeZone: "Asia/Shanghai",
  intervalMinutes: 15, schedule: "interval", criteria: [], toolPolicy: "none", notifyOnResult: true };
const command = (projectId: string, expectedRevision: number, action: string, params: object) => {
  const message = { projectId, key: crypto.randomUUID(), expectedRevision, action, ...params };
  validateParams("workspace/apply", message);
  return message;
};
function executionGate() {
  let resolve!: () => void;
  const promise = new Promise<void>(release => { resolve = release; });
  return { promise, resolve };
}
async function setup(ask: Dependencies["ask"]) {
  const { config, project } = await projectFixture("solo-reports-");
  const alerts: RoutineResult[] = [];
  const service = new Workspace({ dataDir: config.dataDir, project: async () => project, authorized: async () => true,
    notify: async () => {}, notifyResult: async result => { alerts.push(result); }, ask });
  service.start();
  const read = () => service.read("owner", "project");
  const apply = async (action: string, fields: object) => service.apply("owner", command("project", (await read()).revision, action, fields));
  return { service, read, apply, alerts };
}

it("runs once without consuming the next timer tick, replays receipts and serializes overlapping attempts", async () => {
  const gate = executionGate();
  const scheduled = executionGate();
  const calls: Parameters<Dependencies["ask"]>[0][] = [];
  const { service, read, apply, alerts } = await setup(async request => {
    calls.push(request);
    const number = calls.length;
    if (number === 1) await gate.promise;
    if (number === 2) await scheduled.promise;
    return { text: "verified-" + number, tokens: 12 };
  });
  try {
    const nextAt = Date.now() + 120_000;
    const initial = await apply("routine", { ...solo, nextAt, maxRequests: 2, criteria: ["contains:verified"], toolPolicy: "read_only" });
    const routine = initial.routines[0]!;
    const id = routine.id;
    await apply("bot", { id: "dev", name: "new", prompt: "new role", modelId: "other" });
    const before = await read();
    const request = command("project", before.revision, "runRoutineNow", { id });
    const [one, repeated] = await Promise.all([service.apply("owner", request), service.apply("owner", request)]);
    const run = one.runs[0]!;
    expect(repeated.runs.map(item => item.id)).toEqual([run.id]);
    expect(one.routines).toEqual(before.routines);
    expect(run).toMatchObject({ routineId: id, manualRoutine: true, automatic: false, stage: "write", status: "running",
      maxRequests: 2, criteria: ["contains:verified"], topicId: routine.plan.topicId, members: routine.plan.members });
    await expect.poll(() => calls.length).toBe(1);
    expect(calls[0]).toMatchObject({ scheduledReport: true, kind: "write", toolPolicy: "read_only", modelId: "m", data: { goal: solo.goal } });
    await expect(apply("runRoutineNow", { id })).rejects.toMatchObject({ code: "SESSION_BUSY" });
    await service.due(nextAt);
    expect((await read()).routines).toEqual(before.routines);
    expect(calls).toHaveLength(1);
    gate.resolve();
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("completed");
    const manual = await service.apply("owner", request);
    expect(manual.routines).toEqual(before.routines);
    expect(manual.topics[0]?.messages).toMatchObject([{ manualRoutine: true, text: "verified-1", routineRunId: run.id }]);
    expect(alerts).toMatchObject([{ runId: run.id, topicId: routine.plan.topicId, failed: false }]);
    await service.due(nextAt + 10_000);
    await expect.poll(() => calls.length).toBe(2);
    await expect(apply("runRoutineNow", { id })).rejects.toMatchObject({ code: "SESSION_BUSY" });
    scheduled.resolve();
    await expect.poll(async () => (await read()).topics[0]?.messages.length).toBe(2);
    const after = await read();
    expect(after.runs).toHaveLength(2);
    expect(after.runs[0]?.automatic).toBe(true);
    expect(after.runs[0]?.manualRoutine).toBeUndefined();
    expect(after.routines[0]).toEqual({ ...routine, nextAt: nextAt + 900_000 });
    expect(after.topics[0]?.messages.map(m => m.text)).toEqual(["verified-1", "verified-2"]);
    expect(alerts).toHaveLength(2);
  } finally { gate.resolve(); scheduled.resolve(); await service.close(); }
});

it("runs once on a paused solo plan and preserves its schedule and mute setting after failure and success", async () => {
  let count = 0;
  const { service, read, apply, alerts } = await setup(async () => {
    if (++count === 1) throw new Error("fixture");
    return { text: "manual report", tokens: 4 };
  });
  try {
    const nextAt = Date.now() + 60_000;
    const id = (await apply("routine", { ...solo, schedule: "weekdays", nextAt })).routines[0]!.id;
    const before = await apply("routineSettings", { id, enabled: false, notifyOnResult: false });
    await apply("runRoutineNow", { id });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("failed");
    await apply("runRoutineNow", { id });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("completed");
    await service.due(nextAt + 10 * 86400_000);
    const after = await read();
    expect(after.routines).toEqual(before.routines);
    expect(after.runs.map(run => run.notifyOnResult)).toEqual([false, false]);
    expect(after.topics[0]?.messages).toMatchObject([{ routineFailed: true, manualRoutine: true },
      { manualRoutine: true, text: "manual report" }]);
    expect(alerts).toHaveLength(0);
    expect(count).toBe(2);
    await expect(apply("runRoutineNow", { id: "removed" })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(service.apply("owner", command("project", before.revision, "runRoutineNow", { id }))).rejects.toMatchObject({ code: "CONFLICT" });
  } finally { await service.close(); }
});

it("runs once for a team without borrowing a grant or blocking its scheduled draft while pending acceptance", async () => {
  const { service, read, apply } = await setup(async request => ({ tokens: 3,
    text: ["review", "test"].includes(request.kind) ? '{"pass":true,"summary":"passed"}' : "team report" }));
  try {
    const nextAt = Date.now() + 60_000;
    const id = (await apply("routine", { ...model, goal: "summarize", name: "team", teamId: "dev", timeZone: "UTC",
      nextAt, intervalMinutes: 15, toolPolicy: "none" })).routines[0]!.id;
    const before = await apply("delegate", { id, minutes: 60, count: 2 });
    await apply("runRoutineNow", { id });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
    const after = await read();
    expect(after.routines).toEqual(before.routines);
    expect(after.delegations).toEqual(before.delegations);
    expect(after.runs[0]).toMatchObject({ automatic: false, manualRoutine: true, requests: 4, artifact: "team report" });
    await service.due(nextAt);
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
    const timed = await read();
    expect(timed.delegations[0]?.remaining).toBe(1);
    expect(timed.runs).toHaveLength(2);
    expect(timed.runs[0]?.automatic).toBe(true);
    expect(timed.routines[0]?.nextAt).toBe(nextAt + 900_000);
    await apply("cancel", { id: timed.runs[0]!.id });
    await apply("revoke", { id });
    await service.due(nextAt + 900_000);
    expect((await read()).runs[0]).toMatchObject({ routineId: id, status: "draft", automatic: false });
  } finally { await service.close(); }
});

it("runs once with the calling device's credential and never replaces, exposes or restores the timer credential", async () => {
  const { config, project } = await projectFixture("routine-now-keys-");
  const providers = new ProviderStore(config.dataDir);
  const { id: providerId, baseUrl } = await providers.create({ name: "test", vendorKey: "test", type: "openai_compatible",
    protocol: "openai-completions", authKind: "api_key", apiKey: "temporary-test-key", baseUrl: "http://127.0.0.1:18651/v1",
    models: [{ id: "test", displayName: "test", contextWindow: 32000, maxTokens: 2048, thinkingLevels: [],
      defaultThinkingLevel: null, supportsImages: false }] });
  const timerKey = { providerId, baseUrl, apiKey: "routine-credential-fixture-timer" };
  const manualKey = { ...timerKey, apiKey: "routine-credential-fixture-manual" };
  const used: string[] = [];
  const deps: Dependencies = { dataDir: config.dataDir, providers, project: async () => project,
    authorized: async () => true, deviceAuthorized: async id => id !== "revoked", notify: async () => {},
    ask: async (_, __, credential) => { used.push(credential!.apiKey); return { text: "OK", tokens: 2 }; } };
  let service = new Workspace(deps);
  service.start();
  const read = () => service.read("host", "p");
  const apply = async (action: string, fields: object, device = "tablet") =>
    service.apply("host", command("p", (await read()).revision, action, fields), device);
  try {
    const nextAt = Date.now() + 90_000;
    const initial = await apply("routine", { ...solo, providerId, baseUrl, modelId: "test", nextAt, providerKeys: [timerKey] }, "phone");
    const id = initial.routines[0]!.id;
    await expect(apply("runRoutineNow", { id })).rejects.toMatchObject({ code: "PROVIDER_SECRET_MISSING" });
    await expect(apply("runRoutineNow", { id, providerKeys: [{ ...manualKey, baseUrl: "https://other.invalid" }] }))
      .rejects.toMatchObject({ code: "CONFLICT" });
    await expect(apply("runRoutineNow", { id, providerKeys: [manualKey] }, "revoked")).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(await read()).toEqual(initial);
    await apply("runRoutineNow", { id, providerKeys: [manualKey] });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("completed");
    await service.revokeRoutineDevice("tablet");
    expect((await read()).routines).toEqual(initial.routines);
    await service.due(nextAt);
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("completed");
    expect(used).toEqual([manualKey.apiKey, timerKey.apiKey]);
    await service.close();
    service = new Workspace(deps);
    service.start();
    const paused = await read();
    expect(paused.routines[0]).toMatchObject({ enabled: false, needsAuthorization: true });
    await apply("runRoutineNow", { id, providerKeys: [manualKey] });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("completed");
    expect((await read()).routines).toEqual(paused.routines);
    await service.due(nextAt + 900_000);
    expect(used).toEqual([manualKey.apiKey, timerKey.apiKey, manualKey.apiKey]);
    expect(await persistedText(config.dataDir)).not.toContain("routine-credential-fixture");
  } finally { await service.close(); }
});

it("keeps one-shot cancellation separate from the schedule and never retries a manual run on restart", async () => {
  const { config, project } = await projectFixture("routine-now-restart-");
  const calls: AbortSignal[] = [];
  const notices: RoutineResult[] = [];
  const deps: Dependencies = { dataDir: config.dataDir, project: async () => project, authorized: async () => true,
    notify: async () => {}, notifyResult: async result => { notices.push(result); }, ask: async (_, signal) => {
      calls.push(signal);
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { text: "late reply", tokens: 1 };
    } };
  let service = new Workspace(deps);
  service.start();
  const read = () => service.read("owner", "p");
  const apply = async (action: string, fields: object) => service.apply("owner", command("p", (await read()).revision, action, fields));
  try {
    const { routines } = await apply("routine", { ...solo, nextAt: Date.now() + 120_000 });
    const id = routines[0]!.id;
    const first = await apply("runRoutineNow", { id });
    await expect.poll(() => calls.length).toBe(1);
    await apply("cancel", { id: first.runs[0]!.id });
    expect(calls[0]?.aborted).toBe(true);
    expect((await read()).routines).toEqual(routines);
    const paused = await apply("routineSettings", { id, enabled: false });
    const request = command("p", paused.revision, "runRoutineNow", { id });
    await service.apply("owner", request);
    await expect.poll(() => calls.length).toBe(2);
    await service.close();
    service = new Workspace(deps);
    service.start();
    await service.recoverNotices();
    const recovered = await service.apply("owner", request);
    expect(recovered.routines).toEqual(paused.routines);
    expect(recovered.runs.map(r => r.status)).toEqual(["failed", "canceled"]);
    expect(recovered.topics[0]?.messages).toMatchObject([{ routineFailed: true, manualRoutine: true, text: expect.stringContaining("主机重启") }]);
    expect(calls).toHaveLength(2);
    expect(notices).toHaveLength(1);
    await apply("runRoutineNow", { id });
    await expect.poll(() => calls.length).toBe(3);
    const removed = await apply("remove", { id, target: "routine" });
    expect(calls[2]?.aborted).toBe(true);
    expect(removed.runs[0]?.status).toBe("canceled");
    expect(removed.routines).toEqual([]);
    expect(removed.topics[0]?.messages).toHaveLength(1);
  } finally { await service.close(); }
});

it("delivers one private message per occurrence, with independent muting, no approval gate and no overlap", async () => {
  let count = 0;
  const { service, read, apply, alerts } = await setup(async request => {
    expect(request.bot.id).toBe("dev");
    expect(request.kind).toBe("write");
    expect(request.data).not.toHaveProperty("messages");
    return { text: "report-" + ++count, tokens: 10 };
  });
  try {
    const nextAt = Date.now() + 60_000;
    const group = (await apply("topic", { name: "Group", teamId: "dev" })).topics[0]!;
    const wrong = (await apply("topic", { name: "QA", botId: "qa" })).topics[0]!;
    for (const target of [group, wrong]) {
      await expect(apply("routine", { ...solo, nextAt, topicId: target.id })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    const personal = (await apply("topic", { name: "我的私聊", botId: "dev" })).topics[0]!;
    const create = command("project", (await read()).revision, "routine", { ...solo, topicId: personal.id, nextAt });
    const { routines } = await service.apply("owner", create);
    const schedule = routines[0]!;
    expect(schedule.plan.members.map(bot => bot.id)).toEqual(["dev"]);
    expect((await service.apply("owner", create)).routines).toHaveLength(1);
    await expect(apply("remove", { target: "topic", id: personal.id })).rejects.toMatchObject({ code: "CONFLICT" });
    await service.due(nextAt - 1);
    expect(count).toBe(0);
    await Promise.all([service.due(nextAt), service.due(nextAt)]);
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("completed");
    const first = (await read()).runs[0]!;
    expect(first).toMatchObject({ requests: 1, automatic: true, resultTopicId: personal.id });
    expect(alerts).toMatchObject([{ topicId: personal.id, runId: first.id, failed: false }]);
    await apply("routineSettings", { id: schedule.id, notifyOnResult: false });
    await service.due(nextAt + 900_000 * 5);
    await expect.poll(async () => (await read()).topics[0]!.messages.length).toBe(2);
    const after = await read();
    expect(after.runs).toHaveLength(2);
    expect(after.topics[0]?.messages.map(m => m.text)).toEqual(["report-1", "report-2"]);
    expect(after.topics[0]?.messages[0]).toMatchObject({ author: "dev", routineRunId: first.id, routineName: "日报" });
    expect(after.topics.slice(1).every(t => !t.messages.length)).toBe(true);
    expect(after.routines[0]?.nextAt).toBe(nextAt + 900_000 * 6);
    expect(alerts).toHaveLength(1);
    const inbox = await service.request("owner", "workspace/inbox", {});
    expect(JSON.stringify(inbox)).not.toMatch(/report-|日报|摘要/);
    expect(inbox).toMatchObject({ items: [{ notifyOnResult: false, resultTopicId: personal.id }, { notifyOnResult: true }] });
    await apply("routineSettings", { id: schedule.id, enabled: false });
    await service.due(nextAt + 900_000 * 6);
    expect(count).toBe(2);
    await apply("routineSettings", { id: schedule.id, enabled: true });
    await service.due(nextAt + 900_000 * 7);
    await expect.poll(() => count).toBe(3);
  } finally { await service.close(); }
});

it("edits a saved routine in place without changing a running job, its private conversation or old receipts", async () => {
  const started: Parameters<Dependencies["ask"]>[0][] = [];
  const gate = executionGate();
  const { service, apply, read, alerts } = await setup(async request => {
    started.push(request);
    if (started.length === 1) await gate.promise;
    return { text: started.length === 1 ? "from old job" : "new verified", tokens: 7 };
  });
  try {
    const first = Date.now() + 60_000;
    const saved = (await apply("routine", { ...solo, nextAt: first, criteria: ["contains:old"], unlimitedRepairs: true })).routines[0]!;
    const id = saved.id, topicId = saved.plan.topicId;
    await service.due(first);
    await expect.poll(() => started.length).toBe(1);
    await apply("bot", { id: "dev", prompt: "different prompt", name: "Renamed", modelId: "changed" });
    const old = await read();
    const newTime = first + 2_000_000;
    const edit = command("project", old.revision, "editRoutine", { id, name: "周报", goal: "检查改动", criteria: ["contains:verified"],
      nextAt: newTime, schedule: "weekly", timeZone: "Europe/Paris", toolPolicy: "full_access", approvalMode: "ask",
      deliveryMode: "direct", maxRequests: 4, maxSeconds: 120, maxTokens: 12000, maxRepairs: 1, unlimitedRepairs: false });
    const updated = await service.apply("owner", edit);
    expect(updated.routines).toHaveLength(1);
    expect(updated.routines[0]).toMatchObject({ id, name: "周报", schedule: "weekly", intervalMinutes: 10080, nextAt: newTime,
      enabled: true, timeZone: "Europe/Paris", plan: { goal: "检查改动", topicId, members: saved.plan.members,
        maxRequests: 4, maxSeconds: 120, maxTokens: 12000, maxRepairs: 1, approvalMode: "ask", deliveryMode: "direct" } });
    expect(updated.routines[0]?.plan.unlimitedRepairs).toBeUndefined();
    expect(updated.runs).toEqual(old.runs);
    expect(updated.topics).toEqual(old.topics);
    expect((await service.apply("owner", edit)).revision).toBe(updated.revision);
    await expect(service.apply("owner", { ...edit, goal: "reused key" })).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(service.apply("owner", { ...edit, key: crypto.randomUUID() })).rejects.toMatchObject({ code: "CONFLICT" });
    gate.resolve();
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("completed");
    await service.due(first + 900_000);
    expect(started).toHaveLength(1);
    await Promise.all([service.due(newTime), service.due(newTime)]);
    await expect.poll(async () => (await read()).topics[0]?.messages.length).toBe(2);
    const final = await read();
    expect(final.topics).toHaveLength(1);
    expect(final.topics[0]?.messages.map(m => [m.routineName, m.text])).toEqual([["日报", "from old job"], ["周报", "new verified"]]);
    expect(started[0]).toMatchObject({ toolPolicy: "none", modelId: "m", data: { goal: "摘要", timeZone: "Asia/Shanghai" } });
    expect(started[1]).toMatchObject({ toolPolicy: "full_access", modelId: "m", data: { goal: "检查改动", criteria: ["contains:verified"], timeZone: "Europe/Paris" } });
    expect(alerts).toHaveLength(2);
    const patched = await apply("editRoutine", { id, criteria: [], notifyOnResult: false, toolPolicy: "coding", approvalMode: "auto", deliveryMode: "proposal" });
    expect(patched.routines[0]).toMatchObject({ id, nextAt: final.routines[0]!.nextAt, notifyOnResult: false,
      plan: { goal: "检查改动", criteria: [], toolPolicy: "coding", approvalMode: "auto", deliveryMode: "proposal" } });
    expect(patched.runs).toEqual(final.runs);
    expect(patched.topics).toEqual(final.topics);
  } finally { gate.resolve(); await service.close(); }
});

it("persists new weekday timing, permissions and acceptance checks over restart and rejects an invalid result", async () => {
  const { config, project } = await projectFixture("routine-edit-restart-");
  const ask = vi.fn(async () => ({ text: "summary with no evidence", tokens: 4 }));
  const deps: Dependencies = { dataDir: config.dataDir, project: async () => project, authorized: async () => true,
    notify: async () => {}, ask };
  let service = new Workspace(deps);
  service.start();
  const read = () => service.read("owner", "project");
  const apply = async (action: string, fields: object) => service.apply("owner", command("project", (await read()).revision, action, fields));
  try {
    const first = Date.now() + 60_000;
    const saturday = new Date(first + 86400000);
    saturday.setUTCHours(9, 15, 0, 0);
    saturday.setUTCDate(saturday.getUTCDate() + (6 - saturday.getUTCDay() + 7) % 7);
    const monday = saturday.getTime() + 2 * 86400000;
    const { id } = (await apply("routine", { ...solo, nextAt: first })).routines[0]!;
    const changed = (await apply("editRoutine", { id, nextAt: saturday.getTime(), schedule: "weekdays", timeZone: "UTC",
      goal: "updated", criteria: ["contains:verified"], maxRepairs: 0, toolPolicy: "coding", deliveryMode: "proposal" })).routines[0]!;
    expect(changed.nextAt).toBe(monday);
    await service.close();
    service = new Workspace(deps);
    service.start();
    expect((await read()).routines).toEqual([changed]);
    await service.due(monday - 1);
    expect(ask).not.toHaveBeenCalled();
    await service.due(monday);
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("failed");
    const final = await read();
    expect(ask).toHaveBeenCalledOnce();
    expect(ask).toHaveBeenCalledWith(expect.objectContaining({ toolPolicy: "coding", deliveryMode: "proposal",
      allowedTools: ["read", "grep", "find", "ls"], data: expect.objectContaining({ goal: "updated", criteria: ["contains:verified"] }) }),
      expect.anything(), undefined, "owner");
    expect(final.runs[0]?.steps[0]?.passed).toBe(false);
    expect(final.topics[0]?.messages).toMatchObject([{ routineFailed: true }]);
    expect(final.routines[0]?.nextAt).toBe(monday + 86400000);
  } finally { await service.close(); }
});

it("preserves paused routine state and rejects invalid edits without committing any other field", async () => {
  const { service, apply, read } = await setup(async () => ({ text: "unused", tokens: 1 }));
  try {
    const nextAt = Date.now() + 90_000;
    const { id } = (await apply("routine", { ...solo, nextAt, schedule: "daily" })).routines[0]!;
    const before = await apply("routineSettings", { id, enabled: false });
    for (const invalid of [{ nextAt: Date.now() - 1 }, { goal: "  " }, { criteria: ["same", "same"] },
      { maxSeconds: 1 }, { maxTokens: 1 }, { timeZone: "Not/AZone" }, { intervalMinutes: 30 }]) {
      await expect(apply("editRoutine", { id, name: "discard", ...invalid })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    expect(await read()).toEqual(before);
    const after = await apply("editRoutine", { id, nextAt: nextAt + 90_000, schedule: "interval", intervalMinutes: 45,
      toolPolicy: "full_access", goal: "next", notifyOnResult: false });
    expect(after.routines[0]).toMatchObject({ id, enabled: false, schedule: "interval", intervalMinutes: 45, notifyOnResult: false });
    expect(after.routines[0]).not.toHaveProperty("localMinute");
    await service.due(nextAt + 120_000);
    expect((await read()).runs).toEqual([]);
  } finally { await service.close(); }
});

it("resumes edited paused schedules in the future and never creates a backdated run", async () => {
  const { service, apply, read } = await setup(async () => ({ text: "skip", tokens: 1 }));
  try {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const team = { ...model, teamId: "dev", name: "group", goal: "pending", intervalMinutes: 60, timeZone: "UTC" };
    const one = (await apply("routine", { ...solo, nextAt: now + 60_000 })).routines[0]!;
    const two = (await apply("routine", { ...team, nextAt: now + 60_000 })).routines[0]!;
    await apply("routineSettings", { id: one.id, enabled: false });
    await apply("toggle", { id: two.id });
    for (const { id } of [one, two]) {
      await apply("editRoutine", { id, intervalMinutes: 45, nextAt: now + 180_000, goal: "revised" });
    }
    const later = now + 180_000 + 3 * 45 * 60_000;
    clock.mockReturnValue(later);
    await apply("routineSettings", { id: one.id, enabled: true });
    await apply("toggle", { id: two.id });
    await service.due(later);
    const board = await read();
    expect(board.runs).toHaveLength(0);
    expect(board.routines.every(r => r.enabled && r.nextAt === later + 45 * 60_000 && r.plan.goal === "revised")).toBe(true);
  } finally { vi.restoreAllMocks(); await service.close(); }
});

it("releases unused team grants after editing and lets the in-flight delegation finish on the original plan", async () => {
  const gate = executionGate();
  let calls = 0;
  const { service, apply, read } = await setup(async ({ kind }) => {
    if (!calls++) await gate.promise;
    return { text: kind === "test" || kind === "review" ? '{"pass":true,"summary":"done"}' : "old", tokens: 1 };
  });
  try {
    const nextAt = Date.now() + 120_000;
    const { id } = (await apply("routine", { ...model, name: "team", goal: "old", teamId: "dev", toolPolicy: "none",
      timeZone: "Asia/Shanghai", nextAt, intervalMinutes: 15 })).routines[0]!;
    await apply("delegate", { id, count: 3, minutes: 60 });
    await service.due(nextAt);
    await expect.poll(() => calls).toBe(1);
    const edited = await apply("editRoutine", { id, goal: "new", toolPolicy: "full_access", schedule: "weekdays", nextAt: nextAt + 900_000 });
    expect(edited.delegations).toMatchObject([{ id, remaining: 0 }]);
    expect(edited.runs[0]).toMatchObject({ goal: "old", toolPolicy: "none", status: "running" });
    gate.resolve();
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
    const finished = await read();
    expect(finished.delegations).toEqual([]);
    await apply("cancel", { id: finished.runs[0]!.id });
    await apply("delegate", { id, count: 1, minutes: 60 });
    const saved = await apply("editRoutine", { id, goal: "final", criteria: ["contains:report"], approvalMode: "ask" });
    expect(saved.delegations).toEqual([]);
    await service.due(saved.routines[0]!.nextAt);
    expect((await read()).runs[0]).toMatchObject({ routineId: id, status: "draft", goal: "final", criteria: ["contains:report"], toolPolicy: "full_access" });
    expect(calls).toBe(4);
    await expect(apply("editRoutine", { id, notifyOnResult: true })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  } finally { gate.resolve(); await service.close(); }
});

it("coalesces long runs, posts a failure once, recovers next time and suppresses late answers after disable", async () => {
  let calls = 0;
  let release: (() => void) | undefined;
  const { service, read, apply, alerts } = await setup(async (_, signal) => {
    calls++;
    if (calls === 1) throw new Error("not for the notification");
    await new Promise<void>(resolve => { release = resolve; signal.addEventListener("abort", () => resolve(), { once: true }); });
    return { text: "result", tokens: 5 };
  });
  try {
    const nextAt = Date.now() + 60_000;
    const routine = (await apply("routine", { ...solo, nextAt })).routines[0]!;
    await service.due(nextAt);
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("failed");
    expect((await read()).topics[0]?.messages[0]?.routineFailed).toBe(true);
    expect(alerts).toMatchObject([{ failed: true }]);
    await service.due(nextAt + 900_000);
    await expect.poll(() => calls).toBe(2);
    await service.due(nextAt + 1_800_000);
    expect(calls).toBe(2);
    release!();
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("completed");
    await service.due(nextAt + 2_700_000);
    await expect.poll(() => calls).toBe(3);
    await apply("routineSettings", { id: routine.id, enabled: false });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect((await read()).runs[0]?.status).toBe("canceled");
    expect((await read()).topics[0]?.messages).toHaveLength(2);
    expect(alerts).toHaveLength(2);
  } finally { release?.(); await service.close(); }
});

it("keeps daily and weekday local clock times across daylight saving and weekends", () => {
  const make = (schedule: string, iso: string) => {
    const nextAt = Date.parse(iso);
    return makeRoutine(emptyBoard("p"), { ...solo, timeZone: "America/New_York", schedule, nextAt }, "d", nextAt - 1);
  };
  const fri = make("weekdays", "2026-03-06T14:00:00Z");
  expect(nextFire(fri, fri.nextAt)).toBe(Date.parse("2026-03-09T13:00:00Z"));
  const sat = make("weekdays", "2026-03-07T14:00:00Z");
  expect(sat.nextAt).toBe(Date.parse("2026-03-09T13:00:00Z"));
  const daily = make("daily", "2026-03-07T07:30:00Z");
  daily.nextAt = nextFire(daily, daily.nextAt);
  expect(daily.nextAt).toBe(Date.parse("2026-03-08T07:30:00Z"));
  expect(nextFire(daily, daily.nextAt)).toBe(Date.parse("2026-03-09T06:30:00Z"));
  const weekly = make("weekly", "2026-10-25T13:00:00Z");
  expect(nextFire(weekly, weekly.nextAt)).toBe(Date.parse("2026-11-01T14:00:00Z"));
});

it("reports an interrupted occurrence once, protects a shared bot and resumes only at the next scheduled time", async () => {
  const { project, config } = await projectFixture("solo-interrupted-");
  const notices: RoutineResult[] = [];
  let calls = 0;
  const deps: Dependencies = { dataDir: config.dataDir, project: async () => project, authorized: async () => true,
    notify: async () => {}, notifyResult: async result => { notices.push(result); },
    ask: async (_, signal) => {
      if (++calls === 1) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { text: "report-" + calls, tokens: 8 };
    } };
  let service = new Workspace(deps);
  const read = (id = "project") => service.read("owner", id);
  const apply = async (id: string, action: string, fields: object) => service.apply("owner", command(id, (await read(id)).revision, action, fields));
  const restart = async () => {
    await service.close();
    service = new Workspace(deps);
    service.start();
    await service.recoverNotices();
  };
  service.start();
  try {
    const nextAt = Date.now() + 60_000;
    const botId = (await apply("", "bot", { name: "Reporter", prompt: "Summarize" })).bots[0]!.id;
    const plan = (await apply("project", "routine", { ...solo, botId, nextAt })).routines[0]!;
    await expect(apply("", "remove", { id: botId, target: "bot" })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(apply("other", "remove", { id: botId, target: "bot" })).rejects.toMatchObject({ code: "CONFLICT" });
    await service.due(nextAt);
    await expect.poll(() => calls).toBe(1);
    await restart();
    await restart();
    await service.due(nextAt + 10_000);
    const interrupted = await read();
    expect(calls).toBe(1);
    expect(interrupted.runs[0]?.status).toBe("failed");
    expect(interrupted.topics[0]?.messages.map(m => m.text)).toEqual([expect.stringContaining("主机重启")]);
    expect(notices).toMatchObject([{ failed: true, topicId: plan.plan.topicId }]);
    await service.due(nextAt + 900_000);
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("completed");
    expect((await read()).topics[0]?.messages.at(-1)?.text).toBe("report-2");
    expect(notices).toHaveLength(2);
    await apply("project", "remove", { target: "routine", id: plan.id });
    await apply("", "remove", { target: "bot", id: botId });
    expect((await read()).bots.some(b => b.id === botId)).toBe(false);
  } finally { await service.close(); }
});

it("runs a scheduled full-access tool once in a disposable directory and reports its verified outcome", async () => {
  const { project, config, root } = await projectFixture("solo-tool-");
  const receipt = join(root, "scheduled-receipt.txt");
  const server = await scriptedProvider(null, { usage: true, replies: [
    { name: "write", arguments: JSON.stringify({ path: receipt, content: "from-schedule" }) }, "写入已完成"
  ] });
  const providers = new ProviderStore(config.dataDir);
  const { id, baseUrl } = await providers.create({ name: "test", vendorKey: "test", type: "openai_compatible",
    protocol: "openai-completions", authKind: "none", baseUrl: server.baseUrl,
    models: [{ id: "test", displayName: "test", contextWindow: 32000, maxTokens: 2048, thinkingLevels: [],
      defaultThinkingLevel: null, supportsImages: false }] });
  const events: string[] = [];
  const service = new Workspace({ dataDir: config.dataDir, providers, privateRoots: [config.dataDir],
    project: async () => project, authorized: async () => true, notify: async () => {},
    emitEvent: async kind => { events.push(kind); },
    ask: workspaceModel(providers, [], undefined, undefined, { agentDir: config.agentDir }) });
  service.start();
  const read = () => service.read("owner", "project");
  try {
    const nextAt = Date.now() + 60_000;
    await service.apply("owner", command("project", (await read()).revision, "routine", {
      ...solo, goal: "写入测试文件并汇报结果", providerId: id, baseUrl, modelId: "test", nextAt,
      toolPolicy: "full_access", approvalMode: "ask", deliveryMode: "direct"
    }));
    await service.due(nextAt);
    await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 15_000 }).toBe("completed");
    const board = await read();
    expect(await readFile(receipt, "utf8")).toBe("from-schedule");
    expect(events).not.toContain("workspace.approval.requested");
    expect(board.runs[0]?.steps[0]?.tools).toMatchObject([{ name: "write", status: "completed" }]);
    expect(board.topics[0]?.messages.map(m => m.text)).toEqual(["写入已完成"]);
    expect(server.requests()).toBe(2);
  } finally { await service.close(); await server.close(); }
}, 22_000);

it("pauses and sends one private failure without spending when the configured model is removed", async () => {
  const { project, config } = await projectFixture("solo-provider-");
  const providers = new ProviderStore(config.dataDir);
  const { id, baseUrl } = await providers.create({ name: "test", vendorKey: "test", type: "openai_compatible",
    protocol: "openai-completions", authKind: "none", baseUrl: "http://127.0.0.1:18651/v1",
    models: [{ id: "test", displayName: "test", contextWindow: 32000, maxTokens: 2048, thinkingLevels: [],
      defaultThinkingLevel: null, supportsImages: false }] });
  const ask = vi.fn(async () => ({ text: "unexpected", tokens: 1 }));
  const notice = vi.fn(async (_: RoutineResult) => {});
  const service = new Workspace({ dataDir: config.dataDir, providers, project: async () => project,
    authorized: async () => true, notify: async () => {}, notifyResult: notice, ask });
  service.start();
  try {
    const nextAt = Date.now() + 60_000;
    await service.apply("owner", command("p", 0, "routine", { ...solo, providerId: id, baseUrl, modelId: "test", nextAt }));
    await providers.delete(id);
    await service.due(nextAt);
    await service.due(nextAt + 900_000);
    const board = await service.read("owner", "p");
    expect(ask).not.toHaveBeenCalled();
    expect(notice).toHaveBeenCalledOnce();
    expect(board.routines[0]?.enabled).toBe(false);
    expect(board.runs).toMatchObject([{ status: "failed", requests: 0, tokens: 0 }]);
    expect(board.topics[0]?.messages).toMatchObject([{ routineFailed: true, text: expect.stringContaining("计划已暂停") }]);
  } finally { await service.close(); }
});

it("holds only the pinned credential in memory, requires reauthorization after restart and respects device revocation", async () => {
  const { project, config } = await projectFixture("solo-secret-");
  const providers = new ProviderStore(config.dataDir);
  const { id, baseUrl } = await providers.create({ name: "test", vendorKey: "test", type: "openai_compatible",
    protocol: "openai-completions", authKind: "api_key", apiKey: "test-once-only", baseUrl: "http://127.0.0.1:18651/v1",
    models: [{ id: "test", displayName: "test", contextWindow: 32000, maxTokens: 2048, thinkingLevels: [],
      defaultThinkingLevel: null, supportsImages: false }] });
  const key = { providerId: id, baseUrl, apiKey: "fixture-transient-credential-only" };
  const used: string[] = [];
  const deps: Dependencies = { dataDir: config.dataDir, providers, project: async () => project, authorized: async () => true,
    notify: async () => {}, ask: async (_, __, credential) => { used.push(credential!.apiKey); return { text: "ok", tokens: 2 }; } };
  let service = new Workspace(deps);
  service.start();
  const read = () => service.read("host", "p");
  const apply = async (action: string, fields: object) => service.apply("host", command("p", (await read()).revision, action, fields), "device");
  try {
    await apply("bot", { id: "dev", providerId: id, baseUrl, modelId: "test" });
    const nextAt = Date.now() + 120000;
    await expect(apply("routine", { ...solo, nextAt })).rejects.toMatchObject({ code: "PROVIDER_SECRET_MISSING" });
    const routine = (await apply("routine", { ...solo, nextAt, providerKeys: [key] })).routines[0]!;
    expect(JSON.stringify(routine)).not.toContain(key.apiKey);
    expect(routine).not.toHaveProperty("authorizedBy");
    await service.due(nextAt);
    await expect.poll(() => used).toEqual([key.apiKey]);
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("completed");
    await service.close();
    expect(await persistedText(config.dataDir)).not.toContain(key.apiKey);
    service = new Workspace(deps);
    service.start();
    expect((await read()).routines[0]).toMatchObject({ enabled: false, needsAuthorization: true });
    await service.due(nextAt + 900000);
    expect(used).toHaveLength(1);
    await apply("routineSettings", { id: routine.id, enabled: true, providerKeys: [key] });
    await service.due(nextAt + 900000);
    await expect.poll(() => used.length).toBe(2);
    await service.revokeRoutineDevice("device");
    expect((await read()).routines[0]?.enabled).toBe(false);
  } finally { await service.close(); }
});

it("binds active edits to the editing device and keeps old credentials scoped to their original occurrence", async () => {
  const { project, config } = await projectFixture("solo-edit-owner-");
  const providers = new ProviderStore(config.dataDir);
  const { id: providerId, baseUrl } = await providers.create({ name: "test", vendorKey: "test", type: "openai_compatible",
    protocol: "openai-completions", authKind: "api_key", apiKey: "fixture-initial", baseUrl: "http://127.0.0.1:18651/v1",
    models: [{ id: "test", displayName: "test", contextWindow: 32000, maxTokens: 2048, thinkingLevels: [],
      defaultThinkingLevel: null, supportsImages: false }] });
  const phone = { providerId, baseUrl, apiKey: "credential-fixture-phone" };
  const tablet = { providerId, baseUrl, apiKey: "credential-fixture-tablet" };
  const used: string[] = [];
  const deps: Dependencies = { dataDir: config.dataDir, providers, project: async () => project, authorized: async () => true,
    notify: async () => {}, ask: async (_, signal, credential) => {
      used.push(credential!.apiKey);
      if (used.length === 1) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      return { text: "report", tokens: 5 };
    } };
  let service = new Workspace(deps);
  service.start();
  const read = () => service.read("host", "p");
  const apply = async (action: string, fields: object, device: string) =>
    service.apply("host", command("p", (await read()).revision, action, fields), device);
  try {
    const nextAt = Date.now() + 60_000;
    const routine = (await apply("routine", { ...solo, providerId, baseUrl, modelId: "test", providerKeys: [phone], nextAt }, "phone")).routines[0]!;
    const id = routine.id;
    await service.due(nextAt);
    await expect.poll(() => used.length).toBe(1);
    const edit = { id, goal: "revised", toolPolicy: "full_access" };
    await expect(apply("editRoutine", edit, "tablet")).rejects.toMatchObject({ code: "PROVIDER_SECRET_MISSING" });
    await expect(apply("editRoutine", { ...edit, providerKeys: [{ ...tablet, providerId: "unrelated" }] }, "tablet"))
      .rejects.toMatchObject({ code: "CONFLICT" });
    expect((await read()).routines[0]?.plan.goal).toBe(solo.goal);
    const after = await apply("editRoutine", { ...edit, providerKeys: [tablet] }, "tablet");
    expect(JSON.stringify(after)).not.toMatch(/credential-fixture|authorizedBy/);
    expect(after.runs[0]?.status).toBe("running");
    await service.revokeRoutineDevice("phone");
    expect((await read()).runs[0]?.status).toBe("canceled");
    expect((await read()).routines[0]?.enabled).toBe(true);
    await service.due(nextAt + 900_000);
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("completed");
    expect(used).toEqual([phone.apiKey, tablet.apiKey]);
    await service.close();
    expect(await persistedText(config.dataDir)).not.toContain("credential-fixture");
    service = new Workspace(deps);
    service.start();
    const paused = await apply("editRoutine", { id, goal: "updated while paused", toolPolicy: "read_only" }, "phone");
    expect(paused.routines[0]).toMatchObject({ id, enabled: false, needsAuthorization: true,
      plan: { goal: "updated while paused", toolPolicy: "read_only" } });
    expect(paused.runs[0]?.goal).toBe("revised");
    await service.due(nextAt + 1800_000);
    expect(used.length).toBe(2);
  } finally { await service.close(); }
});

it("recovers missed Bark reminders exactly once across restarts, protects content, checks the bound device and honors mute", async () => {
  const { config, project, root } = await projectFixture("solo-notify-");
  const initial = new HostService({ ...config, projectRoot: project }, new DeterministicAgentDriver());
  await initial.init();
  const auth = await pairOwner(initial);
  const other = await pairOwner(initial);
  await initial.shutdown();
  const settings = { deviceId: auth.device.deviceId, keyFile: join(root, "test-key") };
  await writeFile(settings.keyFile, "fixtureKeyOnly", { mode: 0o600 });
  const modelServer = await scriptedProvider(null, { replies: ["first private content", "second private content", "muted content"], usage: true });
  const makeHost = () => new HostService({ ...config, projectRoot: project, taskNotifications: settings }, new DeterministicAgentDriver());
  let host = makeHost();
  const restart = async () => {
    await host.shutdown();
    host = makeHost();
    await host.init();
    await host["delivery"]["reminders"]?.flush();
  };
  const notices: Array<{ id: string; url: string; body: string }> = [];
  vi.stubGlobal("fetch", async (_url: string, params: { body: string }) => {
    notices.push(JSON.parse(params.body));
    return Response.json({ code: 200 });
  });
  try {
    await host.init();
    await host.handle("task/notifications", { enabled: true }, auth);
    const { id: projectId } = await host.meta.registerProject(project, "project");
    const { id, baseUrl } = await host.providers.create({ name: "test", vendorKey: "test", type: "openai_compatible",
      protocol: "openai-completions", authKind: "none", baseUrl: modelServer.baseUrl,
      models: [{ id: "test", displayName: "test", contextWindow: 32000, maxTokens: 2048, thinkingLevels: [],
        defaultThinkingLevel: null, supportsImages: false }] });
    const read = async () => await host.handle("workspace/read", { projectId }, auth) as Board;
    const apply = async (action: string, fields: object) => host.handle("workspace/apply",
      command(projectId, (await read()).revision, action, fields), auth);
    const nextAt = Date.now() + 60_000;
    await apply("routine", { ...solo, providerId: id, modelId: "test", baseUrl, nextAt });
    // Simulate a crash after saving the chat message but before entering the delivery queue.
    const missed = vi.spyOn(host["delivery"], "notifyResult").mockRejectedValueOnce(new Error("queue unavailable"));
    await host["workspace"].due(nextAt);
    await expect.poll(() => missed.mock.calls.length, { timeout: 10000 }).toBe(1);
    expect(notices).toHaveLength(0);
    await restart();
    expect(notices).toHaveLength(1);
    const board = await read();
    const run = board.runs[0]!;
    expect(board.topics[0]?.messages[0]?.text).toBe("first private content");
    const locator = notices[0]!.id;
    expect(notices[0]!.url).toContain(locator);
    expect(JSON.stringify(notices)).not.toMatch(/private content|日报|摘要/);
    expect(JSON.stringify(notices)).not.toContain(projectId);
    expect(JSON.stringify(notices)).not.toContain(run.topicId);
    await expect(host.handle("task/resolve", { locator }, auth)).resolves.toEqual({ workspace: { projectId, runId: run.id, topicId: run.topicId } });
    await expect(host.handle("task/resolve", { locator }, other)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Now lose only the acknowledgment. The durable Bark entry must not be sent again.
    const send = host["delivery"].notifyResult.bind(host["delivery"]);
    vi.spyOn(host["delivery"], "notifyResult").mockImplementationOnce(async result => {
      await send(result);
      throw new Error("ack lost");
    });
    await host["workspace"].due(nextAt + 900_000);
    await expect.poll(() => notices.length, { timeout: 10000 }).toBe(2);
    await restart();
    expect(notices).toHaveLength(2);
    expect(modelServer.requests()).toBe(2);
    expect((await read()).topics[0]?.messages).toHaveLength(2);
    await apply("routineSettings", { id: board.routines[0]!.id, notifyOnResult: false });
    await host["workspace"].due(nextAt + 1_800_000);
    await expect.poll(async () => (await read()).topics[0]?.messages.length, { timeout: 10000 }).toBe(3);
    await host["delivery"]["reminders"]?.flush();
    expect(notices).toHaveLength(2);
    expect(modelServer.requests()).toBe(3);
    await host.handle("connection/revoke", { deviceId: auth.device.deviceId }, other);
    await expect(host.handle("task/resolve", { locator }, auth)).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally {
    await host.shutdown();
    await modelServer.close();
    vi.unstubAllGlobals();
  }
}, 36_000);

it("archives only old scheduled replies and pages them within their private chat across restarts", async () => {
  const { project, config } = await projectFixture("solo-archive-");
  let n = 0;
  const deps: Dependencies = { dataDir: config.dataDir, project: async () => project, authorized: async () => true,
    notify: async () => {}, ask: async () => ({ text: "report" + ++n + "_" + "a".repeat(42_000), tokens: 10 }) };
  let service = new Workspace(deps);
  service.start();
  const read = () => service.read("owner", "p");
  const apply = async (action: string, fields: object) => service.apply("owner", command("p", (await read()).revision, action, fields));
  const request = async (fields: object) => {
    const params = { projectId: "p", ...fields };
    validateParams("workspace/results", params);
    return service.request("owner", "workspace/results", params) as Promise<{ messages: Board["topics"][number]["messages"]; run?: Board["runs"][number] }>;
  };
  try {
    const nextAt = Date.now() + 60000;
    const routine = (await apply("routine", { ...solo, nextAt })).routines[0]!;
    const topicId = routine.plan.topicId;
    let oldest = "";
    for (let i = 0; i < 16; i++) {
      await service.due(nextAt + i * 900_000);
      await expect.poll(async () => (await read()).runs[0]?.status, { interval: 10 }).toBe("completed");
      if (!i) oldest = (await read()).runs[0]!.id;
    }
    expect(n).toBe(16);
    await service.close();
    service = new Workspace(deps);
    service.start();
    const board = await read();
    expect(board.routines[0]?.enabled).toBe(true);
    const topic = board.topics[0]!;
    expect(topic.archivedResultCount).toBeGreaterThan(0);
    const messages = [...topic.messages];
    let before = topic.archivedResultCount!;
    while (before > 0) {
      const page = await request({ topicId, before });
      expect(page.messages.length).toBeGreaterThan(0);
      expect(page.messages.length).toBeLessThanOrEqual(10);
      messages.unshift(...page.messages);
      before -= page.messages.length;
    }
    expect(messages.map(m => m.text.split("_")[0])).toEqual(Array.from({ length: 16 }, (_, i) => "report" + (i + 1)));
    expect((await request({ runId: oldest })).run?.artifact).toBe(messages[0]!.text);
    expect(await service.canOpenResult("owner", "p", oldest, topicId)).toBe(true);
    await expect(service.request("owner", "workspace/results", { projectId: "other", runId: oldest })).rejects.toMatchObject({ code: "NOT_FOUND" });
    await apply("remove", { target: "routine", id: routine.id });
    await apply("remove", { target: "topic", id: topicId });
    await expect(request({ runId: oldest })).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally { await service.close(); }
});
