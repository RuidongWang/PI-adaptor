import { expect, it } from "vitest";
import { projectFixture } from "./fixtures/host.js";
import type { Invocation } from "../src/workspace/model.js";
import { Workspace } from "../src/workspace/service.js";
import type { Run } from "../src/workspace/state.js";

it("confines chief assignments to the frozen group and revalidates delivery across repairs and dispatch changes", async () => {
  const { config, project } = await projectFixture("workspace-dispatch-");
  const calls: Invocation[] = [];
  const plans: object[] = [];
  let merges = 0, reviews = 0;
  const service = new Workspace({
    dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
    ask: async request => {
      calls.push(request);
      const { kind, assign, bot } = request;
      let text: string;
      if (kind === "plan") text = assign ? JSON.stringify(plans.shift()) : "write one document";
      else if (kind === "chat") text = "status";
      else if (kind === "write") text = "merged from " + bot.id;
      else if (kind === "merge") text = "merged version " + (++merges);
      else {
        const pass = kind !== "review" || ++reviews > 1;
        text = JSON.stringify({ checks: [{ pass, evidence: pass ? "checked merged text" : "missing details" }] });
      }
      return { text, tokens: 10 };
    }
  });
  service.start();
  const read = () => service.read("owner", "p");
  const apply = async (action: string, fields: object) => service.apply("owner", {
    action, ...fields, projectId: "p", key: crypto.randomUUID(), expectedRevision: (await read()).revision
  });
  const wait = async (status: Run["status"]) => {
    await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 4000 }).toBe(status);
    return (await read()).runs[0]!;
  };
  const binding = { providerId: "p", modelId: "m", baseUrl: "https://local.invalid" };
  const base = { ...binding, goal: "write a report", criteria: ["contains:merged"], maxRequests: 40 };
  try {
    const chief = (await read()).chiefId;
    const privateId = (await apply("topic", { name: "private", botId: chief })).topics[0]!.id;
    await apply("memory", { scope: "topic", target: privateId, text: "private-topic-secret" });
    await apply("memory", { scope: "personal", text: "private-personal-secret" });
    await apply("memory", { scope: "bot", target: chief, text: "private-bot-secret" });
    const writer = (await apply("bot", { name: "editor", prompt: "original writer" })).bots[0]!.id;
    const members = ["dev", "qa", "review", writer];
    await apply("team", { id: "dev", name: "four", coordinator: "dev", members });
    const topicId = (await apply("topic", { name: "team chat", teamId: "dev" })).topics[0]!.id;
    await apply("memory", { scope: "topic", target: topicId, text: "group-only" });
    const group = { ...base, teamId: "dev", topicId, dispatch: "chief", parallel: true };
    await expect(apply("draft", { ...group, dispatch: "direct", parallel: false, botId: chief }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const { id } = (await apply("draft", group)).runs[0]!;
    const assignment = {
      writers: [{ botId: writer, task: "detail" }, { botId: "dev", task: "summary" }],
      testerId: "review", reviewerId: "qa"
    };
    const valid = { plan: "split, merge and inspect", ...assignment };
    plans.push({ ...valid, reviewerId: chief }, { ...valid, testerId: writer }, valid);
    await apply("start", { id });
    expect(await wait("paused")).toMatchObject({ stage: "plan", requests: 1 });
    await apply("resume", { id });
    expect((await wait("paused")).assignment).toBeUndefined();
    expect(calls.map(q => q.kind)).toEqual(["plan", "plan"]);
    expect(calls[0]?.data).toMatchObject({ candidates: members.map(id => ({ id })), memory: ["group-only"] });

    // Changing the library after a draft cannot silently change the author or grant access to a stale group.
    await apply("bot", { id: writer, name: "edited", prompt: "replacement writer" });
    await expect(apply("draft", group)).rejects.toMatchObject({ code: "CONFLICT" });
    await apply("resume", { id });
    const ready = await wait("approval");
    expect(ready).toMatchObject({ assignment, repairs: 1, artifact: "merged version 2" });
    const cycle = [["write", writer], ["write", "dev"], ["merge", "dev"], ["test", "review"], ["review", "qa"]];
    expect(calls.slice(3).map(q => [q.kind, q.bot.id])).toEqual([...cycle, ...cycle]);
    expect(calls[3]).toMatchObject({ bot: { prompt: "original writer" }, data: { task: "detail" } });
    expect(calls[4]?.data).toMatchObject({ task: "summary" });
    expect(calls[5]?.data).toMatchObject({ isolatedDrafts: ["merged from " + writer, "merged from dev"] });
    expect(calls[8]?.data).toMatchObject({ priorIssues: expect.stringContaining("missing details") });
    expect(calls.slice(-2).map(q => q.data)).toMatchObject([{ artifact: ready.artifact }, { artifact: ready.artifact }]);
    expect(ready.steps.slice(-2).map(s => s.digest)).toEqual([ready.digest, ready.digest]);
    await apply("send", { ...binding, topicId, text: "Who is reviewing?" });
    await expect.poll(async () => (await read()).topics[0]?.messages.length).toBe(2);
    expect(calls.at(-1)?.data).toMatchObject({ tasks: [{ lead: "全栈开发", status: "approval", reviewer: "测试工程师",
      writers: ["editor", "全栈开发"] }] });
    expect(JSON.stringify(calls.at(-1))).not.toContain(ready.artifact);

    const text = "include an appendix";
    const returned = (await apply("revise", { id, digest: ready.digest, text })).runs[0]!;
    expect(returned).toMatchObject({ status: "planned", assignment, feedback: text, repairs: 2, digest: "" });
    expect(returned.steps.at(-1)).toMatchObject({ kind: "revise", author: "user", text });
    await apply("start", { id });
    const revised = await wait("approval");
    expect(calls.slice(-5).map(q => [q.kind, q.bot.id])).toEqual(cycle);
    expect(calls.at(-5)?.data).toMatchObject({ priorIssues: text, previousDraft: ready.artifact });
    expect(revised.digest).not.toBe(ready.digest);
    await expect(apply("accept", { id, digest: ready.digest })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(apply("revise", { id, digest: revised.digest, text })).rejects.toMatchObject({ code: "CONFLICT" });

    const detached = calls.length;
    const direct = { ...binding, id, dispatch: "direct", botId: "qa", parallel: false };
    await expect(apply("edit", { ...direct, topicId: privateId, botId: chief })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const solo = (await apply("edit", direct)).runs[0]!;
    expect(solo).toMatchObject({ dispatch: "direct", botId: "qa", teamId: "", topicId: "", digest: "", feedback: "", artifact: "" });
    expect(solo.assignment).toBeUndefined();
    await apply("start", { id });
    const single = await wait("approval");
    expect(calls.slice(detached).map(q => [q.kind, q.bot.id])).toEqual([["plan", "qa"], ["write", "qa"]]);
    await expect(apply("accept", { id, digest: revised.digest })).rejects.toMatchObject({ code: "CONFLICT" });

    const fixed = (await apply("edit", { id, ...binding, teamId: "dev" })).runs[0]!;
    for (const name of ["dispatch", "assignment", "botId"]) expect(fixed).not.toHaveProperty(name);
    await apply("start", { id });
    await wait("approval");
    expect(calls.slice(-2).map(q => [q.kind, q.bot.id])).toEqual([["test", "qa"], ["review", "review"]]);
    await expect(apply("accept", { id, digest: single.digest })).rejects.toMatchObject({ code: "CONFLICT" });
    const projectWide = (await apply("edit", { id, ...binding, dispatch: "chief" })).runs[0]!;
    expect(projectWide).toMatchObject({ coordinator: chief, dispatch: "chief", teamId: "", topicId: "" });
    expect(projectWide.botId).toBeUndefined();
    expect(projectWide.assignment).toBeUndefined();
    plans.push({ ...valid, writers: [{ botId: "dev", task: "entire report" }] });
    await apply("start", { id });
    const final = await wait("approval");
    expect(final.steps.slice(-2).map(s => s.author)).toEqual(["review", "qa"]);
    expect((await apply("accept", { id, digest: final.digest })).runs[0]?.status).toBe("completed");
    const privateRun = (await apply("draft", { ...base, dispatch: "direct", botId: chief, topicId: privateId })).runs[0]!;
    await apply("start", { id: privateRun.id });
    const personal = await wait("approval");
    expect(personal.topicId).toBe(privateId);
    expect((await apply("accept", { id: personal.id, digest: personal.digest })).runs[0]?.status).toBe("accepted");
    const other = (await apply("topic", { name: "different chat", botId: chief })).topics[0]!.id;
    await apply("send", { ...binding, topicId: other, text: "Any tasks here?" });
    await expect.poll(async () => (await read()).topics[0]?.messages.length).toBe(2);
    expect(calls.at(-1)?.data).toMatchObject({ tasks: [] });
    expect(JSON.stringify(calls.slice(detached))).not.toContain("group-only");
    expect(JSON.stringify(calls.filter(q => q.kind !== "chat"))).not.toContain("private-");
  } finally { await service.close(); }
});
