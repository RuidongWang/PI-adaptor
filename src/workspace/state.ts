import { HostError } from "../errors.js";
import { uuid } from "../util/id.js";
import { obj } from "../server/request-params.js";

export const HOST_WORKSPACE_OWNER = "host";

export type Input = Record<string, unknown>;
export type Scope = { owner: string; projectId: string };
export type Binding = { providerId: string; modelId: string; baseUrl: string };
export type ToolPolicy = "none" | "read_only" | "coding" | "full_access";
export type ApprovalMode = "ask" | "auto";
export type DeliveryMode = "direct" | "proposal";
export const DEFAULT_TOOL_POLICY: ToolPolicy = "read_only";
export const DEFAULT_APPROVAL_MODE: ApprovalMode = "ask";
export const DEFAULT_DELIVERY_MODE: DeliveryMode = "direct";
export const DEFAULT_CHAT_READ_ONLY_TOOLS = true;
export type StepToolTrace = {
  id: string;
  name: string;
  status: "completed" | "failed";
  inputSummary?: string;
  outputPreview?: string;
  durationMs?: number;
};
export type ActiveActorToolState = {
  toolCallId: string;
  toolName: string;
  status: "running" | "completed" | "failed";
  inputSummary?: string;
  outputPreview?: string;
  durationMs?: number;
};
export type ActiveActorState = {
  projectId: string;
  runId: string;
  topicId: string;
  stepId: string;
  botId: string;
  kind: Stage | "chat";
  attempt: number;
  taskRevision: number;
  assignedTask?: string;
  modelId: string;
  providerId: string;
  startedAt: number;
  text: string;
  tools: ActiveActorToolState[];
};
export type Bot = { id: string; name: string; prompt: string; skill: string; modelId: string; thinking: string; version: number;
  providerId?: string; baseUrl?: string };
type UsedModel = { providerId?: string; modelId?: string; thinking?: string };
export type Team = { id: string; name: string; members: string[]; coordinator: string; version: number };
export type DiscussionMode = "opinion" | "inspect" | "operate";
export type DiscussionOutcome = "met" | "partial" | "needsInput";
export type Message = UsedModel & { id: string; text: string; author: string; at: number; tokens: number;
  discussionId?: string; replyTo?: string; outcome?: DiscussionOutcome; tools?: StepToolTrace[];
  routineRunId?: string; routineName?: string; routineFailed?: boolean; manualRoutine?: boolean };
export type Topic = { id: string; name: string; botId: string; teamId: string; members: Bot[]; coordinator: string;
  discussion?: { botId: string; mode: DiscussionMode | "chair"; focus?: string; toolPolicy: Exclude<ToolPolicy, "full_access"> };
  messages: Message[]; pending?: string; discussionStopped?: boolean; error?: string; readOnlyTools?: boolean; archivedResultCount?: number };
export type Memory = { id: string; text: string; scope: "personal" | "bot" | "topic" | "project"; target: string; source: string; enabled: boolean };
export type Budget = { maxRequests: number; maxTokens: number; maxSeconds: number; maxRepairs: number; unlimitedRepairs?: boolean };
export type TaskBudgetDefaults = Budget & {
  toolPolicy?: ToolPolicy;
  approvalMode?: ApprovalMode;
  deliveryMode?: DeliveryMode;
  chatReadOnlyTools?: boolean;
};
export type Assignment = { writers: { botId: string; task: string }[]; testerId: string; reviewerId: string };
export type ReviewPreference = { review: boolean; evolution: boolean };
export type ReviewSettings = { bots: Record<string, ReviewPreference>; teams: Record<string, ReviewPreference> };
export type BotDesign = UsedModel & { id: string; topicId: string; messageId: string; name: string; prompt: string; skill: string;
  status: "pending" | "ready" | "failed" | "interrupted" | "created"; tokens: number; note: string; createdBotId?: string };
