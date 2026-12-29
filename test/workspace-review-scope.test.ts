import { expect, it } from "vitest";
import { Workspace, type Dependencies } from "../src/workspace/service.js";
import { projectFixture } from "./fixtures/host.js";

it("isolates idle review and evolution by bot and team, even when their IDs match", async () => {
  const { config, project } = await projectFixture("workspace-review-scope-");
  const calls: string[] = [];
  let pending: AbortSignal | undefined;
  const suggestion = { analysis: "Check dates", lesson: "Use ISO dates", revision: "Revised text" };
  const deps: Dependencies = {
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    ask: async (request, signal) => {
      if (request.kind === "reflect") {
        const { goal } = request.data as { goal: string };
        calls.push(goal);
        if (goal === "solo") {
          pending = signal;
          await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
        }
        // Deliberately send extra fields in analysis-only mode and a late answer after cancellation.
        return { text: JSON.stringify(suggestion), tokens: 20 };
      }
      const text = request.assign ? JSON.stringify({ plan: "Produce text", writers: [{ botId: "dev", task: "Write" }],
        testerId: "qa", reviewerId: "review" }) : request.kind === "test" || request.kind === "review" ?
        JSON.stringify({ checks: [{ pass: true, evidence: "Contains text" }] }) : "Original text";
      return { text, tokens: 10 };
    }
  };
  let service = new Workspace(deps);
  service.start();
  const read = () => service.read("owner", "p");
  const apply = async (action: string, fields: object) => {
    const board = await read();
    return service.apply("owner", { action, projectId: "p", key: crypto.randomUUID(), expectedRevision: board.revision,
      ...(action === "reviewSetting" && board.idleReview ? { grantId: board.idleReview.id } : {}), ...fields });
  };
  const setting = (target: "bot" | "team", id: string, scope: "review" | "evolution", enabled: boolean) =>
    apply("reviewSetting", { target, id, scope, enabled });
  const binding = { providerId: "provider", modelId: "model", baseUrl: "https://local.invalid" };
  const deliver = async (goal: string, fields: object) => {
    const { id } = (await apply("draft", { ...binding, goal, criteria: ["contains:text"], ...fields })).runs[0]!;
    await apply("start", { id });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
    await apply("accept", { id, digest: (await read()).runs[0]!.digest });
    return id;
  };
  const review = async (id: string) => (await read()).runs.find(r => r.id === id)?.reflection;
  const tick = (minutes: number) => service.due(Date.now() + minutes * 60000);
  try {
    const initial = await read();
    const chief = await deliver("project chief", { dispatch: "chief" });
    const topicId = (await apply("topic", { teamId: "dev", name: "Group chat" })).topics[0]!.id;
    const group = await deliver("group", { dispatch: "direct", botId: "dev", teamId: "dev", topicId });
    const solo = await deliver("solo", { dispatch: "direct", botId: "dev" });
    await setting("bot", "dev", "review", false);
    await setting("bot", initial.chiefId, "review", false);
    const saved = await setting("team", "dev", "evolution", false);
    expect(saved.reviewSettings.bots.dev).toMatchObject({ review: false, evolution: true });
    expect(saved.reviewSettings.teams.dev).toMatchObject({ review: true, evolution: false });
    expect(saved.bots).toEqual(initial.bots);
    expect(saved.teams).toEqual(initial.teams);
    expect((await service.read("other", "p")).reviewSettings).toEqual(initial.reviewSettings);
    expect((await service.read("owner", "another")).reviewSettings).toEqual(initial.reviewSettings);
    await tick(8);
    expect(calls).toEqual([]);
    await service.close();
    service = new Workspace(deps);
    service.start();
    expect((await read()).reviewSettings).toEqual(saved.reviewSettings);
    const grant = (await apply("idleReview", { ...binding, enabled: true, minutes: 60, intervalMinutes: 5,
      maxTokens: 64000, count: 4 })).idleReview!;
    await tick(10);
    await expect.poll(async () => (await review(group))?.status).toBe("ready");
    expect(await review(group)).toMatchObject({ analysis: suggestion.analysis, lesson: "", revision: "" });
    await expect(apply("improve", { id: group })).rejects.toThrow();
    await tick(20);
    expect(calls).toEqual(["group"]);
    expect((await read()).idleReview).toEqual({ ...grant, remaining: 3 });

    await setting("bot", "dev", "review", true);
    await tick(30);
    await expect.poll(() => pending !== undefined).toBe(true);
    const disabledGroup = await setting("team", "dev", "review", false);
    expect(disabledGroup.reviewSettings.teams.dev).toMatchObject({ review: false, evolution: false });
    expect(pending?.aborted).toBe(false);
    expect((await review(solo))?.status).toBe("running");
    await setting("bot", "dev", "review", false);
    expect(pending?.aborted).toBe(true);
    await expect.poll(async () => (await review(solo))?.status).toBe("interrupted");
    expect((await read()).idleReview).toEqual({ ...grant, remaining: 2 });
    await setting("bot", initial.chiefId, "review", true);
    await tick(40);
    await expect.poll(async () => (await review(chief))?.status).toBe("ready");
    expect(calls).toEqual(["group", "solo", "project chief"]);
    expect(await review(solo)).toMatchObject({ status: "interrupted", analysis: "", lesson: "", revision: "" });
    expect(await review(chief)).toMatchObject(suggestion);
    await setting("bot", initial.chiefId, "evolution", false);
    await expect(apply("improve", { id: chief })).rejects.toThrow();
    expect(await review(chief)).toMatchObject(suggestion);
    expect((await read()).idleReview).toEqual({ ...grant, remaining: 1 });
  } finally { await service.close(); }
});

