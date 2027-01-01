import { execFile } from "node:child_process";
import { createServer } from "node:http";
import { mkdir, readdir, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import { EventJournal, type HostEvent } from "../src/events/journal.js";
import { ProviderStore } from "../src/providers/store.js";
import { validateParams } from "../src/server/contract.js";
import { HostService } from "../src/server/host-service.js";
import { uuid } from "../src/util/id.js";
import { WorkspaceApprovalManager, type LiveRunPolicy } from "../src/workspace/approval.js";
import { workspaceModel, type Invocation } from "../src/workspace/model.js";
import { Workspace } from "../src/workspace/service.js";
import type { ActiveActorState, Board, Run } from "../src/workspace/state.js";
import {
  classifyToolRisk,
  MUTATING_TOOLS,
  READ_ONLY_TOOLS,
  summarizeToolInput,
  toolsForStep,
  validateToolCallBoundary
} from "../src/workspace/tool-guard.js";
import { pairOwner, projectFixture } from "./fixtures/host.js";
import { makeTempDirectory } from "./fixtures/scenarios.js";

const execFileAsync = promisify(execFile);
const modelBinding = { providerId: "provider", baseUrl: "https://local.invalid", modelId: "model" };

type ScriptedStep =
  | { type: "text"; chunks: string[]; usage?: { prompt: number; completion: number } }
  | { type: "tool"; id: string; name: string; args: Record<string, unknown>; preamble?: string; usage?: { prompt: number; completion: number } }
  | { type: "hang" };

async function startScriptedOpenAIServer(steps: ScriptedStep[]) {
  let index = 0;
  const authHeaders: Array<string | undefined> = [];
  const bodies: Array<Record<string, unknown>> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
    bodies.push(body);
    authHeaders.push(req.headers.authorization);
    const step = steps[index++] ?? { type: "text", chunks: ["done"] };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (step.type === "hang") {
      res.write(": waiting\n\n");
      return;
    }
    const writeChunk = (delta: unknown, finish: string | null = null) => {
      res.write(`data: ${JSON.stringify({
        id: `chatcmpl_${index}`,
        object: "chat.completion.chunk",
        created: 1,
        model: "fixture",
        choices: [{ index: 0, delta, finish_reason: finish }]
      })}\n\n`);
    };
    if (step.type === "tool") {
      if (step.preamble) writeChunk({ role: "assistant", content: step.preamble });
      writeChunk({
        role: "assistant",
        tool_calls: [{
          index: 0,
          id: step.id,
          type: "function",
          function: { name: step.name, arguments: JSON.stringify(step.args) }
        }]
      });
      writeChunk({}, "tool_calls");
    } else {
      for (let i = 0; i < step.chunks.length; i++) {
        writeChunk({ ...(i === 0 ? { role: "assistant" } : {}), content: step.chunks[i] });
      }
      writeChunk({}, "stop");
    }
    const promptTokens = step.usage?.prompt ?? 10;
    const completionTokens = step.usage?.completion ?? 5;
    res.write(`data: ${JSON.stringify({
      id: `chatcmpl_${index}`,
      object: "chat.completion.chunk",
      created: 1,
      model: "fixture",
      choices: [],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens }
    })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    authHeaders,
    bodies,
    requestCount: () => index,
    close: () => new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close(err => (err ? reject(err) : resolve()));
    })
  };
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

describe("Bots 2.0 Phase B2 — Streaming, Real Tools & Graded Approvals", () => {
  it("1. enforces tool-guard step matrix, parallel coding downgrade, path jail, sensitive files, and bash risk classification", async () => {
    // Step/policy matrix.
    expect(toolsForStep("reflect", "coding")).toEqual([]);
    expect(toolsForStep("design", "coding")).toEqual([]);
    expect(toolsForStep("chat", "none", { chatReadOnlyTools: false })).toEqual([]);
    expect(toolsForStep("chat", "none", { chatReadOnlyTools: true })).toEqual([...READ_ONLY_TOOLS]);
    for (const stage of ["plan", "write", "merge", "test", "review"] as const) {
      expect(toolsForStep(stage, "none")).toEqual([]);
      expect(toolsForStep(stage, "read_only")).toEqual([...READ_ONLY_TOOLS]);
    }
    expect(toolsForStep("plan", "coding")).toEqual([...READ_ONLY_TOOLS]);
    expect(toolsForStep("review", "coding")).toEqual([...READ_ONLY_TOOLS]);
    expect(toolsForStep("test", "coding")).toEqual([...READ_ONLY_TOOLS, "bash"]);
    expect(toolsForStep("write", "coding", { parallelBatchSize: 1 })).toEqual([...READ_ONLY_TOOLS, ...MUTATING_TOOLS]);
    expect(toolsForStep("write", "coding", { parallelBatchSize: 2 })).toEqual([...READ_ONLY_TOOLS]);
    expect(toolsForStep("merge", "coding")).toEqual([...READ_ONLY_TOOLS, ...MUTATING_TOOLS]);

    // Path jail & symlink / privateRoots / sensitive files.
    const root = await realpath(await makeTempDirectory("b2-tool-guard-"));
    const cwd = join(root, "repo");
    const outside = join(root, "outside");
    const priv = join(cwd, "private-host");
    await mkdir(join(cwd, "src"), { recursive: true });
    await mkdir(join(cwd, ".git"), { recursive: true });
    await mkdir(outside, { recursive: true });
    await mkdir(priv, { recursive: true });
    await writeFile(join(cwd, "src", "app.ts"), "export const ok = true;\n");
    await writeFile(join(cwd, ".env"), "SECRET=1\n");
    await writeFile(join(cwd, ".env.local"), "SECRET=2\n");
    await writeFile(join(cwd, ".git", "config"), "[core]\n");
    await writeFile(join(outside, "secret.txt"), "outside\n");
    await symlink(outside, join(cwd, "src", "linkdir"));
    await symlink(join(outside, "secret.txt"), join(cwd, "src", "linkfile.txt"));
    await symlink(join(outside, "nonexistent.txt"), join(cwd, "src", "dangling.txt"));

    const allTools = [...READ_ONLY_TOOLS, ...MUTATING_TOOLS];
    // Allowed normal reads/writes inside cwd.
    expect((await validateToolCallBoundary("read", { path: "src/app.ts" }, allTools, cwd, [priv])).allowed).toBe(true);
    expect((await validateToolCallBoundary("write", { path: "src/new/nested.ts", content: "hi" }, allTools, cwd, [priv])).allowed).toBe(true);
    expect((await validateToolCallBoundary("ls", {}, allTools, cwd, [priv])).allowed).toBe(true);
    expect((await validateToolCallBoundary("grep", { pattern: "ok" }, allTools, cwd, [priv])).allowed).toBe(true);
    expect((await validateToolCallBoundary("find", { pattern: "*.ts" }, allTools, cwd, [priv])).allowed).toBe(true);

    // Denied: tool not in allowedTools, missing required path.
    expect((await validateToolCallBoundary("edit", { path: "src/app.ts" }, READ_ONLY_TOOLS, cwd, [priv])).allowed).toBe(false);
    expect((await validateToolCallBoundary("read", {}, allTools, cwd, [priv])).allowed).toBe(false);
    expect((await validateToolCallBoundary("write", {}, allTools, cwd, [priv])).allowed).toBe(false);

    // Denied: traversal, absolute escape, symlink escape, dangling symlink, privateRoots, sensitive files.
    for (const badPath of [
      "../outside/secret.txt",
      "~/private.txt",
      "file:///tmp/private.txt",
      join(outside, "secret.txt"),
      "src/linkdir/secret.txt",
      "src/linkdir/newfile.txt",
      "src/linkfile.txt",
      "src/dangling.txt",
      "private-host/token.txt",
      ".env",
      ".env.local",
      "certs/server.pem",
      "tls/api.key",
      "keystore/bundle.p12",
      "keystore/bundle.pfx",
      "keys/id_rsa",
      "keys/id_ed25519",
      ".git/config",
      ".git/credentials",
      "config/app.secret",
      "config/secrets.json"
    ]) {
      const verdict = await validateToolCallBoundary("read", { path: badPath }, allTools, cwd, [priv]);
      expect(verdict.allowed, `expected ${badPath} to be rejected`).toBe(false);
    }

    // Bash boundary checks.
    expect((await validateToolCallBoundary("bash", { command: "" }, allTools, cwd, [priv])).allowed).toBe(false);
    expect((await validateToolCallBoundary("bash", { command: "   " }, allTools, cwd, [priv])).allowed).toBe(false);
    expect((await validateToolCallBoundary("bash", { command: `cat ${priv}/token.txt` }, allTools, cwd, [priv])).allowed).toBe(false);
    expect((await validateToolCallBoundary("bash", { command: "pnpm test" }, allTools, cwd, [priv])).allowed).toBe(true);
    expect((await validateToolCallBoundary("bash", { command: "pnpm test" }, READ_ONLY_TOOLS, cwd, [priv])).allowed).toBe(false);
    expect((await validateToolCallBoundary("bash", { command: "cat .env.local" }, allTools, cwd, [priv])).allowed).toBe(false);

    // Input summary redaction & length cap.
    const longRedacted = summarizeToolInput("bash", {
      command: `curl -H "Authorization: Bearer sk-proj-secret1234567890" ${"a".repeat(400)}`
    });
    expect(longRedacted.length).toBeLessThanOrEqual(256);
    expect(longRedacted).not.toContain("sk-proj-secret1234567890");
    expect(longRedacted).toContain("[REDACTED]");

    // Risk classification.
    expect(classifyToolRisk("read", { path: "src/app.ts" })).toBe("low");
    expect(classifyToolRisk("grep", { pattern: "foo" })).toBe("low");
    expect(classifyToolRisk("edit", { path: "src/app.ts" })).toBe("medium");
    expect(classifyToolRisk("write", { path: "src/app.ts" })).toBe("medium");
    expect(classifyToolRisk("bash", { command: "pnpm test" })).toBe("medium");
    expect(classifyToolRisk("bash", { command: "git status && echo ok > /dev/null" })).toBe("medium");
    for (const highCmd of [
      "rm -rf dist",
      "git push origin main",
      "git reset --hard HEAD~1",
      "sudo ls",
      "curl https://example.com",
      "wget https://example.com/a",
      "ssh user@host",
      "scp a host:/tmp",
      "chmod 777 file",
      "chown root file",
      "kill -9 1234",
      "dd if=/dev/zero of=disk.img",
      "mkfs.ext4 /dev/sda1",
      "echo pwn > /etc/hosts",
      "echo pwn >> ../escape.txt",
      "echo pwn > ~/.zshrc"
    ]) {
      expect(classifyToolRisk("bash", { command: highCmd }), highCmd).toBe("high");
    }
  });

  it("2. enforces WorkspaceApprovalManager read-only auto-approval, ask/allow_once/allow_task/deny, auto mode, live syncPolicy & supersede", async () => {
    const cwd = await realpath(await makeTempDirectory("b2-approval-"));
    await writeFile(join(cwd, "main.ts"), "export const x = 1;\n");
    const events: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    const manager = new WorkspaceApprovalManager(async (kind, payload) => {
      events.push({ kind, payload });
    });

    let livePolicy: LiveRunPolicy = { toolPolicy: "coding", approvalMode: "ask", taskRevision: 0, active: true };
    const baseCtx = {
      projectId: "proj-1",
      runId: "run-1",
      topicId: "topic-1",
      stepId: "step-1",
      botId: "dev",
      botName: "全栈开发",
      allowedTools: [...READ_ONLY_TOOLS, ...MUTATING_TOOLS],
      cwd,
      privateRoots: [],
      taskRevision: 0,
      getPolicy: () => livePolicy
    };

    // Read-only tool auto-approves with zero prompts.
    await expect(manager.request({ ...baseCtx, toolName: "read", input: { path: "main.ts" } })).resolves.toBe(true);
    expect(events).toHaveLength(0);

    // Boundary-denied call returns false immediately without prompting.
    await expect(manager.request({ ...baseCtx, toolName: "read", input: { path: ".env" } })).resolves.toBe(false);
    expect(events).toHaveLength(0);

    // Mutating tool in ask mode -> pending -> deny.
    const denyPromise = manager.request({ ...baseCtx, toolName: "bash", input: { command: "rm -rf build" } });
    await expect.poll(() => manager.pendingForProject("proj-1").length).toBe(1);
    const pendingDeny = manager.pendingForProject("proj-1")[0]!;
    expect(pendingDeny).toMatchObject({ toolName: "bash", risk: "high", botId: "dev", runId: "run-1" });
    // Revision mismatch throws APPROVAL_STALE.
    await expect(manager.respond("proj-1", {
      approvalId: pendingDeny.approvalId,
      decision: "deny",
      expectedRevision: pendingDeny.revision + 99
    })).rejects.toMatchObject({ code: "APPROVAL_STALE" });
    // Wrong project throws NOT_FOUND.
    await expect(manager.respond("other-proj", {
      approvalId: pendingDeny.approvalId,
      decision: "deny"
    })).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Deny resolves false and second response is idempotent alreadyResolved.
    await expect(manager.respond("proj-1", {
      approvalId: pendingDeny.approvalId,
      decision: "deny",
      expectedRevision: pendingDeny.revision
    })).resolves.toEqual({ resolved: true, alreadyResolved: false });
    await expect(denyPromise).resolves.toBe(false);
    await expect(manager.respond("proj-1", {
      approvalId: pendingDeny.approvalId,
      decision: "deny"
    })).resolves.toEqual({ resolved: true, alreadyResolved: true });

    // allow_once permits only one call.
    const oncePromise = manager.request({ ...baseCtx, toolName: "edit", input: { path: "main.ts" } });
    await expect.poll(() => manager.pendingForProject("proj-1").length).toBe(1);
    const pendingOnce = manager.pendingForProject("proj-1")[0]!;
    expect(pendingOnce.risk).toBe("medium");
    await manager.respond("proj-1", { approvalId: pendingOnce.approvalId, decision: "allow_once" });
    await expect(oncePromise).resolves.toBe(true);

    // allow_task grants subsequent calls of the same tool on the same (runId, taskRevision).
    const taskPromise = manager.request({ ...baseCtx, toolName: "edit", input: { path: "main.ts" } });
    await expect.poll(() => manager.pendingForProject("proj-1").length).toBe(1);
    const pendingTask = manager.pendingForProject("proj-1")[0]!;
    await manager.respond("proj-1", { approvalId: pendingTask.approvalId, decision: "allow_task" });
    await expect(taskPromise).resolves.toBe(true);
    // Subsequent edit auto-approves without prompting!
    await expect(manager.request({ ...baseCtx, toolName: "edit", input: { path: "main.ts" } })).resolves.toBe(true);
    expect(manager.pendingForProject("proj-1")).toHaveLength(0);

    // Live syncPolicy switching ask -> auto releases pending approval immediately!
    const bashPendingPromise = manager.request({ ...baseCtx, toolName: "bash", input: { command: "pnpm test" } });
    await expect.poll(() => manager.pendingForProject("proj-1").length).toBe(1);
    livePolicy = { ...livePolicy, approvalMode: "auto" };
    await manager.syncPolicy("run-1", livePolicy);
    await expect(bashPendingPromise).resolves.toBe(true);
    expect(manager.pendingForProject("proj-1")).toHaveLength(0);

    // In auto mode, new mutating calls auto-approve immediately.
    await expect(manager.request({ ...baseCtx, toolName: "write", input: { path: "new.ts" } })).resolves.toBe(true);

    // Resetting approvalMode -> ask clears task grants (edit must prompt again!).
    livePolicy = { ...livePolicy, approvalMode: "ask" };
    await manager.syncPolicy("run-1", livePolicy);
    const editAgainPromise = manager.request({ ...baseCtx, toolName: "edit", input: { path: "main.ts" } });
    await expect.poll(() => manager.pendingForProject("proj-1").length).toBe(1);

    // Downgrading toolPolicy -> read_only supersedes pending approval!
    livePolicy = { ...livePolicy, toolPolicy: "read_only" };
    await manager.syncPolicy("run-1", livePolicy);
    await expect(editAgainPromise).resolves.toBe(false);
    expect(events.at(-1)).toMatchObject({
      kind: "workspace.approval.resolved",
      payload: { status: "superseded" }
    });

    // Mutating call while live policy is read_only is immediately denied without prompting.
    await expect(manager.request({ ...baseCtx, toolName: "edit", input: { path: "main.ts" } })).resolves.toBe(false);

    // AbortSignal immediately supersedes pending approval.
    livePolicy = { toolPolicy: "coding", approvalMode: "ask", taskRevision: 0, active: true };
    const ac = new AbortController();
    const abortedPromise = manager.request({ ...baseCtx, toolName: "bash", input: { command: "pnpm test" }, signal: ac.signal });
    await expect.poll(() => manager.pendingForProject("proj-1").length).toBe(1);
    ac.abort();
    await expect(abortedPromise).resolves.toBe(false);
    expect(manager.pendingCount()).toBe(0);
  });

  it("3. separates ephemeral workspace deltas/tools in EventJournal, streams parallel & chat actors with Step.id alignment, exposes live snapshots, and supports project/files with projectId", async () => {
    // A) EventJournal ephemeral isolation test.
    const jRoot = await makeTempDirectory("b2-journal-");
    const journal = new EventJournal(jRoot, 4);
    try {
      await journal.load();
      const start = journal.currentCursor();
      const turnStarted = await journal.append("session", "turn.started", { turn: { id: "t1" } }, { sessionId: "s1", turnId: "t1" });
      await journal.append("host", "workspace.actor.started", { projectId: "p", stepId: "s1" });
      for (let i = 0; i < 16; i++) {
        await journal.append("host", "workspace.actor.delta", { projectId: "p", stepId: "s1", delta: `c${i}` });
        await journal.append("host", "workspace.actor.tool", { projectId: "p", stepId: "s1", toolCallId: `t${i}`, status: "running" });
      }
      const turnCompleted = await journal.append("session", "turn.completed", { turn: { id: "t1" } }, { sessionId: "s1", turnId: "t1" });
      // Session durable events survive massive workspace ephemeral delta/tool flood!
      expect(journal.replay("session", "s1", start)).toEqual([turnStarted, turnCompleted]);
      expect(journal.hasTransition("turn.completed", "s1", "t1")).toBe(true);
    } finally {
      await journal.close();
    }

    // B) Streaming parallel actors (independent completion), chat streaming + chatReadOnlyTools toggle, and activeActors snapshot!
    const { config, project } = await projectFixture("b2-streaming-");
    const emitted: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    const seenRequests: Invocation[] = [];
    let releaseSlowWriter: (() => void) | undefined;
    let releaseChat: (() => void) | undefined;

    const service = new Workspace({
      dataDir: config.dataDir,
      project: async () => project,
      authorized: async () => true,
      notify: async () => {},
      emitEvent: async (kind, payload) => {
        emitted.push({ kind, payload });
      },
      ask: async (request, signal) => {
        seenRequests.push(request);
        if (request.kind === "chat") {
          request.onDelta?.("Hello ");
          request.onTool?.({ toolCallId: "chat-t1", toolName: "ls", status: "running", inputSummary: "." });
          await new Promise<void>((resolve, reject) => {
            releaseChat = resolve;
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
          request.onTool?.({ toolCallId: "chat-t1", toolName: "ls", status: "completed", outputPreview: "README.md", durationMs: 5 });
          request.onDelta?.("world!");
          return {
            text: "Hello world!",
            tokens: 15,
            tools: [{ id: "chat-t1", name: "ls", status: "completed", inputSummary: ".", outputPreview: "README.md", durationMs: 5 }]
          };
        }
        if (request.kind === "plan") {
          request.onDelta?.("plan step");
          return { text: "plan step", tokens: 10 };
        }
        if (request.kind === "write") {
          if (request.bot.id === "dev") {
            request.onDelta?.("fast draft");
            return { text: "fast draft", tokens: 12 };
          }
          request.onDelta?.("slow ");
          await new Promise<void>((resolve, reject) => {
            releaseSlowWriter = resolve;
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
          request.onDelta?.("draft");
          return { text: "slow draft", tokens: 14 };
        }
        if (request.kind === "merge") {
          request.onTool?.({ toolCallId: "m-t1", toolName: "read", status: "completed", inputSummary: "README.md", durationMs: 7 });
          return {
            text: "merged PASS",
            tokens: 16,
            tools: [{ id: "m-t1", name: "read", status: "completed", inputSummary: "README.md", durationMs: 7 }]
          };
        }
        return { text: JSON.stringify({ summary: "OK", checks: [{ pass: true, evidence: "PASS" }] }), tokens: 10 };
      }
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => {
      const command = { projectId: "p", key: uuid(), expectedRevision: (await read()).revision, action, ...fields };
      validateParams("workspace/apply", command);
      return service.apply("owner", command);
    };

    try {
      // 1) Chat streaming & activeActors snapshot & chatReadOnlyTools toggle!
      const topic = (await apply("topic", { name: "Chat", botId: "dev" })).topics[0]!;
      await apply("send", { ...modelBinding, topicId: topic.id, text: "Check files" });
      await expect.poll(() => emitted.some(e => e.kind === "workspace.actor.tool")).toBe(true);
      const midChat = await read();
      expect(midChat.activeActors).toHaveLength(1);
      expect(midChat.activeActors[0]).toMatchObject({
        runId: "",
        topicId: topic.id,
        botId: "dev",
        kind: "chat",
        text: "Hello "
      });
      expect(midChat.activeActors[0]?.tools).toMatchObject([{ toolCallId: "chat-t1", toolName: "ls", status: "running" }]);
      expect(seenRequests.at(-1)?.allowedTools).toEqual([...READ_ONLY_TOOLS]);

      releaseChat!();
      await expect.poll(async () => (await read()).topics[0]?.messages.length).toBe(2);
      const afterChat = await read();
      expect(afterChat.activeActors).toEqual([]);
      const replyMsg = afterChat.topics[0]!.messages[1]!;
      const chatCompleted = emitted.find(e => e.kind === "workspace.actor.completed" && e.payload.kind === "chat")!;
      expect(chatCompleted.payload.stepId).toBe(replyMsg.id);
      expect(chatCompleted.payload.text).toBe("Hello world!");

      // Disable readOnlyTools on topic -> allowedTools becomes []!
      await apply("topicSettings", { topicId: topic.id, readOnlyTools: false });
      await apply("send", { ...modelBinding, topicId: topic.id, text: "Pure text" });
      await expect.poll(() => !!releaseChat && seenRequests.filter(r => r.kind === "chat").length === 2).toBe(true);
      releaseChat!();
      await expect.poll(async () => (await read()).topics[0]?.messages.length).toBe(4);
      expect(seenRequests.at(-1)?.allowedTools).toEqual([]);

      // 2) Parallel coding run: fast writer completes BEFORE slow writer, coding write auto-downgrades to read-only, merge gets full coding tools!
      emitted.length = 0;
      seenRequests.length = 0;
      const writer2 = (await apply("bot", { name: "Writer2", prompt: "Second writer" })).bots[0]!.id;
      await apply("team", { id: "dev", name: "Four", coordinator: "dev", members: ["dev", "qa", "review", writer2] });
      const run = (await apply("draft", {
        ...modelBinding,
        teamId: "dev",
        parallel: true,
        toolPolicy: "coding",
        goal: "Parallel coding test",
        criteria: ["contains:PASS"]
      })).runs[0]!;
      await apply("start", { id: run.id });

      // Wait until fast writer ("dev") ALREADY emitted workspace.actor.completed while slow writer is STILL active!
      await expect.poll(() =>
        emitted.some(e => e.kind === "workspace.actor.completed" && e.payload.kind === "write" && e.payload.botId === "dev")
      ).toBe(true);
      expect(emitted.some(e => e.kind === "workspace.actor.completed" && e.payload.kind === "write" && e.payload.botId === writer2)).toBe(false);
      const midParallel = await read();
      expect(midParallel.activeActors.map((a: ActiveActorState) => a.botId)).toEqual([writer2]);

      releaseSlowWriter!();
      await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 5000 }).toBe("approval");
      const finished = (await read()).runs[0]!;

      // Verify parallel write auto-downgrade vs merge full coding tools.
      const writeReqs = seenRequests.filter(r => r.kind === "write");
      expect(writeReqs).toHaveLength(2);
      for (const req of writeReqs) {
        expect(req.allowedTools).toEqual([...READ_ONLY_TOOLS]);
        expect(req.parallelDowngraded).toBe(true);
      }
      const mergeReq = seenRequests.find(r => r.kind === "merge")!;
      expect(mergeReq.allowedTools).toEqual([...READ_ONLY_TOOLS, ...MUTATING_TOOLS]);
      expect(mergeReq.parallelDowngraded).toBeUndefined();

      // Verify EVERY Step.id matches its workspace.actor.started & workspace.actor.completed stepId, and Step.tools persisted!
      const startedStepIds = new Set(emitted.filter(e => e.kind === "workspace.actor.started").map(e => e.payload.stepId));
      const completedStepIds = new Set(emitted.filter(e => e.kind === "workspace.actor.completed").map(e => e.payload.stepId));
      for (const step of finished.steps) {
        expect(startedStepIds.has(step.id)).toBe(true);
        expect(completedStepIds.has(step.id)).toBe(true);
      }
      const mergeStep = finished.steps.find(s => s.kind === "merge")!;
      expect(mergeStep.tools).toEqual([{ id: "m-t1", name: "read", status: "completed", inputSummary: "README.md", durationMs: 7 }]);
      expect(emitted.some(e => e.kind === "workspace.run.updated" && e.payload.status === "approval")).toBe(true);
    } finally {
      releaseChat?.();
      releaseSlowWriter?.();
      await service.close();
    }

    // C) HostService project/files & project/preview with projectId directly!
    const hostFix = await projectFixture("b2-project-files-");
    await mkdir(join(hostFix.project, "src", "nested"), { recursive: true });
    await writeFile(join(hostFix.project, "src", "nested", "hello.ts"), "export const hello = 42;\n");
    const host = new HostService({ ...hostFix.config, projectRoot: hostFix.project }, new DeterministicAgentDriver());
    try {
      await host.init();
      const auth = await pairOwner(host);
      const { project: reg } = await host.handle("project/register", { path: hostFix.project, label: "Repo" }, auth) as {
        project: { id: string };
      };
      validateParams("project/files", { projectId: reg.id, query: "hello" });
      validateParams("project/preview", { projectId: reg.id, path: "src/nested/hello.ts" });
      expect(() => validateParams("project/files", { sessionId: "s", projectId: reg.id, query: "" })).toThrow();

      await expect(host.handle("project/files", { projectId: reg.id, query: "hello" }, auth)).resolves.toEqual({
        paths: ["src/nested/hello.ts"],
        truncated: false
      });
      await expect(host.handle("project/preview", { projectId: reg.id, path: "src/nested/hello.ts" }, auth)).resolves.toMatchObject({
        path: "src/nested/hello.ts",
        text: "export const hello = 42;\n",
        truncated: false
      });
      await expect(host.handle("project/files", { projectId: reg.id, query: "" }, null)).rejects.toMatchObject({ code: "UNAUTHORIZED" });

      // Archived project is rejected.
      await host.handle("project/update", { projectId: reg.id, archived: true }, auth);
      await expect(host.handle("project/files", { projectId: reg.id, query: "hello" }, auth)).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await host.shutdown();
    }
  });

  it("filters sensitive and private descendants from an actual read-only worker's project search", async () => {
    const { config, project } = await projectFixture("workspace-search-tools-");
    const root = await realpath(project);
    const privateRoot = join(root, "local-state");
    await mkdir(privateRoot);
    await mkdir(join(root, "src"));
    await writeFile(join(root, "src/public.ts"), "sample_marker_allowed\n");
    await writeFile(join(root, ".env"), "sample_marker_credential\n");
    await writeFile(join(root, "src/key.pem"), "sample_marker_pem\n");
    await writeFile(join(privateRoot, "data.txt"), "sample_marker_private\n");
    const server = await startScriptedOpenAIServer([
      { type: "tool", name: "grep", id: "grep", args: { pattern: "sample_marker", path: "." } },
      { type: "tool", name: "find", id: "find", args: { pattern: "*" } },
      { type: "tool", name: "ls", id: "ls", args: { path: "." } },
      { type: "text", chunks: ["Done"] }
    ]);
    try {
      const providers = new ProviderStore(config.dataDir);
      const provider = await providers.create({ name: "search", vendorKey: "search", type: "openai_compatible",
        protocol: "openai-completions", authKind: "none", baseUrl: server.baseUrl,
        models: [{ id: "fixture", displayName: "Fixture", contextWindow: 32000, maxTokens: 2048,
          thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }] });
      const ask = workspaceModel(providers, [], undefined, undefined, { agentDir: config.agentDir });
      const result = await ask({ kind: "chat", cwd: root, privateRoots: [privateRoot], allowedTools: READ_ONLY_TOOLS,
        bot: { id: "dev", name: "Dev", prompt: "search", skill: "", modelId: "", thinking: "", version: 1 },
        data: {}, limit: 2048, providerId: provider.id, modelId: "fixture", baseUrl: server.baseUrl
      }, new AbortController().signal, undefined, "owner");
      expect(result.tools?.map(t => t.status)).toEqual(["completed", "completed", "completed"]);
      expect(result.tools?.[0]?.outputPreview).toContain("sample_marker_allowed");
      expect(result.tools?.[1]?.outputPreview).toContain("src/public.ts");
      expect(result.tools?.[2]?.outputPreview).toContain("src/");
      expect(JSON.stringify([result.tools, server.bodies])).not.toMatch(/sample_marker_(credential|private|pem)|local-state|key\.pem|\.env\b/);
    } finally {
      await server.close();
    }
  }, 20_000);

  it("keeps proposal-only runs read-only through verification and revokes an outstanding write on a live switch", async () => {
    const { config, project } = await projectFixture("workspace-proposal-tools-");
    const target = join(project, "note.md");
    await writeFile(target, "original");
    const seen: Invocation[] = [];
    const granted: boolean[] = [];
    const service = new Workspace({
      dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
      ask: async request => {
        seen.push(request);
        if (request.kind === "write") {
          const allowed = await request.approveTool!("write", { path: "note.md", content: "oops" });
          granted.push(allowed);
          if (allowed) await writeFile(target, "oops");
          return { text: "revised", tokens: 4 };
        }
        return { text: request.kind === "plan" ? "plan" : JSON.stringify({ pass: true, checks: [] }), tokens: 3 };
      }
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => service.apply("owner", {
      projectId: "p", key: uuid(), expectedRevision: (await read()).revision, action, ...fields
    });
    try {
      const task = { ...modelBinding, teamId: "dev", toolPolicy: "coding", path: "note.md", goal: "revise" };
      const first = (await apply("draft", { ...task, deliveryMode: "proposal", approvalMode: "auto" })).runs[0]!;
      await apply("start", { id: first.id });
      await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
      expect(granted).toEqual([false]);
      for (const request of seen) expect(request.allowedTools).toEqual([...READ_ONLY_TOOLS]);
      const ready = (await read()).runs[0]!;
      await apply("accept", { id: first.id, digest: ready.digest });
      expect(await readFile(target, "utf8")).toBe("original");
      expect(await readFile(target + "." + first.id.slice(0, 8) + ".proposal", "utf8")).toBe("revised");

      const second = (await apply("draft", { ...task, deliveryMode: "direct", approvalMode: "ask" })).runs[0]!;
      await apply("start", { id: second.id });
      await expect.poll(async () => (await read()).pendingApprovals.length).toBe(1);
      const pending = (await read()).pendingApprovals[0]!;
      await apply("edit", { id: second.id, deliveryMode: "proposal", approvalMode: "auto" });
      await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
      expect(granted).toEqual([false, false]);
      expect((await read()).pendingApprovals).toEqual([]);
      await expect(service.request("owner", "workspace/approve", {
        projectId: "p", approvalId: pending.approvalId, decision: "allow_once"
      })).resolves.toMatchObject({ alreadyResolved: true });
      expect(await readFile(target, "utf8")).toBe("original");
    } finally {
      await service.close();
    }
  });

  it("4. runs isolated real child-process WorkspaceAgentWorker with inMemory session, boundary guard, approval-gated edit/bash, git diff capture & direct accept", async () => {
    const { config, project: rawProject } = await projectFixture("b2-worker-e2e-");
    const project = await realpath(rawProject);
    await mkdir(join(project, "src"), { recursive: true });
    await writeFile(join(project, "src", "app.ts"), "export const version = 1;\n");
    await writeFile(join(project, ".env"), "TOP_SECRET=do-not-read\n");
    // Initialize a real git repository for coding diff capture.
    await execFileAsync("git", ["init"], { cwd: project });
    await execFileAsync("git", ["config", "user.email", "bot@example.com"], { cwd: project });
    await execFileAsync("git", ["config", "user.name", "Bot"], { cwd: project });
    await writeFile(join(project, "unrelated.txt"), "old\n");
    await execFileAsync("git", ["add", "src/app.ts", "unrelated.txt", ".env"], { cwd: project });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: project });
    await writeFile(join(project, ".env"), "TEST_CREDENTIAL=not-for-diff\n");
    await writeFile(join(project, "unrelated.txt"), "pre-existing change\n");
    await writeFile(join(project, "draft.txt"), "untracked draft\n");
    await writeFile(join(project, "src", "app.ts"), "// local work\nexport const version = 1;\n");

    // Inject a parent-only secret env var to verify worker strips environment variables!
    const prevSecret = process.env.PI_B2_PARENT_LEAK_TEST;
    process.env.PI_B2_PARENT_LEAK_TEST = "MUST_NOT_LEAK_TO_WORKER";

    const server = await startScriptedOpenAIServer([
      // 1. plan stage: calls read on src/app.ts (auto-approved!), then outputs plan.
      { type: "tool", id: "call_plan_read", name: "read", args: { path: "src/app.ts" } },
      { type: "text", chunks: ["Plan: ", "bump version to 2 in src/app.ts"] },
      // 2. write stage: first tries forbidden .env read (silently denied!), then calls edit on src/app.ts (requires approval!), then summarizes.
      { type: "tool", id: "call_bad_env", name: "read", args: { path: ".env" } },
      { type: "tool", id: "call_edit", name: "edit", args: { path: "src/app.ts", oldText: "version = 1", newText: "version = 2" } },
      { type: "text", chunks: ["Updated src/app.ts to version = 2."] },
      // 3. test stage: runs bash (requires approval!) verifying file content AND confirming parent env secret was stripped, then returns JSON verdict.
      { type: "tool", id: "call_test_bash", name: "bash", args: { command: "node -e 'console.log(process.env.PI_B2_PARENT_LEAK_TEST || \"CLEAN\")' && cat src/app.ts" } },
      { type: "text", chunks: [JSON.stringify({ pass: true, summary: "Verified version = 2 via bash", checks: [] })] },
      // 4. review stage: reads src/app.ts (auto-approved!) and returns passing JSON verdict.
      { type: "tool", id: "call_rev_read", name: "read", args: { path: "src/app.ts" } },
      { type: "text", chunks: [JSON.stringify({ pass: true, summary: "Clean minimal bump", checks: [] })] }
    ]);

    const host = new HostService({ ...config, projectRoot: project }, new DeterministicAgentDriver());
    try {
      await host.init();
      const auth = await pairOwner(host);
      const { id: projectId } = await host.meta.registerProject(project, "Git Repo");
      const { id: providerId, baseUrl } = await host.providers.create({
        name: "local-coding",
        vendorKey: "local",
        type: "openai_compatible",
        protocol: "openai-completions",
        authKind: "api_key",
        baseUrl: server.baseUrl,
        apiKey: "ignored-saved",
        models: [{
          id: "fixture",
          displayName: "Fixture",
          contextWindow: 32000,
          maxTokens: 2048,
          thinkingLevels: [],
          defaultThinkingLevel: null,
          supportsImages: false
        }]
      });

      const sub = await host.handle("events/subscribe", { scope: "host" }, auth) as { subscriptionId: string };
      const liveEvents: HostEvent[] = [];
      host.setSubscriptionSink(sub.subscriptionId, event => liveEvents.push(event));

      const readBoard = () => host.handle("workspace/read", { projectId }, auth) as Promise<Board & {
        activeActors: ActiveActorState[];
        pendingApprovals: Array<{ approvalId: string; toolName: string; revision: number; botId: string }>;
      }>;
      const apply = async (action: string, fields: object) =>
        host.handle("workspace/apply", {
          projectId,
          key: uuid(),
          expectedRevision: (await readBoard()).revision,
          action,
          ...fields
        }, auth) as Promise<Board>;

      const secretKey = "sk-ipc-only-secret-key";
      const providerKeys = [{ providerId, baseUrl, apiKey: secretKey }];

      const created = (await apply("draft", {
        providerId,
        baseUrl,
        modelId: "fixture",
        teamId: "dev",
        path: "src/app.ts",
        toolPolicy: "coding",
        approvalMode: "ask",
        deliveryMode: "direct",
        goal: "Bump version to 2",
        criteria: []
      })).runs[0]!;

      await apply("start", { id: created.id, providerKeys });

      // Wait for edit approval card (plan's read auto-approved, .env read silently denied!).
      await expect.poll(async () => (await readBoard()).pendingApprovals.length, { timeout: 15_000 }).toBe(1);
      const editApproval = (await readBoard()).pendingApprovals[0]!;
      expect(editApproval.toolName).toBe("edit");
      expect(editApproval.botId).toBe("dev");

      // Approve edit via workspace/approve RPC!
      const approveEdit = { projectId, approvalId: editApproval.approvalId, decision: "allow_once", expectedRevision: editApproval.revision };
      validateParams("workspace/approve", approveEdit);
      await expect(host.handle("workspace/approve", approveEdit, auth)).resolves.toEqual({ resolved: true, alreadyResolved: false });

      // Wait for test stage's bash approval card!
      await expect.poll(async () => (await readBoard()).pendingApprovals.length, { timeout: 15_000 }).toBe(1);
      const bashApproval = (await readBoard()).pendingApprovals[0]!;
      expect(bashApproval.toolName).toBe("bash");
      expect(bashApproval.botId).toBe("qa");
      await expect(host.handle("workspace/approve", {
        projectId,
        approvalId: bashApproval.approvalId,
        decision: "allow_task",
        expectedRevision: bashApproval.revision
      }, auth)).resolves.toEqual({ resolved: true, alreadyResolved: false });

      // Wait for full pipeline (plan -> write -> test -> review) to reach approval!
      await expect.poll(async () => (await readBoard()).runs[0]?.status, { timeout: 15_000 }).toBe("approval");
      const ready = (await readBoard()).runs[0]!;
      expect(ready.requests).toBe(server.requestCount());

      // Real file edited on disk + real git diff captured into changedFiles & deliveryDiff!
      const expected = "// local work\nexport const version = 2;\n";
      expect(await readFile(join(project, "src", "app.ts"), "utf8")).toBe(expected);
      expect(ready.deliveryDiff).not.toMatch(/not-for-diff|do-not-read|pre-existing change|untracked draft|\+\/\/ local work/);
      expect(ready.changedFiles).toEqual(["src/app.ts"]);
      expect(ready.deliveryDiff).toContain("-export const version = 1;");
      expect(ready.deliveryDiff).toContain("+export const version = 2;");

      // Verify Step.tools recorded real read/edit/bash traces AND bash saw CLEAN env (parent secret stripped!).
      const writeStep = ready.steps.find(s => s.kind === "write")!;
      expect(writeStep.tools?.some(t => t.name === "edit" && t.status === "completed")).toBe(true);
      const testStep = ready.steps.find(s => s.kind === "test")!;
      const bashTrace = testStep.tools?.find(t => t.name === "bash" && t.status === "completed");
      expect(bashTrace).toBeDefined();
      expect(bashTrace?.outputPreview).toContain("CLEAN");
      expect(bashTrace?.outputPreview).not.toContain("MUST_NOT_LEAK_TO_WORKER");

      // API key arrived strictly over IPC -> Authorization header, and zero native .jsonl sessions were touched!
      expect(server.authHeaders.every(h => h === `Bearer ${secretKey}`)).toBe(true);
      const sessionFiles = (await readdir(config.sessionRoots[0]!).catch(() => [])).filter(f => f.endsWith(".jsonl"));
      expect(sessionFiles).toEqual([]);

      // Direct accept confirms cleanly WITHOUT clobbering src/app.ts with summary prose!
      await apply("edit", { id: ready.id, toolPolicy: "read_only" });
      await expect(apply("accept", { id: ready.id, digest: ready.digest, applyMode: "proposal" })).rejects.toMatchObject({ code: "CONFLICT" });
      const accepted = (await apply("accept", { id: ready.id, digest: ready.digest })).runs[0]!;
      expect(accepted.status).toBe("accepted");
      expect(await readFile(join(project, "src", "app.ts"), "utf8")).toBe(expected);

      // Verify key streaming event kinds were emitted over host subscription.
      const kinds = new Set(liveEvents.map(e => e.kind));
      expect(kinds.has("workspace.actor.started")).toBe(true);
      expect(kinds.has("workspace.actor.delta")).toBe(true);
      expect(kinds.has("workspace.actor.tool")).toBe(true);
      expect(kinds.has("workspace.actor.completed")).toBe(true);
      expect(kinds.has("workspace.approval.requested")).toBe(true);
      expect(kinds.has("workspace.approval.resolved")).toBe(true);
      expect(kinds.has("workspace.run.updated")).toBe(true);
    } finally {
      if (prevSecret === undefined) delete process.env.PI_B2_PARENT_LEAK_TEST;
      else process.env.PI_B2_PARENT_LEAK_TEST = prevSecret;
      await host.shutdown();
      await server.close();
    }
  }, 45_000);

  it("supports full access across directories with live promotion, automatic tool calls and immediate revocation", async () => {
    const { root, config, project } = await projectFixture("workspace-full-access-");
    const sibling = join(root, "sibling");
    const outside = join(sibling, "counter.txt");
    const privateFile = join(config.dataDir, "private.txt");
    await mkdir(sibling);
    await writeFile(outside, "before\n");
    await writeFile(privateFile, "PRIVATE_FIXTURE_ONLY");
    const server = await startScriptedOpenAIServer([
      { type: "text", chunks: ["plan"] },
      { type: "tool", id: "outside-read", name: "read", args: { path: outside } },
      { type: "tool", id: "outside-edit", name: "edit", args: { path: outside, oldText: "before", newText: "after" } },
      { type: "tool", id: "outside-search", name: "grep", args: { path: sibling, pattern: "after" } },
      { type: "tool", id: "protected", name: "read", args: { path: privateFile } },
      { type: "tool", id: "run-test", name: "bash", args: { command: "printf 'TEST_OK'" } },
      { type: "text", chunks: ["Applied edits."] }
    ]);
    const providers = new ProviderStore(config.dataDir);
    const provider = await providers.create({ name: "full", vendorKey: "full", type: "openai_compatible",
      protocol: "openai-completions", authKind: "none", baseUrl: server.baseUrl,
      models: [{ id: "fixture", displayName: "Fixture", contextWindow: 32000, maxTokens: 2048,
        thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }] });
    const events: string[] = [];
    const service = new Workspace({
      dataDir: config.dataDir, providers, privateRoots: [config.dataDir], project: async () => project,
      authorized: async () => true, notify: async () => {}, emitEvent: async kind => { events.push(kind); },
      ask: workspaceModel(providers, [], undefined, undefined, { agentDir: config.agentDir })
    });
    service.start();
    const read = (projectId = "p") => service.read("owner", projectId);
    const apply = async (action: string, fields: object, projectId = "p") => {
      const params = { projectId, key: uuid(), expectedRevision: (await read(projectId)).revision, action, ...fields };
      validateParams("workspace/apply", params);
      return service.apply("owner", params);
    };
    try {
      await apply("taskBudgetDefaults", { toolPolicy: "full_access", approvalMode: "ask", deliveryMode: "direct" }, "");
      const fields = { providerId: provider.id, baseUrl: server.baseUrl, modelId: "fixture", goal: "edit sibling file",
        dispatch: "direct", botId: "dev", criteria: [] };
      const run = (await apply("draft", fields)).runs[0]!;
      expect(run.toolPolicy).toBe("full_access");
      await apply("start", { id: run.id });
      await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 15_000 }).toBe("approval");
      const ready = (await read()).runs[0]!;
      expect(ready.steps.at(-1)?.tools?.map(t => [t.name, t.status])).toEqual([
        ["read", "completed"], ["edit", "completed"], ["grep", "completed"], ["read", "failed"], ["bash", "completed"]
      ]);
      expect(ready.steps.at(-1)?.tools?.[2]?.outputPreview).toContain("after");
      expect(JSON.stringify(server.bodies)).not.toContain("PRIVATE_FIXTURE_ONLY");
      expect(events).not.toContain("workspace.approval.requested");
      expect(ready.diskEditsApplied).toBe(true);
      expect(await readFile(outside, "utf8")).toBe("after\n");
      expect((await apply("draft", { ...fields, toolPolicy: "read_only" })).runs[0]?.toolPolicy).toBe("read_only");
    } finally {
      await service.close();
      await server.close();
    }

    let policy: LiveRunPolicy = { toolPolicy: "coding", approvalMode: "ask", active: true, taskRevision: 0 };
    const manager = new WorkspaceApprovalManager();
    const ctx = { runId: "r", stepId: "s", projectId: "p", topicId: "t", botId: "dev", botName: "Dev",
      allowedTools: toolsForStep("write", "full_access"), toolName: "edit", input: { path: "file.txt" },
      cwd: project, taskRevision: 0, getPolicy: () => policy };
    const pending = manager.request(ctx);
    await expect.poll(() => manager.pendingCount()).toBe(1);
    policy = { ...policy, toolPolicy: "full_access" };
    await manager.syncPolicy("r", policy);
    expect(await pending).toBe(true);
    expect(await manager.request({ ...ctx, input: { path: outside } })).toBe(true);
    policy = { ...policy, toolPolicy: "coding" };
    await manager.syncPolicy("r", policy);
    expect(await manager.request({ ...ctx, input: { path: outside } })).toBe(false);
    const again = manager.request(ctx);
    await expect.poll(() => manager.pendingCount()).toBe(1);
    await manager.supersede("r");
    expect(await again).toBe(false);
    expect(toolsForStep("write", "full_access", { parallelBatchSize: 2 })).toEqual([...READ_ONLY_TOOLS]);
    expect(toolsForStep("chat", "full_access", { chatReadOnlyTools: false })).toEqual([]);
  }, 25_000);

  it("upgrades a read-only writer to full access during execution without redoing the plan", async () => {
    const { config, project } = await projectFixture("workspace-upgrade-tools-");
    const calls: Invocation[] = [];
    const service = new Workspace({
      dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
      ask: async (request, signal) => {
        calls.push(request);
        if (request.kind === "plan") return { text: "preserved plan", tokens: 10 };
        if (request.toolPolicy === "read_only") {
          return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
        return { text: "updated", tokens: 10 };
      }
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => service.apply("owner", {
      projectId: "p", key: uuid(), expectedRevision: (await read()).revision, action, ...fields
    });
    try {
      const { id } = (await apply("draft", { ...modelBinding, goal: "test", dispatch: "direct", botId: "dev" })).runs[0]!;
      await apply("start", { id });
      await expect.poll(() => calls.length).toBe(2);
      await apply("edit", { id, toolPolicy: "full_access" });
      await expect.poll(async () => (await read()).runs[0]?.status).toBe("approval");
      expect(calls.map(c => c.kind)).toEqual(["plan", "write", "write"]);
      expect(calls[1]?.allowedTools).not.toContain("edit");
      expect(calls[2]?.allowedTools).toContain("edit");
      expect((await read()).runs[0]).toMatchObject({ requests: 3, taskRevision: 0, plan: "preserved plan", artifact: "updated" });
    } finally {
      await service.close();
    }
  });

  it("checks the live request limit before a worker follows up on a tool call", async () => {
    const { config, project } = await projectFixture("workspace-worker-budget-");
    const server = await startScriptedOpenAIServer([
      { type: "text", chunks: ["plan"] },
      { type: "tool", name: "write", id: "change", args: { path: "a.txt", content: "new" } },
      { type: "text", chunks: ["should not run"] }
    ]);
    const providers = new ProviderStore(config.dataDir);
    const provider = await providers.create({ name: "budget", vendorKey: "budget", type: "openai_compatible",
      protocol: "openai-completions", authKind: "none", baseUrl: server.baseUrl,
      models: [{ id: "fixture", displayName: "Fixture", contextWindow: 32000, maxTokens: 2048,
        thinkingLevels: [], defaultThinkingLevel: null, supportsImages: false }] });
    const receipts: number[] = [];
    const service = new Workspace({
      dataDir: config.dataDir, providers, project: async () => project, authorized: async () => true, notify: async () => {},
      ask: workspaceModel(providers, [], (_, usage) => receipts.push(usage.totalTokens), undefined, { agentDir: config.agentDir })
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => service.apply("owner", {
      projectId: "p", key: uuid(), expectedRevision: (await read()).revision, action, ...fields
    });
    try {
      const { id } = (await apply("draft", { providerId: provider.id, modelId: "fixture", baseUrl: server.baseUrl,
        teamId: "dev", goal: "check budget", maxRequests: 10, toolPolicy: "coding", approvalMode: "ask" })).runs[0]!;
      await apply("start", { id });
      await expect.poll(async () => (await read()).pendingApprovals.length, { timeout: 12_000 }).toBe(1);
      const approval = (await read()).pendingApprovals[0]!;
      await apply("edit", { id, maxRequests: 2 });
      await service.request("owner", "workspace/approve", { projectId: "p", approvalId: approval.approvalId, decision: "deny" });
      await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 4000 }).toBe("budget");
      expect(server.requestCount()).toBe(2);
      expect((await read()).runs[0]).toMatchObject({ requests: 2, tokens: 30 });
      expect(receipts).toEqual([15, 15]);
    } finally {
      await service.close();
      await server.close();
    }
  }, 25_000);

  it("ignores a canceled actor settling after the same task has resumed", async () => {
    const { config, project } = await projectFixture("workspace-resume-actor-");
    const actors: Invocation[] = [];
    const releases: Array<() => void> = [];
    const finished: string[] = [];
    const service = new Workspace({
      dataDir: config.dataDir, project: async () => project, authorized: async () => true, notify: async () => {},
      emitEvent: async (kind, payload) => {
        if (kind === "workspace.actor.completed") finished.push(String(payload.stepId));
      },
      ask: async request => {
        actors.push(request);
        await new Promise<void>(resolve => releases.push(resolve));
        return { text: "plan", tokens: 3 };
      }
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) => service.apply("owner", {
      projectId: "p", key: uuid(), expectedRevision: (await read()).revision, action, ...fields
    });
    try {
      const { id } = (await apply("draft", { ...modelBinding, teamId: "dev", goal: "test" })).runs[0]!;
      await apply("plan", { id });
      await expect.poll(() => actors.length).toBe(1);
      const old = (await read()).activeActors[0]!;
      expect((await apply("pause", { id })).activeActors).toEqual([]);
      await apply("resume", { id });
      await expect.poll(() => actors.length).toBe(2);
      const fresh = (await read()).activeActors[0]!;
      expect(fresh.stepId).not.toBe(old.stepId);
      actors[0]!.onDelta?.("stale");
      releases[0]!();
      await new Promise<void>(resolve => setImmediate(resolve));
      actors[1]!.onDelta?.("new");
      expect((await read()).activeActors).toMatchObject([{ stepId: fresh.stepId, text: "new" }]);
      releases[1]!();
      await expect.poll(async () => (await read()).runs[0]?.status).toBe("planned");
      expect(finished).toEqual([fresh.stepId]);
    } finally {
      releases.forEach(release => release());
      await service.close();
    }
  });

  it("5. recovers cleanly from abort while real worker is blocked on approval, leaving no dangling approvals or orphan processes", async () => {
    const { config, project: rawProject } = await projectFixture("b2-worker-abort-");
    const project = await realpath(rawProject);
    const pidFile = join(project, "worker-pid.txt");
    await writeFile(join(project, "note.txt"), "initial\n");

    const server = await startScriptedOpenAIServer([
      // plan stage finishes quickly.
      { type: "text", chunks: ["plan ok"] },
      // write stage runs a bash command to write its parent-worker's ppid/pid, wait: first edit triggers approval and blocks!
      { type: "tool", id: "call_bash_pid", name: "bash", args: { command: `echo $PPID > ${JSON.stringify(pidFile)}` } },
      { type: "tool", id: "call_block_edit", name: "edit", args: { path: "note.txt", oldText: "initial", newText: "mutated" } },
      { type: "text", chunks: ["unreachable"] }
    ]);

    const providers = new ProviderStore(config.dataDir);
    const { id: providerId, baseUrl } = await providers.create({
      name: "abort-local",
      vendorKey: "local",
      type: "openai_compatible",
      protocol: "openai-completions",
      authKind: "none",
      baseUrl: server.baseUrl,
      models: [{
        id: "fixture",
        displayName: "Fixture",
        contextWindow: 32000,
        maxTokens: 2048,
        thinkingLevels: [],
        defaultThinkingLevel: null,
        supportsImages: false
      }]
    });

    const events: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    const ask = workspaceModel(providers, [], undefined, undefined, { agentDir: config.agentDir });
    const service = new Workspace({
      dataDir: config.dataDir,
      providers,
      project: async () => project,
      authorized: async () => true,
      notify: async () => {},
      emitEvent: async (kind, payload) => {
        events.push({ kind, payload });
      },
      ask
    });
    service.start();

    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) =>
      service.apply("owner", { projectId: "p", key: uuid(), expectedRevision: (await read()).revision, action, ...fields });

    try {
      const run = (await apply("draft", {
        providerId,
        baseUrl,
        modelId: "fixture",
        dispatch: "direct",
        botId: "dev",
        toolPolicy: "coding",
        approvalMode: "ask",
        goal: "Test abort recovery",
        criteria: []
      })).runs[0]!;

      await apply("start", { id: run.id });

      // 1st approval: bash records worker PID!
      await expect.poll(async () => (await read()).pendingApprovals.length, { timeout: 15_000 }).toBe(1);
      const pidApproval = (await read()).pendingApprovals[0]!;
      await service.request("owner", "workspace/approve", {
        projectId: "p",
        approvalId: pidApproval.approvalId,
        decision: "allow_once"
      });

      // 2nd approval: edit blocks awaiting user!
      await expect.poll(async () => (await read()).pendingApprovals.length, { timeout: 15_000 }).toBe(1);
      const workerPid = Number((await readFile(pidFile, "utf8")).trim());
      expect(Number.isSafeInteger(workerPid) && workerPid > 0).toBe(true);
      expect(workerPid).not.toBe(process.pid);
      expect(isProcessAlive(workerPid)).toBe(true);

      // Pause the run while worker is blocked on approval!
      await apply("pause", { id: run.id });

      // Pending approvals & activeActors clear immediately, superseded event emitted, and worker process exits cleanly!
      await expect.poll(async () => (await read()).pendingApprovals.length, { timeout: 5000 }).toBe(0);
      await expect.poll(async () => (await read()).activeActors.length, { timeout: 5000 }).toBe(0);
      await expect.poll(() => isProcessAlive(workerPid), { timeout: 5000 }).toBe(false);
      expect(events.some(e => e.kind === "workspace.approval.resolved" && e.payload.status === "superseded")).toBe(true);
      expect(await readFile(join(project, "note.txt"), "utf8")).toBe("initial\n");
    } finally {
      await service.close();
      await server.close();
    }
  }, 45_000);

  it("6. releases in-flight real worker approval immediately when edit switches approvalMode to auto", async () => {
    const { config, project: rawProject } = await projectFixture("b2-live-auto-");
    const project = await realpath(rawProject);
    await writeFile(join(project, "flag.txt"), "before\n");

    const server = await startScriptedOpenAIServer([
      { type: "text", chunks: ["plan ok"] },
      { type: "tool", id: "call_edit_flag", name: "edit", args: { path: "flag.txt", oldText: "before", newText: "after" } },
      { type: "text", chunks: ["Updated flag.txt"] }
    ]);

    const providers = new ProviderStore(config.dataDir);
    const { id: providerId, baseUrl } = await providers.create({
      name: "auto-local",
      vendorKey: "local",
      type: "openai_compatible",
      protocol: "openai-completions",
      authKind: "none",
      baseUrl: server.baseUrl,
      models: [{
        id: "fixture",
        displayName: "Fixture",
        contextWindow: 32000,
        maxTokens: 2048,
        thinkingLevels: [],
        defaultThinkingLevel: null,
        supportsImages: false
      }]
    });

    const ask = workspaceModel(providers, [], undefined, undefined, { agentDir: config.agentDir });
    const service = new Workspace({
      dataDir: config.dataDir,
      providers,
      project: async () => project,
      authorized: async () => true,
      notify: async () => {},
      ask
    });
    service.start();
    const read = () => service.read("owner", "p");
    const apply = async (action: string, fields: object) =>
      service.apply("owner", { projectId: "p", key: uuid(), expectedRevision: (await read()).revision, action, ...fields });

    try {
      const run = (await apply("draft", {
        providerId,
        baseUrl,
        modelId: "fixture",
        dispatch: "direct",
        botId: "dev",
        path: "flag.txt",
        toolPolicy: "coding",
        approvalMode: "ask",
        deliveryMode: "direct",
        goal: "Flip flag.txt",
        criteria: []
      })).runs[0]!;

      await apply("start", { id: run.id });
      await expect.poll(async () => (await read()).pendingApprovals.length, { timeout: 15_000 }).toBe(1);
      expect((await read()).pendingApprovals[0]?.toolName).toBe("edit");

      // Live edit switches approvalMode -> auto, releasing the blocked worker without calling workspace/approve!
      await apply("edit", { id: run.id, approvalMode: "auto" });

      await expect.poll(async () => (await read()).runs[0]?.status, { timeout: 15_000 }).toBe("approval");
      expect((await read()).pendingApprovals).toEqual([]);
      expect(await readFile(join(project, "flag.txt"), "utf8")).toBe("after\n");
      const ready = (await read()).runs[0]!;
      expect(ready.changedFiles).toEqual(["flag.txt"]);
      expect(ready.deliveryDiff).toContain("-before");
      expect(ready.deliveryDiff).toContain("+after");
    } finally {
      await service.close();
      await server.close();
    }
  }, 45_000);
});