export type Reflection = { status: "running" | "ready" | "failed" | "interrupted"; analysis: string; lesson: string;
  revision: string; note: string; tokens: number; at: number; analysisOnly?: boolean };
export type Plan = Binding & Budget & { goal: string; criteria: string[]; path: string; teamId: string; members: Bot[];
  topicId: string; coordinator: string; parallel: boolean; dispatch?: "chief" | "direct"; botId?: string;
  toolPolicy?: ToolPolicy; approvalMode?: ApprovalMode; deliveryMode?: DeliveryMode };
export type ScheduleKind = "interval" | "daily" | "weekdays" | "weekly";
export type Routine = { id: string; name: string; enabled: boolean; intervalMinutes: number; timeZone: string; nextAt: number; plan: Plan;
  schedule?: ScheduleKind; localMinute?: number; notifyOnResult?: boolean; needsAuthorization?: boolean;
  authorizedBy?: string; issue?: string; editRevision?: number };
export type Stage = "plan" | "write" | "merge" | "test" | "review";
export type Step = UsedModel & { id: string; kind: Stage | "revise"; taskRevision: number; attempt: number; author: string; digest: string;
  passed: boolean; text: string; at: number; tokens: number; evidence: string[]; tools?: StepToolTrace[] };
export type Status = "draft" | "planning" | "planned" | "running" | "paused" | "budget" | "approval" | "conflict" |
  "uncertain" | "failed" | "completed" | "accepted" | "canceled";
export type Run = Plan & { id: string; originalGoal: string; originalCriteria: string[]; taskRevision: number; attempt: number;
  requests: number; tokens: number; elapsed: number; repairs: number; status: Status; stage: Stage; steps: Step[];
  routineId: string; createdAt: number; startedAt: number; note: string; artifact: string; digest: string; baseline: string;
  plan: string; feedback: string; automatic: boolean; planOnly: boolean; confirmation?: string; assignment?: Assignment;
  reflection?: Reflection; sourceRunId?: string; archivedStepCount?: number; changedFiles?: string[]; deliveryDiff?: string;
  diskEditsApplied?: boolean; resultTopicId?: string; notifyOnResult?: boolean; resultAt?: number;
  routineName?: string; routineTimeZone?: string; manualRoutine?: boolean };
export type Board = { projectId: string; chiefId: string; revision: number; bots: Bot[]; teams: Team[]; topics: Topic[]; runs: Run[];
  memories: Memory[]; routines: Routine[]; reviewSettings: ReviewSettings; taskBudgetDefaults: TaskBudgetDefaults; botDesign?: BotDesign };