it("runs unlimited idle review across days without replaying history or enrolling new assistants", async () => {
  const { config, project } = await projectFixture("workspace-unlimited-review-");
  const requests: string[] = [];
  const service = new Workspace({
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    ask: async q => {
      if (q.kind !== "reflect") return { text: "result", tokens: 10 };
      const goal = (q.data as { goal: string }).goal;
      requests.push(goal);
      return { text: JSON.stringify({ analysis: goal, lesson: "check dates", revision: "result 2" }), tokens: 130000 };
    }
  });
  service.start();
  const read = () => service.read("owner", "p");
  const apply = async (action: string, params: object) => service.apply("owner", { action, projectId: "p", ...params,
    key: crypto.randomUUID(), expectedRevision: (await read()).revision });
  const binding = { providerId: "provider", modelId: "model", baseUrl: "https://local.invalid" };
  const tick = (hours: number) => service.due(Date.now() + hours * 3600000);
  const deliver = async (goal: string, botId = "dev") => {
    const { id } = (await apply("draft", { ...binding, dispatch: "direct", botId, goal, criteria: ["contains:result"] })).runs[0]!;
    await apply("start", { id });
    await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
    await apply("accept", { id, digest: (await read()).runs[0]?.digest });
  };
  try {
    const policy = { ...binding, enabled: true, minutes: 0, count: 0, maxTokens: 0, intervalMinutes: 15 };
    for (const f of [{ minutes: -1 }, { count: -1 }, { maxTokens: 1 }, { intervalMinutes: 0 }]) {
      await expect(apply("idleReview", { ...policy, ...f })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    await deliver("first");
    const grant = (await apply("idleReview", policy)).idleReview!;
    expect(grant).toMatchObject({ remaining: 0, unlimitedCount: true, until: 0, maxTokens: 0 });
    await tick(26);
    await expect.poll(async () => (await read()).runs[0]?.reflection?.status).toBe("ready");
    await deliver("second");
    await tick(26.1);
    expect(requests).toEqual(["first"]);
    await tick(52);
    await expect.poll(async () => (await read()).runs[0]?.reflection?.status).toBe("ready");
    const imported = await apply("import", { archive: Buffer.from(JSON.stringify({ name: "Private", prompt: "Test" })).toString("base64") });
    const botId = imported.bots[0]!.id;
    expect(imported.reviewSettings.bots[botId]).toEqual({ review: false, evolution: false });
    await deliver("private", botId);
    await tick(72);
    expect(requests).toEqual(["first", "second"]);
    expect((await read()).idleReview).toEqual(grant);
    const setting = { target: "bot", id: botId, enabled: true, scope: "review" };
    await expect(apply("reviewSetting", setting)).rejects.toMatchObject({ code: "CONFLICT" });
    await apply("reviewSetting", { ...setting, grantId: grant.id });
    await tick(96);
    await expect.poll(async () => (await read()).runs[0]?.reflection?.status).toBe("ready");
    expect((await read()).runs[0]?.reflection).toMatchObject({ analysisOnly: true, tokens: 130000, lesson: "", revision: "" });
    await tick(120);
    expect(requests).toEqual(["first", "second", "private"]);
    await apply("idleReview", { id: grant.id, enabled: false });
    expect((await read()).idleReview).toBeUndefined();
  } finally { await service.close(); }
});
