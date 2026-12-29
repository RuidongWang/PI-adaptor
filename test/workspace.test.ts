import { expect, it } from "vitest";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { projectFixture } from "./fixtures/host.js";
import { Workspace } from "../src/workspace/service.js";
import type { Invocation } from "../src/workspace/model.js";
import { emptyBoard, type Board } from "../src/workspace/state.js";
import { install, portable, preview } from "../src/workspace/templates.js";

it("keeps discussions private and revalidates repaired work before delivery", async () => {
  const { config, project } = await projectFixture("workspace-");
  const calls: Invocation[] = [];
  const text = (request: Invocation) => {
    switch (request.kind) {
      case "plan": return "Write result; confirm expected text";
      case "write": return calls.filter(x => x.kind === "write").length === 1 ? "A" : "B";
      case "test": case "review": return JSON.stringify({ checks: [{ pass: true, evidence: "Contains B" }] });
      default: return "answer";
    }
  };
  const deps = {
    dataDir: config.dataDir, project: async () => project, authorized: async () => true,
    notify: async () => {}, ask: async (request: Invocation) => {
      calls.push(request);
      return { text: text(request), tokens: 10 };
    }
  };
  let service = new Workspace(deps);
  service.start();
  const read = () => service.read("owner", "p");
  let board: Board = await read();
  const apply = async (action: string, fields = {}, key = crypto.randomUUID() as string, rev = board.revision) => {
    board = await service.apply("owner", { projectId: "p", expectedRevision: rev, key, action, ...fields });
  };
  const wait = async (status: string) => {
    await expect.poll(async () => (board = await read()).runs[0]?.status, { timeout: 4000 }).toBe(status);
    return board.runs[0]!;
  };
  const binding = { providerId: "provider", modelId: "model", baseUrl: "https://example.org" };
  try {
    await apply("topic", { name: "My assistant", botId: "qa" });
    const topicId = board.topics[0]!.id;
    await apply("send", { topicId, text: "personal material", ...binding });
    await expect.poll(async () => (board = await read()).topics[0]?.messages.length).toBe(2);
    await apply("topic", { name: "Group", teamId: "dev" });
    const group = board.topics[0]!.id;
    await apply("send", { topicId: group, botId: "qa", text: "public", ...binding });
    await expect.poll(async () => (board = await read()).topics[0]?.messages.length).toBe(2);
    expect(calls.at(-1)?.bot.id).toBe("qa");
    expect(JSON.stringify(calls.at(-1))).not.toContain("personal material");
    expect((await service.read("other", "p")).topics).toEqual([]);
    const draft = { teamId: "dev", goal: "Write B", criteria: ["contains:B"], path: "answer.txt", ...binding };
    await apply("draft", draft, "same", board.revision);
    const id = board.runs[0]!.id;
    await apply("draft", draft, "same", board.revision - 1);
    expect(board.runs).toHaveLength(1);
    await expect(apply("draft", { ...draft, goal: "other" }, "same")).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    await expect(apply("start", { id }, "stale", 0)).rejects.toMatchObject({ code: "CONFLICT" });
    await apply("start", { id });
    const ready = await wait("approval");
    const inbox = await service.request("owner", "workspace/inbox", {});
    expect(inbox).toMatchObject({ items: [{ id: ready.id, projectId: "p", status: "approval" }], truncated: false });
    expect(JSON.stringify(inbox)).not.toMatch(/"(?:artifact|goal|providerId|note|path|members|topicId)":/);
    expect(await service.request("another", "workspace/inbox", {})).toEqual({ items: [], truncated: false });
    expect(ready.artifact).toBe("B");
    expect(ready.repairs).toBe(1);
    expect(ready.steps.filter(s => s.kind === "test").map(s => s.passed)).toEqual([false, true]);
    expect(ready.steps.at(-1)?.kind).toBe("review");
    expect(ready.steps.at(-1)?.digest).toBe(ready.digest);
    await expect(readFile(join(project, draft.path))).rejects.toMatchObject({ code: "ENOENT" });
    await apply("edit", { id, maxRequests: 25 });
    expect(board.runs[0]?.status).toBe("approval");
    const moved = project + "-old";
    await rename(project, moved);
    await mkdir(project);
    await expect(apply("accept", { id, digest: ready.digest })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(readFile(join(project, draft.path))).rejects.toMatchObject({ code: "ENOENT" });
    board = await read();
    expect(board.runs[0]).toMatchObject({ status: "conflict", digest: "" });
    await rename(moved, project);
    await expect(apply("accept", { id, digest: ready.digest })).rejects.toMatchObject({ code: "CONFLICT" });
    await apply("resume", { id });
    const rechecked = await wait("approval");
    expect(rechecked.digest).not.toBe(ready.digest);
    expect(rechecked.attempt).toBe(ready.attempt + 1);
    expect(rechecked.steps.slice(-2).map(s => s.digest)).toEqual([rechecked.digest, rechecked.digest]);
    await apply("accept", { id, digest: rechecked.digest });
    expect(await readFile(join(project, draft.path), "utf8")).toBe("B");
    expect(board.runs[0]?.status).toBe("completed");
    await service.close();
    service = new Workspace(deps);
    service.start();
    board = await read();
    expect(board.runs[0]?.id).toBe(id);
    await apply("draft", draft);
    const next = board.runs[0]!.id;
    await apply("start", { id: next });
    const pending = await wait("approval");
    await writeFile(join(project, draft.path), "outside change");
    await expect(apply("accept", { id: next, digest: pending.digest })).rejects.toMatchObject({ code: "CONFLICT" });
    board = await read();
    expect(board.runs[0]).toMatchObject({ status: "conflict", digest: "" });
    await apply("edit", { id: next, goal: "Write C", criteria: ["contains:C"] });
    expect(board.runs[0]?.taskRevision).toBe(1);
    expect(board.runs[0]?.digest).toBeFalsy();
    await expect(apply("accept", { id: next, digest: pending.digest })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await readFile(join(project, draft.path), "utf8")).toBe("outside change");
  } finally { await service.close(); }
});

it("isolates parallel authors, freezes group memory and cancels a spent live grant", async () => {
  const { config, project } = await projectFixture("workspace-grants-");
  const calls: Invocation[] = [];
  let pending: AbortSignal | undefined;
  const service = new Workspace({
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    ask: async (request, signal) => {
      calls.push(request);
      if (request.kind === "plan" && JSON.stringify(request.data).includes("scheduled")) {
        pending = signal;
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(Error("aborted")), { once: true }));
      }
      const text = request.kind === "write" ? request.bot.id : request.kind === "merge" ? "merged" :
        request.kind === "plan" ? "plan" : JSON.stringify({ checks: [{ pass: true, evidence: "final text" }] });
      return { text, tokens: 10 };
    }
  });
  service.start();
  const read = () => service.read("owner", "project");
  const apply = async (action: string, params = {}) => service.apply("owner", {
    action, ...params, projectId: "project", key: crypto.randomUUID(), expectedRevision: (await read()).revision
  });
  const plan = { goal: "write", criteria: ["contains:merged"], teamId: "dev", parallel: true,
    providerId: "p", modelId: "m", baseUrl: "https://example.org" };
  try {
    const topicId = (await apply("topic", { name: "group", teamId: "dev" })).topics[0]!.id;
    await apply("memory", { text: "only original group", scope: "topic", target: topicId });
    const second = (await apply("bot", { name: "second", prompt: "independent" })).bots[0]!.id;
    await apply("team", { id: "dev", name: "four", coordinator: "dev", members: ["dev", "qa", "review", second] });
    await expect(apply("draft", { ...plan, topicId })).rejects.toMatchObject({ code: "CONFLICT" });
    const run = (await apply("draft", plan)).runs[0]!;
    await apply("start", { id: run.id });
    await expect.poll(async () => (await read()).runs[0]!.status).toBe("approval");
    expect(calls.map(q => q.kind)).toEqual(["plan", "write", "write", "merge", "test", "review"]);
    expect(calls[3]?.data).toMatchObject({ isolatedDrafts: ["dev", second] });
    expect(calls.slice(-2).every(q => (q.data as { artifact: string }).artifact === "merged")).toBe(true);
    expect(JSON.stringify(calls)).not.toContain("only original group");
    const now = Date.now();
    const id = (await apply("routine", { ...plan, goal: "scheduled", name: "alarm", intervalMinutes: 15, timeZone: "UTC", nextAt: now })).routines[0]!.id;
    await apply("delegate", { id, minutes: 1, count: 1 });
    await service.due(now);
    await expect.poll(() => !!pending).toBe(true);
    expect((await read()).delegations).toMatchObject([{ id, remaining: 0 }]);
    await expect(apply("edit", { id: (await read()).runs[0]!.id, maxRequests: 100 })).rejects.toMatchObject({ code: "CONFLICT" });
    await apply("revoke", { id });
    expect(pending?.aborted).toBe(true);
    expect((await read()).runs[0]!.status).toBe("paused");
    await apply("cancel", { id: (await read()).runs[0]!.id });
    await service.due(now + 2 * 900000);
    await service.due(now + 2 * 900000);
    const last = await read();
    expect(last.runs).toHaveLength(3);
    expect(last.runs[0]).toMatchObject({ status: "draft", requests: 0 });
    expect(last.delegations).toEqual([]);
  } finally { await service.close(); }
});

