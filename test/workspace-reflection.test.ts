import { expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { projectFixture } from "./fixtures/host.js";
import { Workspace, type Dependencies } from "../src/workspace/service.js";
import type { Invocation } from "../src/workspace/model.js";

it("reviews history only while idle and authorized, learns by consent and rechecks a separate improvement", async () => {
  const { config, project } = await projectFixture("workspace-reflection-");
  const calls: Invocation[] = [];
  let busy = false, hold = false, signal: AbortSignal | undefined;
  const suggestion = { analysis: "Add a source", lesson: "Always check the source", revision: "B improved" };
  const deps: Dependencies = {
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    hostBusy: () => busy, ask: async (request, token, key) => {
      calls.push(request);
      if (request.kind === "reflect") {
        signal = token;
        if (key?.apiKey !== "private-review-key") throw Error("authorization missing");
        if (hold) await new Promise<void>(resolve => token.addEventListener("abort", () => resolve(), { once: true }));
        return { text: JSON.stringify(suggestion), tokens: 120 };
      }
      const data = request.data as { previousDraft?: string };
      return { text: request.kind === "plan" ? "write" : data.previousDraft || "B", tokens: 20 };
    }
  };
  let service = new Workspace(deps);
  service.start();
  const read = () => service.read("owner", "p");
  const apply = async (action: string, fields: object) => service.apply("owner", {
    projectId: "p", action, ...fields, expectedRevision: (await read()).revision, key: crypto.randomUUID()
  });
  const binding = { providerId: "provider", modelId: "m", baseUrl: "https://local.invalid" };
  const grant = { ...binding, modelId: "reviewer", enabled: true, minutes: 60, intervalMinutes: 5, count: 2,
    maxTokens: 64000, apiKey: "private-review-key", providerBinding: binding };
  const task = { ...binding, goal: "make B", criteria: ["contains:B"], dispatch: "direct", botId: "dev" };
  const reviews = () => calls.filter(r => r.kind === "reflect");
  const minute = 60000;
  const idle = (n: number) => service.due(Date.now() + minute * n);
  const execute = async (id: string) => {
    await apply("start", { id });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
    return (await read()).runs[0]!;
  };
  try {
    await apply("memory", { scope: "project", text: "hidden-project-memory" });
    const topicId = (await apply("topic", { botId: "dev", name: "private-discussion" })).topics[0]!.id;
    const { id } = (await apply("draft", { ...task, path: "private-filename.md", topicId })).runs[0]!;
    const original = await execute(id);
    await apply("accept", { id, digest: original.digest });
    await idle(10);
    expect(reviews()).toHaveLength(0);
    await expect(apply("idleReview", { ...grant, count: 11 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const authorized = await apply("idleReview", grant);
    expect(authorized.idleReview?.remaining).toBe(2);
    expect(JSON.stringify(authorized)).not.toContain(grant.apiKey);
    expect((await service.read("another", "p")).idleReview).toBeUndefined();
    await idle(4);
    busy = true;
    await idle(7);
    expect(reviews()).toHaveLength(0);
    busy = false;
    await Promise.all([idle(10), idle(10)]);
    await expect.poll(async () => (await read()).runs[0]?.reflection?.status).toBe("ready");
    await idle(16);
    expect(reviews()).toHaveLength(1);
    expect(reviews()[0]).toMatchObject({ modelId: "reviewer", data: { delivery: "B", criteria: task.criteria } });
    expect(JSON.stringify(reviews())).not.toMatch(/hidden-project-memory|private-filename|private-discussion|private-review-key/);
    const reviewed = await read();
    expect(reviewed.idleReview?.remaining).toBe(1);
    expect(reviewed.memories).toHaveLength(1);
    expect(reviewed.runs[0]).toMatchObject({ artifact: "B", digest: original.digest, status: "accepted",
      reflection: { ...suggestion, tokens: 120 } });
    expect(await readFile(join(project, "private-filename.md"), "utf8")).toBe("B");
    await apply("memory", { text: suggestion.lesson, source: id, scope: "project" });
    const improved = (await apply("improve", { id })).runs[0]!;
    expect(improved).toMatchObject({ sourceRunId: id, artifact: "B improved", status: "draft", feedback: suggestion.analysis,
      digest: "", steps: [], topicId: "", path: "", requests: 0, automatic: false });
    await expect(apply("improve", { id })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(apply("remove", { target: "run", id })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(apply("accept", { id: improved.id, digest: original.digest })).rejects.toMatchObject({ code: "CONFLICT" });
    await apply("edit", { ...task, id: improved.id, path: "rechecked.md" });
    await apply("plan", { id: improved.id });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("planned");
    expect((await read()).runs[0]).toMatchObject({ artifact: suggestion.revision, feedback: suggestion.analysis, digest: "" });
    const updated = await execute(improved.id);
    expect(calls.at(-1)?.data).toMatchObject({ priorIssues: suggestion.analysis, previousDraft: suggestion.revision,
      memory: [suggestion.lesson, "hidden-project-memory"] });
    expect(updated.artifact).toBe(suggestion.revision);
    await apply("accept", { id: improved.id, digest: updated.digest });
    expect(await readFile(join(project, "rechecked.md"), "utf8")).toBe(suggestion.revision);
    expect(await readFile(join(project, "private-filename.md"), "utf8")).toBe("B");
    hold = true;
    await idle(20);
    await expect.poll(() => reviews().length, { timeout: 5_000 }).toBe(2);
    expect((await read()).idleReview?.remaining).toBe(0);
    service.foreground();
    expect(signal?.aborted).toBe(true);
    await expect.poll(async () => (await read()).runs[0]?.reflection?.status).toBe("interrupted");
    expect((await read()).idleReview).toBeUndefined();
    const failed = (await apply("draft", { ...task, goal: "unmet", criteria: ["contains:missing"], maxRepairs: 0 })).runs[0]!;
    await apply("start", { id: failed.id });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("failed");
    await idle(30);
    expect(reviews()).toHaveLength(2);
    const beforeStart = await apply("idleReview", grant);
    await idle(15);
    await expect.poll(() => reviews().length, { timeout: 5_000 }).toBe(3);
    const revoke = { action: "idleReview", id: beforeStart.idleReview?.id, enabled: false,
      projectId: "p", key: crypto.randomUUID(), expectedRevision: beforeStart.revision };
    await service.apply("owner", revoke);
    expect(signal?.aborted).toBe(true);
    expect((await read()).runs[0]?.reflection).toMatchObject({ status: "interrupted", analysis: "" });
    await apply("idleReview", grant);
    await expect(service.apply("owner", { ...revoke, key: crypto.randomUUID() })).rejects.toMatchObject({ code: "CONFLICT" });
    await service.close();
    service = new Workspace(deps);
    service.start();
    const restored = await read();
    expect(restored.idleReview).toBeUndefined();
    expect(restored.runs.find(r => r.id === id)?.reflection).toMatchObject(suggestion);
    expect(JSON.stringify(restored)).not.toContain("private-review-key");
  } finally { await service.close(); }
});

it("keeps idle review bounded, retryable after a new grant and isolated from stale grants", async () => {
  const { config, project } = await projectFixture("workspace-review-limits-");
  let calls = 0;
  const service = new Workspace({
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    ask: async ({ kind }) => {
      if (kind !== "reflect") return { text: kind === "write" ? "lengthy report ".repeat(500) : "plan", tokens: 10 };
      calls++;
      return { text: JSON.stringify({ analysis: "Tighten the report", revision: "short report", lesson: "Summarize" }), tokens: 150 };
    }
  });
  service.start();
  const read = () => service.read("owner", "p");
  const apply = async (action: string, fields: object) => service.apply("owner", {
    projectId: "p", action, ...fields, expectedRevision: (await read()).revision, key: crypto.randomUUID()
  });
  const binding = { providerId: "p", baseUrl: "https://local.invalid", modelId: "m" };
  const policy = { ...binding, enabled: true, count: 1, minutes: 60, intervalMinutes: 5, maxTokens: 4096 };
  const tick = (minutes: number) => service.due(Date.now() + minutes * 60000);
  try {
    const { id } = (await apply("draft", { ...binding, dispatch: "direct", botId: "dev", goal: "write", criteria: ["contains:report"] })).runs[0]!;
    await apply("start", { id });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
    await apply("idleReview", policy);
    await tick(8);
    expect(calls).toBe(0);
    await apply("accept", { id, digest: (await read()).runs[0]!.digest });
    await tick(10);
    const skipped = await read();
    expect(skipped.runs[0]?.reflection).toMatchObject({ status: "failed", tokens: 0 });
    expect(skipped.idleReview?.remaining).toBe(1);
    await tick(25);
    expect((await read()).revision).toBe(skipped.revision);
    expect(calls).toBe(0);
    await tick(61);
    expect((await read()).idleReview).toBeUndefined();
    const granted = await apply("idleReview", { ...policy, maxTokens: 64000 });
    expect(granted.idleReview?.id).not.toEqual(skipped.idleReview?.id);
    await expect(apply("idleReview", { enabled: false, id: skipped.idleReview?.id })).rejects.toMatchObject({ code: "CONFLICT" });
    await tick(6);
    await expect.poll(async () => (await read()).runs[0]?.reflection?.status).toBe("ready");
    expect((await read()).idleReview).toBeUndefined();
    await tick(30);
    expect(calls).toBe(1);
  } finally { await service.close(); }
});
