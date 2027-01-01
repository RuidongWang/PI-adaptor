import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { KeyedMutex } from "../src/util/keyed-mutex.js";
import { botDesignRequest, parseBotDesign } from "../src/workspace/bot-designer.js";
import { outputName, validatePath } from "../src/workspace/delivery.js";
import type { Invocation } from "../src/workspace/model.js";
import { reviewGrant, reviewRequest } from "../src/workspace/reflection.js";
import { UNLIMITED_CALL_TIMEOUT_MS } from "../src/workspace/runner.js";
import { Workspace, type Dependencies } from "../src/workspace/service.js";
import { brief, draft, emptyBoard, manage, teamPlan, type Board, type Run } from "../src/workspace/state.js";
import { SpaceStore } from "../src/workspace/store.js";
import { evidence } from "../src/workspace/verification.js";
import { projectFixture } from "./fixtures/host.js";

const binding = { providerId: "provider", modelId: "model", baseUrl: "https://local.invalid" };

describe("workspace backend bugfixes and optimizations", () => {
  it("1. strips Markdown code fences cleanly in verification.evidence and parseBotDesign", () => {
    const board = emptyBoard("p");
    const run = draft(teamPlan(board, { ...binding, teamId: "dev", goal: "Write hello", criteria: ["contains:hello"] }));
    run.artifact = "hello world";

    const fencedVerdict = '```json\n{"summary":"完整包含目标关键词","checks":[{"pass":true,"evidence":"原文首行包含 hello"}]}\n```';
    const parsed = evidence(run, fencedVerdict);
    expect(parsed.passed).toBe(true);
    expect(parsed.summary).toBe("完整包含目标关键词");
    expect(parsed.items).toEqual(["✓ contains:hello · 文本检查通过 · 原文首行包含 hello"]);

    const plainFence = '```\n{"checks":[{"pass":true,"evidence":"Found hello"}]}\n```';
    expect(evidence(run, plainFence)).toMatchObject({ passed: true, summary: "Found hello" });

    const role = { name: "代码审查官", prompt: "只读审查变更风险。", skill: "核对边界条件。" };
    expect(parseBotDesign(`\`\`\`json\n${JSON.stringify(role)}\n\`\`\``)).toEqual(role);
    expect(parseBotDesign(`\`\`\`JSON\r\n${JSON.stringify(role)}\r\n\`\`\``)).toEqual(role);
    expect(parseBotDesign(`\`\`\`\n${JSON.stringify(role)}\n\`\`\``)).toEqual(role);
    expect(() => parseBotDesign(`prefix text \`\`\`json\n${JSON.stringify(role)}\n\`\`\``)).toThrow();
  });

  it("2. passes original file to merge/test/review and preserves concise summary in test/review steps", async () => {
    const { config, project } = await projectFixture("workspace-fix-original-");
    await writeFile(join(project, "spec.md"), "ORIGINAL_HEADER\nkeep-me");
    const calls: Invocation[] = [];
    let reviewCount = 0;
    const service = new Workspace({
      dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
      ask: async request => {
        calls.push(request);
        switch (request.kind) {
          case "plan": return { text: "Preserve original header and add summary", tokens: 10 };
          case "write": return { text: "ORIGINAL_HEADER\nkeep-me\nADDED_BY_" + request.bot.id, tokens: 10 };
          case "merge": return { text: "ORIGINAL_HEADER\nkeep-me\nMERGED_OK", tokens: 10 };
          case "test": return {
            text: '```json\n{"checks":[{"pass":true,"evidence":"保留了 ORIGINAL_HEADER 与 MERGED_OK"}]}\n```',
            tokens: 10
          };
          case "review": {
            reviewCount++;
            if (reviewCount === 1) {
              return {
                text: '```json\n{"summary":"缺少尾部说明，需补充","checks":[{"pass":false,"evidence":"未覆盖边界说明"}]}\n```',
                tokens: 10
              };
            }
            return {
              text: '```json\n{"summary":"与原文一致且无回归","checks":[{"pass":true,"evidence":"无删改原有段落"}]}\n```',
              tokens: 10
            };
          }
          default: return { text: "ok", tokens: 5 };
        }
      }
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => service.apply("owner", {
      projectId: "p", action, key: crypto.randomUUID(), expectedRevision: (await read()).revision, ...fields
    });
    try {
      const writer2 = (await apply("bot", { name: "Writer2", prompt: "Second writer" })).bots[0]!.id;
      await apply("team", { id: "dev", name: "Four", coordinator: "dev", members: ["dev", "qa", "review", writer2] });
      const { id } = (await apply("draft", {
        ...binding, teamId: "dev", parallel: true, path: "spec.md",
        goal: "Update spec", criteria: ["contains:MERGED_OK"]
      })).runs[0]!;
      await apply("start", { id });
      await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 5000 }).toBe("approval");
      const ready = (await read()).runs[0]!;

      for (const stage of ["write", "merge", "test", "review"] as const) {
        const stageCall = calls.find(c => c.kind === stage)!;
        expect(stageCall.data).toMatchObject({ original: "ORIGINAL_HEADER\nkeep-me" });
      }
      const reviewSteps = ready.steps.filter(s => s.kind === "review");
      expect(reviewSteps[0]?.passed).toBe(false);
      expect(reviewSteps[0]?.text).toBe("需返工：缺少尾部说明，需补充");
      expect(reviewSteps[1]?.passed).toBe(true);
      expect(reviewSteps[1]?.text).toBe("通过：与原文一致且无回归");
      expect(reviewSteps[1]?.evidence).toHaveLength(1);
      const testSteps = ready.steps.filter(s => s.kind === "test");
      expect(testSteps[0]?.text).toBe("通过：保留了 ORIGINAL_HEADER 与 MERGED_OK");

      // Rework received the reviewer's explicit summary as priorIssues.
      const secondWrite = calls.filter(c => c.kind === "write")[2]!;
      expect((secondWrite.data as { priorIssues: string }).priorIssues).toContain("缺少尾部说明，需补充");

      const accepted = (await apply("accept", { id, digest: ready.digest })).runs[0]!;
      expect(accepted.status).toBe("completed");
    } finally { await service.close(); }
  });

  it("3a-b. lifts finite-budget stage output ceiling above 4096 and raises send/designBot limit to 4096", async () => {
    const { config, project } = await projectFixture("workspace-fix-limits-");
    const calls: Invocation[] = [];
    const service = new Workspace({
      dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
      ask: async request => {
        calls.push(request);
        if (request.kind === "design") return { text: JSON.stringify({ name: "Helper", prompt: "Help", skill: "Check" }), tokens: 20 };
        if (request.kind === "chat") return { text: "reply", tokens: 10 };
        return { text: request.kind === "plan" ? "plan" : "PASS", tokens: 100 };
      }
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => service.apply("owner", {
      projectId: "p", action, key: crypto.randomUUID(), expectedRevision: (await read()).revision, ...fields
    });
    try {
      const topicId = (await apply("topic", { name: "Chief", botId: "pi-chief" })).topics[0]!.id;
      await apply("send", { ...binding, topicId, text: "Design a bot" });
      await expect.poll(async () => (await read()).topics[0]?.messages.length).toBe(2);
      expect(calls.find(c => c.kind === "chat")?.limit).toBe(4096);

      await apply("designBot", { ...binding, topicId });
      await expect.poll(async () => (await read()).botDesign?.status).toBe("ready");
      expect(calls.find(c => c.kind === "design")?.limit).toBe(4096);
      expect(botDesignRequest(await read(), { ...binding, topicId }).limit).toBe(4096);

      // Finite 64k budget gets up to 16,384 output tokens (not capped at 4096).
      const big = (await apply("draft", {
        ...binding, dispatch: "direct", botId: "dev", goal: "Write", criteria: ["contains:PASS"], maxTokens: 64_000
      })).runs[0]!;
      await apply("start", { id: big.id });
      await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
      const planCall = calls.find(c => c.kind === "plan")!;
      const writeCall = calls.find(c => c.kind === "write")!;
      expect(planCall.limit).toBe(16_384);
      expect(writeCall.limit).toBe(16_384);

      // Smaller finite budget still respects remaining / requests.length without over-reserving.
      const tight = (await apply("draft", {
        ...binding, dispatch: "direct", botId: "dev", goal: "Small", criteria: ["contains:PASS"], maxTokens: 8_000
      })).runs[0]!;
      await apply("start", { id: tight.id });
      await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
      const tightPlan = calls.filter(c => c.kind === "plan").at(-1)!;
      expect(tightPlan.limit).toBeGreaterThan(4096);
      expect(tightPlan.limit).toBeLessThan(8_000);
    } finally { await service.close(); }
  });

  it("3c. enforces per-call upstream safety timeout on maxSeconds=0 without leaking concurrency slots", async () => {
    const { config, project } = await projectFixture("workspace-fix-timeout-");
    let capturedSignal: AbortSignal | undefined;
    let resolveSignal!: () => void;
    const signalReady = new Promise<void>(resolve => { resolveSignal = resolve; });
    const commitWaiters = new Set<() => void>();
    const wakeCommits = () => {
      for (const resolve of commitWaiters) resolve();
      commitWaiters.clear();
    };
    let callIndex = 0;
    const service = new Workspace({
      dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => { wakeCommits(); },
      ask: async ({ kind }, signal) => {
        callIndex++;
        if (callIndex === 1) {
          capturedSignal = signal;
          resolveSignal();
          return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
        return { text: kind === "plan" ? "plan" : "PASS", tokens: 10 };
      }
    });
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => service.apply("owner", {
      projectId: "p", action, key: crypto.randomUUID(), expectedRevision: (await read()).revision, ...fields
    });
    const waitStatus = async (status: Run["status"]) => {
      while ((await read()).runs[0]?.status !== status) {
        await new Promise<void>(resolve => commitWaiters.add(resolve));
      }
      return (await read()).runs[0]!;
    };
    service.start();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const { id } = (await apply("draft", {
        ...binding, dispatch: "direct", botId: "dev", goal: "Hung provider", criteria: ["contains:PASS"],
        maxSeconds: 0, maxTokens: 0, maxRequests: 0
      })).runs[0]!;
      await apply("start", { id });
      await signalReady;
      expect(capturedSignal).toBeDefined();
      expect(capturedSignal!.aborted).toBe(false);

      vi.advanceTimersByTime(UNLIMITED_CALL_TIMEOUT_MS - 1);
      expect(capturedSignal!.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(capturedSignal!.aborted).toBe(true);

      const paused = await waitStatus("paused");
      expect(paused.status).toBe("paused");
      expect(paused.startedAt).toBe(0);

      // Concurrency slot was released: resuming succeeds cleanly on the next call.
      await apply("resume", { id });
      const ready = await waitStatus("approval");
      expect(ready.status).toBe("approval");
    } finally {
      await service.close();
      vi.useRealTimers();
    }
  });

  it("3d. crash recovery on startup does not charge offline downtime to run.elapsed", async () => {
    const { config, project } = await projectFixture("workspace-fix-crash-clock-");
    const realNow = Date.now();
    const store = new SpaceStore(config.dataDir, async () => {});
    store.open();
    const scope = { owner: "owner", projectId: "p" };
    const board = store.read(scope);
    const run = draft(teamPlan(board, {
      ...binding, dispatch: "direct", botId: "dev", goal: "Recover cleanly", criteria: ["contains:PASS"], maxSeconds: 60
    }));
    run.status = "running";
    run.elapsed = 5_000;
    run.startedAt = realNow - 6 * 3600_000; // Offline for 6 hours!
    board.runs.unshift(run);
    store.commit(scope, board);
    store.close();

    const service = new Workspace({
      dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
      ask: async ({ kind }) => ({ text: kind === "plan" ? "plan" : "PASS", tokens: 10 })
    });
    service.start();
    try {
      const recovered = (await service.read("owner", "p")).runs[0]!;
      expect(recovered.status).toBe("uncertain");
      expect(recovered.startedAt).toBe(0);
      expect(recovered.elapsed).toBe(5_000);

      // Resuming still has 55 seconds left instead of immediately hitting budget!
      await service.apply("owner", {
        projectId: "p", action: "resume", id: run.id, key: crypto.randomUUID(),
        expectedRevision: (await service.read("owner", "p")).revision
      });
      await expect.poll(async () => (await service.read("owner", "p")).runs[0]?.status, { timeout: 4000 }).toBe("approval");
    } finally { await service.close(); }
  });

  it("4. edit applies path, parallel, modelId, and baseUrl changes without requiring teamId or providerId", async () => {
    const { config, project } = await projectFixture("workspace-fix-edit-");
    const service = new Workspace({
      dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
      ask: async () => ({ text: "unused", tokens: 1 })
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => service.apply("owner", {
      projectId: "p", action, key: crypto.randomUUID(), expectedRevision: (await read()).revision, ...fields
    });
    try {
      const writer2 = (await apply("bot", { name: "Extra", prompt: "Write" })).bots[0]!.id;
      await apply("team", { id: "dev", name: "Four", coordinator: "dev", members: ["dev", "qa", "review", writer2] });
      const { id } = (await apply("draft", {
        ...binding, teamId: "dev", goal: "Draft", criteria: ["contains:ok"], path: "a.md", parallel: false
      })).runs[0]!;

      // Edit ONLY path
      let run = (await apply("edit", { id, path: "b.md" })).runs[0]!;
      expect(run).toMatchObject({ path: "b.md", parallel: false, teamId: "dev", ...binding, taskRevision: 1 });

      // Edit ONLY parallel
      run = (await apply("edit", { id, parallel: true })).runs[0]!;
      expect(run).toMatchObject({ path: "b.md", parallel: true, teamId: "dev", ...binding, taskRevision: 2 });

      // Edit ONLY modelId
      run = (await apply("edit", { id, modelId: "model-v2" })).runs[0]!;
      expect(run).toMatchObject({ path: "b.md", parallel: true, providerId: binding.providerId, baseUrl: binding.baseUrl, modelId: "model-v2", taskRevision: 3 });

      // Edit ONLY baseUrl
      run = (await apply("edit", { id, baseUrl: "https://other.invalid" })).runs[0]!;
      expect(run).toMatchObject({ baseUrl: "https://other.invalid", modelId: "model-v2", providerId: binding.providerId, taskRevision: 4 });

      // Clear path to document-only
      run = (await apply("edit", { id, path: "" })).runs[0]!;
      expect(run).toMatchObject({ path: "", taskRevision: 5 });

      // Invalid path is rejected
      await expect(apply("edit", { id, path: "../escape.md" })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });

      // Direct run (1 member) rejects parallel=true
      const solo = (await apply("draft", {
        ...binding, dispatch: "direct", botId: "dev", goal: "Solo", criteria: ["contains:ok"]
      })).runs[0]!;
      await expect(apply("edit", { id: solo.id, parallel: true })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    } finally { await service.close(); }
  });

  it("5. truncates long .proposal filenames safely within the 200-byte path limit and delivers cleanly", async () => {
    const { config, project } = await projectFixture("workspace-fix-proposal-");
    const longCjk = "文档".repeat(32) + ".md"; // 64*3 + 3 = 195 bytes (valid <= 200), + .8char.proposal = 213 bytes!
    expect(Buffer.byteLength(longCjk)).toBe(195);
    validatePath(longCjk);
    await writeFile(join(project, longCjk), "existing content");

    // Unit-check emoji / surrogate safety too.
    const emojiRun = { id: "abcdef12-3456-7890-abcd-ef1234567890", path: "🚀".repeat(48) + ".txt", baseline: "abc:def" } as Run;
    const emojiOut = outputName(emojiRun);
    expect(Buffer.byteLength(emojiOut)).toBeLessThanOrEqual(200);
    expect(emojiOut.endsWith(".txt.abcdef12.proposal")).toBe(true);
    expect(() => validatePath(emojiOut)).not.toThrow();

    const service = new Workspace({
      dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
      ask: async ({ kind }) => ({
        text: kind === "plan" ? "plan" : kind === "write" ? "updated PASS" :
          JSON.stringify({ checks: [{ pass: true, evidence: "Contains PASS" }] }),
        tokens: 10
      })
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => service.apply("owner", {
      projectId: "p", action, key: crypto.randomUUID(), expectedRevision: (await read()).revision, ...fields
    });
    try {
      const { id } = (await apply("draft", {
        ...binding, teamId: "dev", path: longCjk, goal: "Update", criteria: ["contains:PASS"]
      })).runs[0]!;
      await apply("start", { id });
      await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 5000 }).toBe("approval");
      const ready = (await read()).runs[0]!;
      const target = outputName(ready);
      expect(Buffer.byteLength(target)).toBeLessThanOrEqual(200);
      expect(target.endsWith(`.md.${ready.id.slice(0, 8)}.proposal`)).toBe(true);
      expect(() => validatePath(target)).not.toThrow();

      const completed = (await apply("accept", { id, digest: ready.digest })).runs[0]!;
      expect(completed.status).toBe("completed");
      expect(await readFile(join(project, target), "utf8")).toBe("updated PASS");
      expect(await readFile(join(project, longCjk), "utf8")).toBe("existing content");
    } finally { await service.close(); }
  });

  it("6. rejects or skips send, designBot, and IdleReviews BEFORE calling ask when board lacks size headroom", async () => {
    const { config, project } = await projectFixture("workspace-fix-preflight-");
    let askCalls = 0;
    const deps: Dependencies = {
      dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
      ask: async () => { askCalls++; return { text: "paid reply", tokens: 50 }; }
    };
    const store = new SpaceStore(config.dataDir, async () => {});
    store.open();
    const scope = { owner: "owner", projectId: "p" };
    const board = store.read(scope);
    manage(board, { action: "topic", name: "Chief", botId: board.chiefId });
    const topicId = board.topics[0]!.id;
    board.topics[0]!.messages.push({ id: "u1", author: "user", text: "Need a bot", at: 1, tokens: 0 });
    // Fill board to ~650 KB (under 670 KB commit limit, but above 637 KB designBot headroom and 600 KB review limit).
    const filler = draft(teamPlan(board, { ...binding, dispatch: "direct", botId: "dev", goal: "Big", criteria: ["contains:x"] }));
    filler.status = "completed";
    filler.artifact = "x".repeat(648_000);
    board.runs.unshift(filler);
    store.commit(scope, board);
    store.close();

    let service = new Workspace(deps);
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => service.apply("owner", {
      projectId: "p", action, key: crypto.randomUUID(), expectedRevision: (await read()).revision, ...fields
    });
    try {
      // designBot rejects synchronously with PAYLOAD_TOO_LARGE before invoking ask.
      await expect(apply("designBot", { ...binding, topicId })).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
      expect(askCalls).toBe(0);

      // idleReview rejects synchronously when board is limited (>600 KB).
      await expect(apply("idleReview", {
        ...binding, enabled: true, minutes: 60, intervalMinutes: 5, count: 1, maxTokens: 64_000
      })).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
      expect(askCalls).toBe(0);

      // Push board past 670 KB (e.g. from runs up to 860 KB) -> send rejects synchronously before invoking ask.
      await service.close();
      const s2 = new SpaceStore(config.dataDir, async () => {});
      s2.open();
      const b2 = s2.read(scope);
      b2.runs[0]!.artifact = "x".repeat(680_000);
      s2.commit(scope, b2);
      s2.close();

      service = new Workspace(deps);
      service.start();
      await expect(apply("send", { ...binding, topicId, text: "hello" })).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
      expect(askCalls).toBe(0);

      // Grant idleReview while board is small, then grow board past 600 KB before due() fires -> IdleReviews skips ask.
      await service.close();
      const s3 = new SpaceStore(config.dataDir, async () => {});
      s3.open();
      const b3 = s3.read(scope);
      b3.runs[0]!.artifact = "small";
      s3.commit(scope, b3);
      s3.close();

      service = new Workspace(deps);
      service.start();
      await apply("idleReview", { ...binding, enabled: true, minutes: 60, intervalMinutes: 5, count: 1, maxTokens: 64_000 });
      const s4 = new SpaceStore(config.dataDir, async () => {});
      s4.open();
      const b4 = s4.read(scope);
      b4.runs[0]!.artifact = "x".repeat(610_000);
      s4.commit(scope, b4);
      s4.close();

      await service.due(Date.now() + 10 * 60_000);
      expect(askCalls).toBe(0);
    } finally { await service.close(); }
  });

  it("7. gates cross-project stopOnRemoval, records 0 tokens on interrupted/failed reflection, and uses board Chief bot", async () => {
    const { config, project } = await projectFixture("workspace-fix-idle-");
    let holdReview: ((reject: boolean) => void) | undefined;
    let lastReflectRequest: Invocation | undefined;
    let failNextReflect = false;
    const service = new Workspace({
      dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
      ask: async (request, signal) => {
        if (request.kind === "reflect") {
          lastReflectRequest = request;
          if (failNextReflect) throw new Error("upstream 500");
          return new Promise((resolve, reject) => {
            holdReview = (shouldReject: boolean) => {
              if (shouldReject) reject(new Error("aborted"));
              else resolve({ text: JSON.stringify({ analysis: "ok", lesson: "l", revision: "" }), tokens: 42 });
            };
            signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        return { text: request.kind === "plan" ? "plan" : "PASS", tokens: 10 };
      }
    });
    service.start();
    const read = (projectId = "proj-b") => service.read("owner", projectId);
    const apply = async (projectId: string, action: string, fields: object) => service.apply("owner", {
      projectId, action, key: crypto.randomUUID(), expectedRevision: (await read(projectId)).revision, ...fields
    });
    const tick = (minutes: number) => service.due(Date.now() + minutes * 60_000);
    const gateSpy = vi.spyOn(KeyedMutex.prototype, "run");
    try {
      // Customize the project Chief bot and verify reviewRequest picks it up (and falls back when absent).
      await apply("", "bot", { id: "pi-chief", name: "自定义首席", prompt: "严格核对边界与回归。", skill: "列出可验证证据。" });
      const customBot = (await apply("", "bot", { name: "Removable", prompt: "Worker" })).bots[0]!;
      const boardWithCustomChief = await read("proj-b");
      const sampleRun = draft(teamPlan(boardWithCustomChief, {
        ...binding, dispatch: "direct", botId: customBot.id, goal: "Check chief", criteria: ["contains:PASS"]
      }));
      const policy = reviewGrant({ owner: "owner", projectId: "proj-b" }, {
        ...binding, minutes: 60, intervalMinutes: 5, count: 2, maxTokens: 64_000
      }, undefined).policy;
      const withChief = reviewRequest(sampleRun, policy, true, boardWithCustomChief);
      expect(withChief.bot).toMatchObject({ id: "pi-chief", name: "自定义首席", prompt: "严格核对边界与回归。", skill: "列出可验证证据。" });
      const fallback = reviewRequest(sampleRun, policy, true);
      expect(fallback.bot).toMatchObject({ id: "pi-chief", name: "Pi" });

      // Run a task with customBot in proj-b, accept it, enable review for customBot.
      const { id: runId } = (await apply("proj-b", "draft", {
        ...binding, dispatch: "direct", botId: customBot.id, goal: "Deliver", criteria: ["contains:PASS"]
      })).runs[0]!;
      await apply("proj-b", "start", { id: runId });
      await expect.poll(async () => (await read("proj-b")).runs[0]?.status).toBe("approval");
      await apply("proj-b", "accept", { id: runId, digest: (await read("proj-b")).runs[0]!.digest });
      await apply("proj-b", "reviewSetting", { target: "bot", id: customBot.id, scope: "review", enabled: true });
      await apply("proj-b", "idleReview", { ...binding, enabled: true, minutes: 60, intervalMinutes: 5, count: 3, maxTokens: 64_000 });

      // Trigger reflection in proj-b and verify custom Chief bot was passed in invocation.
      await tick(10);
      await expect.poll(() => !!holdReview).toBe(true);
      expect(lastReflectRequest?.bot).toMatchObject({ id: "pi-chief", name: "自定义首席", prompt: "严格核对边界与回归。" });
      expect((await read("proj-b")).runs[0]?.reflection).toMatchObject({ status: "running", tokens: 0 });

      // Delete customBot from Settings (projectId: "") -> stopOnRemoval MUST acquire project:owner:proj-b gate!
      gateSpy.mockClear();
      await apply("", "remove", { target: "bot", id: customBot.id });
      expect(gateSpy.mock.calls.some(([key]) => key === "project:owner:proj-b")).toBe(true);
      const interrupted = (await read("proj-b")).runs[0]?.reflection;
      expect(interrupted).toMatchObject({ status: "interrupted", tokens: 0 });

      // Also verify failed reflection before returning tokens records 0 (NOT phantom 64,000!).
      const { id: run2 } = (await apply("proj-b", "draft", {
        ...binding, dispatch: "direct", botId: "dev", goal: "Fail reflect", criteria: ["contains:PASS"]
      })).runs[0]!;
      await apply("proj-b", "start", { id: run2 });
      await expect.poll(async () => (await read("proj-b")).runs[0]?.status).toBe("approval");
      await apply("proj-b", "accept", { id: run2, digest: (await read("proj-b")).runs[0]!.digest });
      failNextReflect = true;
      await tick(20);
      await expect.poll(async () => (await read("proj-b")).runs[0]?.reflection?.status).toBe("failed");
      expect((await read("proj-b")).runs[0]?.reflection?.tokens).toBe(0);
    } finally {
      gateSpy.mockRestore();
      holdReview?.(true);
      await service.close();
    }
  });

  it("8. balances memory selection across scopes without leaking private memories", () => {
    const board = emptyBoard("p");
    manage(board, { action: "topic", name: "Private chat", botId: "dev" });
    const topicId = board.topics[0]!.id;

    // Add narrower memories first (older), then flood with 14 newer project memories.
    manage(board, { action: "memory", scope: "topic", target: topicId, text: "topic-1" });
    manage(board, { action: "memory", scope: "topic", target: topicId, text: "topic-2" });
    manage(board, { action: "memory", scope: "bot", target: "dev", text: "bot-1" });
    manage(board, { action: "memory", scope: "bot", target: "dev", text: "bot-2" });
    manage(board, { action: "memory", scope: "personal", text: "personal-1" });
    manage(board, { action: "memory", scope: "personal", text: "personal-2" });
    for (let i = 1; i <= 14; i++) {
      manage(board, { action: "memory", scope: "project", text: `project-${i}` });
    }

    // Private chat: all four scopes represented within the 12-item cap, newest first per scope.
    const privateMemories = brief(board, "dev", topicId, true);
    expect(privateMemories).toHaveLength(12);
    expect(privateMemories.slice(0, 6)).toEqual(["topic-2", "topic-1", "bot-2", "bot-1", "personal-2", "personal-1"]);
    expect(privateMemories.slice(6)).toEqual(["project-14", "project-13", "project-12", "project-11", "project-10", "project-9"]);

    // Non-private (task/group): topic memories are NOT starved, while bot & personal stay strictly excluded!
    const groupMemories = brief(board, "dev", topicId, false);
    expect(groupMemories).toHaveLength(12);
    expect(groupMemories.slice(0, 2)).toEqual(["topic-2", "topic-1"]);
    expect(groupMemories.slice(2)).toHaveLength(10);
    expect(groupMemories.some(text => text.startsWith("bot-") || text.startsWith("personal-"))).toBe(false);
  });
});