it("requires a new confirmation after a plan-only interruption", async () => {
  const { config, project } = await projectFixture("workspace-plan-");
  const calls: string[] = [];
  const service = new Workspace({
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    ask: async ({ kind }) => {
      calls.push(kind);
      if (calls.length === 1) throw Error("interrupted");
      return { text: "plan", tokens: 10 };
    }
  });
  service.start();
  const read = () => service.read("owner", "project");
  const apply = async (action: string, params: object) => service.apply("owner", {
    action, ...params, projectId: "project", key: crypto.randomUUID(), expectedRevision: (await read()).revision
  });
  try {
    const { id } = (await apply("draft", { goal: "proposal", teamId: "dev", criteria: ["contains:B"],
      providerId: "p", modelId: "m", baseUrl: "https://example.org" })).runs[0]!;
    await apply("plan", { id });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("paused");
    const resumed = await apply("resume", { id });
    expect(resumed.runs[0]?.status).toBe("planning");
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("planned");
    expect(calls).toEqual(["plan", "plan"]);
    expect((await read()).runs[0]?.requests).toBe(2);
  } finally { await service.close(); }
});

it("previews portable roles without granting capabilities or dropping required checks", () => {
  const board = emptyBoard("p");
  const manifest = JSON.parse(portable(board, "dev"));
  const parse = (data: unknown) => preview({ archive: Buffer.from(JSON.stringify(data)).toString("base64"), language: "zh" });
  const dev = manifest.bots[0];
  dev.permissionOverrides = { run_command: "always" };
  dev.model = "foreign-model";
  dev.skills = [{ folder: "summary" }];
  const result = parse(manifest);
  expect(result.warnings.some(w => w.includes("summary"))).toBe(true);
  expect(result.bots[0]?.modelId).toBe("");
  expect(result.bots[0]).not.toHaveProperty("permissionOverrides");
  install(board, result);
  expect(board.teams[0]?.members).toEqual(board.bots.slice(0, 3).map(b => b.id));
  expect(board.teams[0]?.coordinator).not.toBe("dev");
  expect(() => parse({ ...manifest, requiredTools: ["shell"] })).toThrow();
  dev.skills = [{ folder: "summary" }, { folder: "summary" }];
  expect(() => parse(manifest)).toThrow();
  dev.skills = [{ folder: "absent", required: true }];
  expect(() => parse(manifest)).toThrow();
  dev.skills = [];
  dev.skillText = "pibot-contract: mandatory";
  expect(() => parse(manifest)).toThrow();
});
