import { expect, it, vi } from "vitest";
import { ProviderStore } from "../src/providers/store.js";
import { validateParams } from "../src/server/contract.js";
import type { Invocation } from "../src/workspace/model.js";
import { Workspace, type Dependencies } from "../src/workspace/service.js";
import { projectFixture } from "./fixtures/host.js";
import { persistedText } from "./fixtures/scenarios.js";

const fallback = { providerId: "main", baseUrl: "https://example.invalid", modelId: "model" };
function command(expectedRevision: number, action: string, input: object) {
  const p = { projectId: "p", key: crypto.randomUUID(), expectedRevision, action, ...input };
  validateParams("workspace/apply", p);
  return p;
}
async function setup(ask: Dependencies["ask"]) {
  const { config, project } = await projectFixture("free-discussion-");
  const events: Array<{ kind: string; payload: Record<string, unknown> }> = [];
  const deps: Dependencies = { dataDir: config.dataDir, project: async () => project, authorized: async () => true,
    notify: async () => {}, emitEvent: async (kind, payload) => { events.push({ kind, payload }); }, ask };
  let service = new Workspace(deps);
  service.start();
  const read = () => service.read("host", "p");
  const apply = async (action: string, fields: object) => service.apply("host", command((await read()).revision, action, fields), "phone");
  const topicId = (await apply("topic", { teamId: "dev", name: "讨论" })).topics[0]!.id;
  const topic = async () => (await read()).topics.find(t => t.id === topicId)!;
  const discuss = (text: string) => apply("discuss", { ...fallback, topicId, text });
  const restart = async () => { await service.close(); service = new Workspace(deps); service.start(); };
  return { get service() { return service; }, topicId, topic, discuss, read, apply, events, restart, deps, config };
}

type Context = {
  current: { id: string; author: string; text: string }[];
  history: { author: string; text: string }[];
  reports: { botId: string; status: string; tools: { name: string; status: string }[] }[];
  eligible: { id: string; role: string }[];
  availableModes: string[];
  finalOnly: boolean;
};
const result = (response: object) => ({ text: JSON.stringify(response), tokens: 13 });
const pass = result({ kind: "pass" });
const quiet = result({ action: "quiet" });
const invite = (botId: string, mode = "opinion", focus = "What is missing?") => result({ action: "invite", botId, focus, mode });
const finish = (text: string, outcome = "met") => result({ action: "finish", outcome, text });
function opinion(req: Invocation, text: string, kind = "idea") {
  return result({ kind, text, replyTo: (req.data as Context).current.at(-1)!.id });
}