export function invalid(message: string): never { throw new HostError("INVALID_ARGUMENT", message); }
export function conflict(message: string): never { throw new HostError("CONFLICT", message); }
export function field(value: unknown, limit = 180, optional = false): string {
  if (optional && (value === undefined || value === "")) return "";
  if (typeof value !== "string" || !value.trim() || value.includes("\0") || value.length > limit) invalid("invalid workspace text");
  return value.trim();
}
export function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) invalid("invalid workspace limit");
  return value;
}
export function strings(value: unknown, max: number, length = 180, allowEmpty = false) {
  if (!Array.isArray(value) || (!allowEmpty && !value.length) || value.length > max) invalid("invalid workspace list");
  const items = value.map(s => field(s, length));
  if (new Set(items).size !== items.length) invalid("duplicate workspace entry");
  return items;
}
export function parseToolPolicy(value: unknown): ToolPolicy | undefined {
  if (value === undefined) return undefined;
  if (value === "none" || value === "read_only" || value === "coding" || value === "full_access") return value;
  invalid("invalid tool policy");
}
export function parseApprovalMode(value: unknown): ApprovalMode | undefined {
  if (value === undefined) return undefined;
  if (value === "ask" || value === "auto") return value;
  invalid("invalid approval mode");
}
export function parseDeliveryMode(value: unknown): DeliveryMode | undefined {
  if (value === undefined) return undefined;
  if (value === "direct" || value === "proposal") return value;
  invalid("invalid delivery mode");
}
export function parseChatReadOnlyTools(value: unknown): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  invalid("invalid chat read-only tools setting");
}
export function effectiveToolPolicy(source?: { toolPolicy?: ToolPolicy }): ToolPolicy {
  return source?.toolPolicy ?? DEFAULT_TOOL_POLICY;
}
export function allowsCodeChanges(policy: ToolPolicy | undefined) {
  return policy === "coding" || policy === "full_access";
}
export function effectiveApprovalMode(source?: { approvalMode?: ApprovalMode; toolPolicy?: ToolPolicy }): ApprovalMode {
  // Preserve the user's previous coding preference for when they leave full access.
  if (source?.toolPolicy === "full_access") return "auto";
  return source?.approvalMode ?? DEFAULT_APPROVAL_MODE;
}
export function effectiveDeliveryMode(source?: { deliveryMode?: DeliveryMode }): DeliveryMode {
  return source?.deliveryMode ?? DEFAULT_DELIVERY_MODE;
}
export function effectiveChatReadOnlyTools(defaults?: TaskBudgetDefaults, topic?: Topic): boolean {
  return topic?.readOnlyTools ?? defaults?.chatReadOnlyTools ?? DEFAULT_CHAT_READ_ONLY_TOOLS;
}
export function find<T extends { id: string }>(items: T[], id: unknown): T {
  const item = items.find(v => v.id === id);
  if (!item) throw new HostError("NOT_FOUND", "workspace item not found");
  return item;
}
export function binding(p: Input): Binding {
  return { providerId: field(p.providerId, 240), modelId: field(p.modelId, 240), baseUrl: field(p.baseUrl, 2048) };
}
export function budget(p: Input, current?: Budget): Budget {
  const tokens = p.maxTokens ?? current?.maxTokens ?? 64000;
  const seconds = p.maxSeconds ?? current?.maxSeconds ?? 900;
  if (p.unlimitedRepairs !== undefined && typeof p.unlimitedRepairs !== "boolean") invalid("invalid repair setting");
  const unlimitedRepairs = p.unlimitedRepairs ?? (p.maxRepairs === undefined && current?.unlimitedRepairs);
  return { maxRequests: integer(p.maxRequests ?? current?.maxRequests ?? 15, 0, 100),
    maxTokens: tokens === 0 ? 0 : integer(tokens, 1024, 1000000),
    maxSeconds: seconds === 0 ? 0 : integer(seconds, 10, 86400),
    maxRepairs: integer(p.maxRepairs ?? current?.maxRepairs ?? 2, 0, 5),
    ...(unlimitedRepairs ? { unlimitedRepairs: true } : {}) };
}
export function taskDefaults(p: Input, current?: TaskBudgetDefaults): TaskBudgetDefaults {
  const toolPolicy = p.toolPolicy !== undefined ? parseToolPolicy(p.toolPolicy) : current?.toolPolicy;
  const approvalMode = p.approvalMode !== undefined ? parseApprovalMode(p.approvalMode) : current?.approvalMode;
  const deliveryMode = p.deliveryMode !== undefined ? parseDeliveryMode(p.deliveryMode) : current?.deliveryMode;
  const chatReadOnlyTools = p.chatReadOnlyTools !== undefined ? parseChatReadOnlyTools(p.chatReadOnlyTools) : current?.chatReadOnlyTools;
  return {
    ...budget(p, current),
    ...(toolPolicy !== undefined ? { toolPolicy } : {}),
    ...(approvalMode !== undefined ? { approvalMode } : {}),
    ...(deliveryMode !== undefined ? { deliveryMode } : {}),
    ...(chatReadOnlyTools !== undefined ? { chatReadOnlyTools } : {})
  };
}
export function canRepair(run: Run) {
  return run.unlimitedRepairs === true || run.repairs < run.maxRepairs;
}
export function increasesBudget(previous: Budget, next: Budget) {
  const limits = ["maxRequests", "maxTokens", "maxSeconds"] as const;
  const raisesRepairs = !previous.unlimitedRepairs && (next.unlimitedRepairs === true || next.maxRepairs > previous.maxRepairs);
  return raisesRepairs || limits.some(key =>
    previous[key] > 0 && (next[key] === 0 || next[key] > previous[key]));
}
export function bot(p: Input, id = uuid(), version = 1): Bot {
  const thinking = field(p.thinking, 12, true);
  if (!["", "off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(thinking)) invalid("unsupported thinking level");
  const providerId = field(p.providerId, 240, true), baseUrl = field(p.baseUrl, 2048, true);
  const modelId = field(p.modelId, 240, true);
  if (!!providerId !== !!baseUrl || (providerId && !modelId)) invalid("incomplete bot model binding");
  return { id, version, name: field(p.name, 64), prompt: field(p.prompt, 8192), skill: field(p.skill, 16384, true),
    modelId, thinking, ...(providerId ? { providerId, baseUrl } : {}) };
}
export function resolvedModel(member: Bot, fallback: Binding): Binding {
  if (member.providerId || member.baseUrl) return binding(member);
  return { providerId: fallback.providerId, baseUrl: fallback.baseUrl, modelId: member.modelId || fallback.modelId };
}
export function usedModel(member: Bot, fallback: Binding) {
  const { providerId, modelId } = resolvedModel(member, fallback);
  return { providerId, modelId, thinking: member.thinking };
}
const chiefId = "pi-chief";
function chiefBot() {
  return bot({ name: "Pi", prompt: "你是当前项目的首席 PI Bot。梳理目标，根据成员专长分工、协调交付，说明需要用户决定的事项。只报告实际完成的步骤。" }, chiefId);
}
// Settings belong to the live project, never to a frozen role, plan, topic or portable template.
function reviewDefaults(bots: Bot[], teams: Team[], previous?: ReviewSettings): ReviewSettings {
  const entries = (items: { id: string }[], old?: Record<string, ReviewPreference>) => Object.fromEntries(
    items.map(({ id }) => [id, old?.[id] ?? { review: !previous, evolution: !previous }]));
  return { bots: entries(bots, previous?.bots), teams: entries(teams, previous?.teams) };
}

/** Preserve the scope of old project grants on upgrade. New and imported identities start off. */
export function normalizeBoard(board: Board): Board {
  if (!board.chiefId) {
    board.chiefId = chiefId;
    if (!board.bots.some(b => b.id === chiefId)) board.bots.push(chiefBot());
  }
  board.reviewSettings = reviewDefaults(board.bots, board.teams, board.reviewSettings);
  return board;
}
export function emptyBoard(projectId: string): Board {
  const bots = [bot({ name: "全栈开发", prompt: "负责协调和实现，交付可验证、完整的文件或文稿。" }, "dev"),
    bot({ name: "测试工程师", prompt: "独立验证所有验收条件，列出失败原因和可复现证据，不能把未运行的测试说成通过。" }, "qa"),
    bot({ name: "审查员", prompt: "只读审查准确性、风险和遗漏，发现问题必须明确退回。" }, "review")];
  const teams = [{ id: "dev", name: "轻量开发组", coordinator: "dev", members: bots.map(b => b.id), version: 1 }];
  bots.unshift(chiefBot());
  return { revision: 0, projectId, chiefId, bots, teams, reviewSettings: reviewDefaults(bots, teams), taskBudgetDefaults: budget({}),
    topics: [], runs: [], memories: [], routines: [] };
}
export function teamPlan(b: Board, p: Input): Plan {
  const dispatch = p.dispatch;
  if (dispatch !== undefined && dispatch !== "direct" && dispatch !== "chief") invalid("unknown task dispatch");
  const team = p.teamId ? find(b.teams, p.teamId) : undefined;
  if (!team && !dispatch) invalid("choose a team");
  const coordinator = dispatch === "direct" ? find(b.bots, p.botId).id : team?.coordinator ?? b.chiefId;
  if (p.botId && p.botId !== coordinator) invalid("unrelated bot");
  if (team && !team.members.includes(coordinator)) invalid("not a team member");
  const topicId = field(p.topicId, 180, true);
  if (topicId) {
    const topic = find(b.topics, topicId);
    if (team ? topic.teamId !== team.id || topic.botId : topic.botId !== coordinator || topic.teamId) invalid("unrelated topic");
    const audience = team?.members ?? [coordinator];
    if (topic.coordinator !== (team?.coordinator ?? coordinator) || topic.members.length !== audience.length ||
        audience.some(id => !topic.members.some(m => m.id === id && m.version === find(b.bots, id).version))) {
      conflict("membership has changed; create a new discussion or start without topic memory");
    }
  }
  const others = dispatch === "direct" ? [] : (team ? team.members.map(id => find(b.bots, id)) : b.bots);
  const members = [find(b.bots, coordinator), ...others.filter(m => m.id !== coordinator)];
  if (dispatch !== "direct" && members.length < 2) invalid("a writer and an independent reviewer are required");
  if (p.parallel === true && members.length < 4) invalid("parallel work requires another independent writer");
  const toolPolicy = p.toolPolicy !== undefined ? parseToolPolicy(p.toolPolicy) : b.taskBudgetDefaults.toolPolicy;
  const approvalMode = p.approvalMode !== undefined ? parseApprovalMode(p.approvalMode) : b.taskBudgetDefaults.approvalMode;
  const deliveryMode = p.deliveryMode !== undefined ? parseDeliveryMode(p.deliveryMode) : b.taskBudgetDefaults.deliveryMode;
  const criteria = p.criteria === undefined ? [] : strings(p.criteria, 10, 512, true);
  return { ...binding(p), ...budget(p, b.taskBudgetDefaults), goal: field(p.goal, 8192), criteria,
    path: field(p.path, 240, true), topicId, teamId: team?.id ?? "", coordinator,
    ...(dispatch ? { dispatch } : {}), ...(dispatch === "direct" ? { botId: coordinator } : {}),
    ...(toolPolicy !== undefined ? { toolPolicy } : {}),
    ...(approvalMode !== undefined ? { approvalMode } : {}),
    ...(deliveryMode !== undefined ? { deliveryMode } : {}),
    members: structuredClone(members), parallel: p.parallel === true };
}
export function draft(plan: Plan, routineId = ""): Run {
  return { ...structuredClone(plan), id: uuid(), originalGoal: plan.goal, originalCriteria: [...plan.criteria],
    taskRevision: 0, attempt: 0, requests: 0, tokens: 0, elapsed: 0, repairs: 0, status: "draft", stage: "plan", steps: [],
    createdAt: Date.now(), startedAt: 0, routineId, note: "", artifact: "", digest: "", baseline: "", plan: "", feedback: "",
    automatic: false, planOnly: false };
}
export function brief(b: Board, who: string, topicId: string, privateChat = false) {
  const audience = b.topics.find(t => t.id === topicId && t.members.some(member => member.id === who));
  const buckets: Record<Memory["scope"], string[]> = { topic: [], bot: [], personal: [], project: [] };
  for (const m of b.memories) {
    if (!m.enabled) continue;
    if (m.scope === "project") buckets.project.push(m.text);
    else if (audience && m.scope === "topic" && m.target === topicId) buckets.topic.push(m.text);
    else if (privateChat && (m.scope === "personal" || (m.scope === "bot" && m.target === who))) buckets[m.scope].push(m.text);
  }
  const order: Memory["scope"][] = ["topic", "bot", "personal", "project"];
  const picked: Record<Memory["scope"], string[]> = { topic: [], bot: [], personal: [], project: [] };
  let total = 0;
  for (let idx = 0; total < 12; idx++) {
    let progressed = false;
    for (const scope of order) {
      const item = buckets[scope][idx];
      if (item === undefined) continue;
      picked[scope].push(item);
      progressed = true;
      if (++total === 12) break;
    }
    if (!progressed) break;
  }
  return order.flatMap(scope => picked[scope]);
}
/** Only the existing group's own members can consider a free discussion. */
export function discussionMembers(topic: Topic): Bot[] {
  const { members, coordinator } = topic;
  if (topic.botId || !topic.teamId || members.length < 2 || members.length > 6 ||
      new Set(members.map(m => m.id)).size !== members.length) invalid("a group discussion requires 2–6 members");
  find(members, coordinator);
  return members;
}

// Give the discussion a small projection of its own task cards. No files, other topics or private prompts.
export function discussionContext(b: Board, topic: Topic) {
  const members = topic.botId === b.chiefId ? b.bots : topic.members;
  const tasks = b.runs.filter(r => r.topicId === topic.id).slice(0, 5).map(r => {
    const name = (id: string) => r.members.find(m => m.id === id)?.name;
    const team = r.dispatch === "direct" ? undefined : r.assignment ?? (r.dispatch ? undefined : {
      writers: [r.members[0]!, ...(r.parallel ? r.members.slice(3) : [])].map(m => ({ botId: m.id })),
      testerId: r.members.length >= 3 ? r.members[1]!.id : "",
      reviewerId: r.members.length >= 3 ? r.members[2]!.id : r.members[1]!.id
    });
    return { goal: r.goal.slice(0, 240), status: r.status, stage: r.stage, repairs: r.repairs,
      lead: name(r.coordinator), writers: team?.writers.map(w => name(w.botId)),
      tester: team?.testerId ? name(team.testerId) : undefined, reviewer: team && name(team.reviewerId) };
  });
  return { assistants: members.slice(0, 32).map(m => ({ id: m.id, name: m.name })), tasks };
}
export function manage(b: Board, p: Input) {
  const id = p.id ? field(p.id) : uuid();
  switch (p.action) {
    case "bot": {
      const old = p.id ? find(b.bots, id) : undefined;
      if ((p.providerId === undefined) !== (p.baseUrl === undefined)) invalid("choose a complete provider binding");
      if (p.providerId === "" && p.modelId !== "") invalid("clear both service and model");
      // Older clients know only modelId. They must not silently detach a pinned endpoint.
      const next = bot({ ...old, ...p }, id, (old?.version ?? 0) + 1);
      if (!old) { b.bots.unshift(next); break; }
      // The store refreshes topic models for all projects when committing the shared role.
      b.bots[b.bots.indexOf(old)] = next;
      break;
    }
    case "team": {
      const members = strings(p.members, 6);
      if (members.length < 2) invalid("a team requires at least two members");
      members.forEach(v => find(b.bots, v));
      const coordinator = field(p.coordinator);
      if (!members.includes(coordinator)) invalid("coordinator must belong to team");
      const old = p.id ? find(b.teams, id) : undefined;
      const entry = { id, name: field(p.name, 64), members, coordinator, version: (old?.version ?? 0) + 1 };
      if (old) Object.assign(old, entry); else b.teams.unshift(entry);
      break;
    }
    case "topic": {
      if (!!p.teamId === !!p.botId) invalid("choose one audience");
      if (p.readOnlyTools !== undefined && typeof p.readOnlyTools !== "boolean") invalid("invalid topic read-only tools setting");
      const team = p.teamId ? find(b.teams, p.teamId) : undefined;
      const coordinator = team?.coordinator ?? find(b.bots, p.botId).id;
      b.topics.unshift({ id: uuid(), name: field(p.name, 80), teamId: team?.id ?? "", botId: team ? "" : coordinator,
        coordinator, members: structuredClone((team?.members ?? [coordinator]).map(v => find(b.bots, v))), messages: [],
        ...(p.readOnlyTools !== undefined ? { readOnlyTools: p.readOnlyTools } : {}) });
      break;
    }
    case "topicSettings": {
      const topic = find(b.topics, p.topicId);
      if (p.readOnlyTools === null) delete topic.readOnlyTools;
      else if (typeof p.readOnlyTools === "boolean") topic.readOnlyTools = p.readOnlyTools;
      else invalid("invalid topic read-only tools setting");
      break;
    }
    case "memory": {
      const scope = p.scope;
      if (scope !== "bot" && scope !== "topic" && scope !== "personal" && scope !== "project") invalid("unknown memory scope");
      const target = scope === "bot" ? find(b.bots, p.target).id : scope === "topic" ? find(b.topics, p.target).id : "";
      const entry: Memory = { id, scope, target, enabled: p.enabled !== false, text: field(p.text, 2048), source: field(p.source, 200, true) };
      if (p.id) b.memories.splice(b.memories.indexOf(find(b.memories, id)), 1);
      b.memories.unshift(entry);
      break;
    }
    case "remove": {
      if (p.target === "bot" && (id === b.chiefId || b.teams.some(t => t.members.includes(id)))) conflict("member still assigned");
      if (p.target === "topic" && find(b.topics, id).pending) conflict("reply pending");
      if (p.target === "topic" && b.routines.some(r => r.plan.dispatch === "direct" && r.plan.topicId === id)) {
        conflict("remove the associated solo schedule before deleting its private chat");
      }
      const collection = ({ bot: b.bots, team: b.teams, topic: b.topics, memory: b.memories, routine: b.routines,
        run: b.runs } as Record<string, { id: string }[]>)[field(p.target)];
      if (!Array.isArray(collection)) invalid("invalid target");
      if (p.target === "run") {
        const run = find(b.runs, id);
        if (!terminal(run) || run.reflection?.status === "running") conflict("cancel the task or review first");
        if (b.runs.some(r => r.sourceRunId === id && !terminal(r))) conflict("active improvement needs this source");
      }
      collection.splice(collection.indexOf(find(collection, id)), 1);
      if (p.target === "bot" || p.target === "topic") b.memories = b.memories.filter(m => m.target !== id);
      break;
    }
    default: invalid("unsupported workspace command");
  }
}
export function terminal(run: Run) { return ["canceled", "completed", "accepted", "failed"].includes(run.status); }
export function active(run: Run) { return run.status === "running" || run.status === "planning"; }
export type Credential = { providerId: string; baseUrl: string; apiKey: string } | undefined;
export type ProviderKeys = NonNullable<Credential>[];
export function credentials(p: Input): ProviderKeys {
  if (p.providerKeys !== undefined && (p.apiKey !== undefined || p.providerBinding !== undefined)) invalid("mixed credentials");
  const keys = p.providerKeys ?? (p.apiKey || p.providerBinding ? [{ ...obj(p.providerBinding), apiKey: p.apiKey }] : []);
  if (!Array.isArray(keys) || keys.length > 64) invalid("invalid provider keys");
  const parsed = keys.map(entry => {
    const key = obj(entry);
    return { providerId: field(key.providerId, 240), baseUrl: field(key.baseUrl, 2048), apiKey: field(key.apiKey, 16384) };
  });
  if (new Set(parsed.map(k => k.providerId)).size !== parsed.length) invalid("duplicate provider key");
  return parsed;
}
export function keyFor(keys: ProviderKeys, model: Binding): Credential {
  return keys.find(k => k.providerId === model.providerId && k.baseUrl === model.baseUrl);
}