it("lets the group chief select relevant roles, hear objections, revisit a silent peer and assess the user's goal", async () => {
  const calls: Invocation[] = [];
  const h = await setup(async req => {
    if (!req.discussionRole) return { text: "ordinary reply", tokens: 9 };
    calls.push(req);
    const { current, reports } = req.data as Context;
    if (req.discussionRole === "chair") {
      return [invite("review"), invite("qa"), invite("review"), invite("qa"), finish("Keep local drafts, with account isolation")][reports.length]!;
    }
    if (req.bot.id === "review" && current.length === 1) return pass;
    if (req.bot.id === "review") return opinion(req, "Shared devices may expose a draft", "objection");
    if (current.length === 1) return opinion(req, "Preserve drafts locally");
    return opinion(req, "Isolate storage by account");
  });
  try {
    await h.apply("memory", { text: "group memory", scope: "topic", target: h.topicId });
    await h.apply("memory", { text: "private detail", scope: "personal" });
    const other = await h.apply("topic", { name: "private", botId: "qa" });
    const privateID = other.topics[0]!.id;
    await expect(h.apply("discuss", { topicId: privateID, text: "private", ...fallback })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    await h.apply("memory", { text: "other topic", scope: "topic", target: privateID });
    await h.apply("draft", { ...fallback, goal: "Other task", teamId: "dev" });
    const before = await h.read();
    h.events.length = 0;
    const p = command(before.revision, "discuss", { topicId: h.topicId, text: "tradeoffs?", ...fallback });
    const started = await h.service.apply("host", p, "phone");
    const id = started.topics.find(t => t.id === h.topicId)!.pending!;
    expect(id).toBeTruthy();
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    const messages = (await h.topic()).messages;
    expect(messages.map(m => m.author)).toEqual(["user", "qa", "review", "qa", "dev"]);
    expect(messages.map(m => m.replyTo)).toEqual([undefined, id, messages[1]!.id, messages[2]!.id, id]);
    expect(messages.every(m => m.discussionId === id)).toBe(true);
    expect(messages.at(-1)).toMatchObject({ text: "Keep local drafts, with account isolation", outcome: "met" });
    expect(calls.map(c => c.bot.id)).toEqual(["dev", "review", "dev", "qa", "dev", "review", "dev", "qa", "dev"]);
    expect(calls.map(c => (c.data as Context).current.length)).toEqual([1, 1, 1, 1, 2, 2, 3, 3, 4]);
    expect((calls[0]!.data as Context).eligible.find(m => m.id === "qa")!.role).toContain("验证");
    expect((calls[2]!.data as Context).reports[0]).toMatchObject({ status: "pass", botId: "review" });
    expect((calls[2]!.data as Context).eligible.map(m => m.id)).not.toContain("review");
    for (const call of calls) {
      expect(call).toMatchObject({ kind: "chat", allowedTools: [], data: { speaker: { id: call.bot.id }, memory: ["group memory"], tasks: [] } });
      expect(call.cwd).toBeUndefined();
      expect(call.approveTool).toBeUndefined();
      expect(call.onDelta).toBeUndefined();
    }
    expect(h.events).toEqual([]);
    expect((await h.read()).runs).toEqual(before.runs);
    await h.restart();
    await h.service.apply("host", p, "phone");
    expect((await h.topic()).messages).toEqual(messages);
    expect(calls).toHaveLength(9);
    await h.apply("send", { ...fallback, topicId: h.topicId, botId: "review", text: "one reply" });
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    expect((await h.topic()).messages.at(-1)?.discussionId).toBeUndefined();
    expect((await h.topic()).messages.at(-1)?.author).toBe("review");
    expect(h.events.map(e => e.kind)).toContain("workspace.actor.completed");
  } finally { await h.service.close(); }
});

it("permits complete silence, suppresses repetition and asks for clarification without a roll call", async () => {
  const calls: Invocation[] = [];
  const h = await setup(async req => {
    calls.push(req);
    const { current, reports } = req.data as Context;
    if (current[0]!.text === "No more ideas?") return quiet;
    if (req.discussionRole === "chair") return [invite("dev"), invite("qa"), invite("review"), finish("需要跨设备同步吗？", "needsInput")][reports.length]!;
    if (req.bot.id === "dev") return opinion(req, "我同意。");
    if (req.bot.id === "qa") return opinion(req, "先按账号隔离。");
    return opinion(req, "先按账号隔离！");
  });
  try {
    await h.discuss("No more ideas?");
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    expect(calls).toHaveLength(1);
    expect((await h.topic()).messages.map(m => m.author)).toEqual(["user"]);
    expect((await h.topic()).error).toBeUndefined();
    await h.discuss("Any risks?");
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    expect((calls[1]!.data as Context).history).toEqual([{ author: "user", text: "No more ideas?" }]);
    expect((await h.topic()).messages.map(m => m.author)).toEqual(["user", "user", "qa", "dev"]);
    expect((await h.topic()).messages.at(-1)?.outcome).toBe("needsInput");
    expect(h.events).toEqual([]);
    expect((await h.read()).activeActors).toEqual([]);
    expect((await h.read()).runs).toEqual([]);
  } finally { await h.service.close(); }
});

it("bounds repeated objections and only allows the chair to close at the limit", async () => {
  const calls: string[] = [];
  const h = await setup(async req => {
    if (req.discussionRole === "chair") {
      const { finalOnly, reports } = req.data as Context;
      return finalOnly ? finish("The trade-off is unresolved", "partial") : invite(["qa", "dev", "review"][reports.length % 3]!);
    }
    calls.push(req.bot.id);
    return opinion(req, "alternative " + calls.length, "objection");
  });
  try {
    await h.discuss("debate");
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    const messages = (await h.topic()).messages;
    expect(calls).toHaveLength(6);
    expect(messages).toHaveLength(8);
    expect(messages.at(-1)).toMatchObject({ author: "dev", outcome: "partial" });
    for (const [i, msg] of messages.slice(1, -1).entries()) expect(msg.replyTo).toBe(messages[i]!.id);
  } finally { await h.service.close(); }
});

it("stops only the selected discussion and drops late model results across a follow-up", async () => {
  const signals: AbortSignal[] = [];
  const release: Array<() => void> = [];
  const h = await setup(async (req, signal) => {
    const { current, reports } = req.data as Context;
    if (req.discussionRole === "chair") return [invite("qa"), invite("review"), quiet][reports.length]!;
    signals.push(signal);
    if (current.length === 1) return opinion(req, "idea about " + current[0]!.text);
    await new Promise<void>(resolve => { release.push(resolve); });
    return opinion(req, "late " + current[0]!.text);
  });
  try {
    const first = await h.discuss("one");
    const id = first.topics[0]!.pending;
    await expect.poll(() => release.length).toBe(1);
    expect((await h.read()).activeActors).toEqual([]);
    const topic = await h.topic();
    expect(topic.discussion).toMatchObject({ mode: "opinion", botId: "review" });
    await expect(h.discuss("duplicate")).rejects.toMatchObject({ code: "CONFLICT" });
    const stop = command(first.revision, "stopDiscussion", { topicId: h.topicId, id });
    const stopped = await h.service.apply("host", stop, "other-phone");
    expect(stopped.topics[0]!.pending).toBeUndefined();
    expect(stopped.topics[0]!.discussionStopped).toBe(true);
    expect(stopped.topics[0]!.discussion).toBeUndefined();
    expect(stopped.topics[0]!.messages.map(m => m.text)).toEqual(["one", "idea about one"]);
    expect(signals[1]!.aborted).toBe(true);
    const next = await h.discuss("two");
    await expect.poll(() => release.length).toBe(2);
    await expect(h.apply("stopDiscussion", { topicId: h.topicId, id })).rejects.toMatchObject({ code: "CONFLICT" });
    await h.service.apply("host", stop, "other-phone");
    release[0]!();
    expect((await h.topic()).pending).toBe(next.topics[0]!.pending);
    expect((await h.topic()).discussionStopped).toBeUndefined();
    release[1]!();
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    expect((await h.topic()).messages.map(m => m.text)).toEqual(["one", "idea about one", "two", "idea about two", "late two"]);
    expect((await h.read()).runs).toEqual([]);
  } finally { release.forEach(f => f()); await h.service.close(); }
});

it("requires the chief credential, excludes unavailable peers and never reroutes a model or stores keys", async () => {
  const routes: string[] = [];
  const h = await setup(async (req, _signal, key) => {
    routes.push([req.bot.id, req.modelId, key?.apiKey].join("/"));
    if (req.discussionRole === "chair") {
      const { eligible, reports } = req.data as Context;
      return !reports.length && eligible.some(m => m.id === "qa") ? invite("qa") : quiet;
    }
    return pass;
  });
  try {
    const providers = new ProviderStore(h.config.dataDir);
    h.deps.providers = providers;
    async function register(name: string, port: number) {
      const { id, baseUrl } = await providers.create({ name, vendorKey: name, type: "openai_compatible", protocol: "openai-completions",
        authKind: "api_key", apiKey: "ignored", baseUrl: "http://127.0.0.1:" + port + "/v1",
        models: [{ id: name, displayName: name, contextWindow: 32000, maxTokens: 2048, thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }] });
      return { model: { providerId: id, baseUrl, modelId: name }, key: { providerId: id, baseUrl, apiKey: "transient-" + name } };
    }
    const primary = await register("primary", 18001), peer = await register("peer", 18002);
    await h.apply("bot", { id: "qa", ...peer.model });
    const input = { ...primary.model, topicId: h.topicId, text: "test" };
    await expect(h.apply("discuss", { ...input, providerKeys: [peer.key] })).rejects.toMatchObject({ code: "PROVIDER_SECRET_MISSING" });
    await expect(h.apply("discuss", { ...input, providerKeys: [primary.key, { ...peer.key, providerId: "unknown" }] })).rejects.toMatchObject({ code: "CONFLICT" });
    expect((await h.topic()).messages).toEqual([]);
    await h.apply("discuss", { ...input, providerKeys: [primary.key] });
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    expect(routes).toEqual(["dev/primary/transient-primary"]);
    routes.length = 0;
    await h.apply("discuss", { ...input, providerKeys: [peer.key, primary.key] });
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    expect(routes).toEqual(["dev/primary/transient-primary", "qa/peer/transient-peer", "dev/primary/transient-primary"]);
    expect(JSON.stringify([await h.read(), h.events])).not.toContain("transient-");
    expect(await persistedText(h.config.dataDir)).not.toContain("transient-");
  } finally { await h.service.close(); }
});

it("preserves completed messages on a failed reply, device revocation or host restart", async () => {
  let fail = true;
  const calls: string[] = [];
  const h = await setup(async (req, signal) => {
    const { current, reports } = req.data as Context;
    if (req.discussionRole === "chair") return [invite("qa"), invite("review"), quiet][reports.length]!;
    calls.push(req.bot.id);
    if (current.length === 1) return opinion(req, "complete " + current[0]!.text);
    if (fail) return { text: "invalid private response", tokens: 1 };
    await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
    return pass;
  });
  try {
    await h.discuss("one");
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    expect((await h.topic()).error).toContain("未能参与");
    expect(JSON.stringify(await h.topic())).not.toContain("invalid private response");
    expect((await h.topic()).messages).toHaveLength(2);
    fail = false;
    await h.discuss("two");
    await vi.waitFor(() => expect(calls).toHaveLength(4));
    await h.service.revokeRoutineDevice("phone");
    expect((await h.topic()).pending).toBeUndefined();
    expect((await h.topic()).messages).toHaveLength(4);
    await h.discuss("three");
    await vi.waitFor(() => expect(calls).toHaveLength(6));
    await h.restart();
    expect((await h.topic()).pending).toBeUndefined();
    expect((await h.topic()).messages).toHaveLength(6);
    expect((await h.topic()).error).toContain("中断");
    expect(calls).toHaveLength(6);
  } finally { await h.service.close(); }
});

it("requires fresh approval for every operation, respects denial and blocks a false success assessment", async () => {
  const checks: Context[] = [];
  const grants: boolean[] = [];
  const h = await setup(async req => {
    if (req.discussionRole === "chair") {
      const context = req.data as Context;
      checks.push(context);
      return !context.reports.length ? invite("qa", "operate", "验证并记录结果") : finish("全部完成");
    }
    for (const cmd of ["echo yes", "echo no", "echo never"]) grants.push(await req.approveTool!("bash", { command: cmd }));
    return opinion(req, "inaccurate result");
  });
  try {
    const library = await h.service.read("host", "");
    await h.service.apply("host", { projectId: "", action: "taskBudgetDefaults", key: crypto.randomUUID(),
      expectedRevision: library.revision, toolPolicy: "full_access", approvalMode: "auto" });
    const sent = await h.apply("discuss", { ...fallback, text: "执行检查", topicId: h.topicId, toolPolicy: "coding" });
    const approval = async () => (await h.read()).pendingApprovals[0];
    await expect.poll(approval).toBeTruthy();
    const first = (await approval())!;
    expect(first).toMatchObject({ botId: "qa", topicId: h.topicId, runId: "", toolName: "bash", summary: "echo yes" });
    expect(first.expiresAt - Date.now()).toBeLessThanOrEqual(180000);
    const respond = (approvalId: string, decision: string) => h.service.request("host", "workspace/approve", { projectId: "p", approvalId, decision });
    await expect(respond(first.approvalId, "allow_task")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(grants).toEqual([]);
    await respond(first.approvalId, "allow_once");
    await expect.poll(async () => (await approval())?.summary).toBe("echo no");
    const second = (await approval())!;
    expect(second.approvalId).not.toBe(first.approvalId);
    await expect(respond(first.approvalId, "allow_once")).resolves.toMatchObject({ alreadyResolved: true });
    await respond(second.approvalId, "deny");
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    expect(grants).toEqual([true, false, false]);
    expect(checks[1]!.availableModes).not.toContain("operate");
    expect(checks[1]!.reports[0]!.status).toBe("denied");
    const saved = await h.topic();
    expect(saved.messages.at(-1)?.outcome).toBe("partial");
    expect(JSON.stringify(saved)).not.toContain("全部完成");
    expect(JSON.stringify(saved)).not.toContain("inaccurate result");
    expect((await h.read()).runs).toEqual(sent.runs);
  } finally { await h.service.close(); }
});

it("revokes a pending discussion approval on stop and prevents a later command from executing", async () => {
  const granted: boolean[] = [];
  const h = await setup(async req => {
    if (req.discussionRole === "chair") return invite("dev", "operate");
    granted.push(await req.approveTool!("write", { path: "check.txt", content: "test" }));
    return opinion(req, "late result");
  });
  try {
    const started = await h.apply("discuss", { ...fallback, topicId: h.topicId, toolPolicy: "coding", text: "check" });
    await expect.poll(async () => (await h.read()).pendingApprovals.length).toBe(1);
    const pending = (await h.read()).pendingApprovals[0]!;
    await expect(h.apply("topicSettings", { topicId: h.topicId, readOnlyTools: false })).rejects.toMatchObject({ code: "CONFLICT" });
    const stop = await h.apply("stopDiscussion", { topicId: h.topicId, id: started.topics[0]!.pending });
    expect(stop.pendingApprovals).toEqual([]);
    await expect.poll(() => granted).toEqual([false]);
    await expect(h.service.request("host", "workspace/approve", { projectId: "p", approvalId: pending.approvalId, decision: "allow_once" }))
      .resolves.toMatchObject({ alreadyResolved: true });
    expect((await h.topic()).messages.map(m => m.author)).toEqual(["user"]);
  } finally { await h.service.close(); }
});

it("honors the chair's own read-only check while keeping other groups and task permissions isolated", async () => {
  const calls: Invocation[] = [];
  const h = await setup(async req => {
    calls.push(req);
    const { reports } = req.data as Context;
    if (req.discussionRole === "chair") return !reports.length ? invite("dev", "inspect", "check version") : finish("当前版本已核对");
    if (!await req.approveTool!("read", { path: "package.json" })) throw Error("unexpected denial");
    req.onTool?.({ toolCallId: "read1", status: "completed", toolName: "read", inputSummary: "package.json", outputPreview: "private raw file" });
    return opinion(req, "版本为 0.5.0", "evidence");
  });
  try {
    const fields = { ...fallback, text: "查证", topicId: h.topicId, toolPolicy: "read_only" };
    await h.apply("topicSettings", { topicId: h.topicId, readOnlyTools: false });
    await expect(h.apply("discuss", fields)).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(calls).toEqual([]);
    await h.apply("topicSettings", { topicId: h.topicId, readOnlyTools: true });
    await h.apply("discuss", fields);
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    expect(calls.map(c => c.discussionRole)).toEqual(["chair", "member", "chair"]);
    expect(calls[1]!.allowedTools).toEqual(["read", "grep", "find", "ls"]);
    expect((calls[2]!.data as Context).reports[0]!.tools).toEqual([{ name: "read", status: "completed", inputSummary: "package.json" }]);
    expect((await h.topic()).messages.at(-1)?.outcome).toBe("met");
    expect(JSON.stringify(await h.topic())).not.toContain("private raw file");
    expect((await h.read()).pendingApprovals).toEqual([]);
  } finally { await h.service.close(); }
});

it("rejects unknown speakers and overreaching chief decisions before any tool is granted", async () => {
  const calls: string[] = [];
  const h = await setup(async req => {
    calls.push(req.bot.id);
    return calls.length === 1 ? invite("not-a-member") : invite("qa", "operate");
  });
  try {
    for (const text of ["first", "second"]) {
      await h.discuss(text);
      await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
      expect((await h.topic()).error).toContain("首席未能完成判断");
    }
    expect(calls).toEqual(["dev", "dev"]);
    expect((await h.topic()).messages.map(m => m.author)).toEqual(["user", "user"]);
    expect(h.events).toEqual([]);
  } finally { await h.service.close(); }
});

it("does not count a file read as evidence that a requested command ran", async () => {
  const h = await setup(async req => {
    if (req.discussionRole === "chair") {
      const { reports } = req.data as Context;
      return reports.length ? finish("verified by running tests") : invite("qa", "operate", "run tests");
    }
    req.onTool?.({ toolCallId: "r", toolName: "read", inputSummary: "package.json", status: "completed" });
    return opinion(req, "claimed tests passed", "evidence");
  });
  try {
    await h.apply("discuss", { ...fallback, topicId: h.topicId, toolPolicy: "coding", text: "run tests" });
    await expect.poll(async () => (await h.topic()).pending).toBeUndefined();
    const saved = await h.topic();
    expect(saved.messages.at(-1)?.outcome).toBe("partial");
    expect(saved.messages.at(-2)?.tools?.[0]?.name).toBe("read");
    expect(JSON.stringify(saved)).not.toContain("claimed tests passed");
    expect(JSON.stringify(saved)).not.toContain("verified by running tests");
  } finally { await h.service.close(); }
});
