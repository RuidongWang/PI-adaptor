import { isDeepStrictEqual } from "node:util";
import { uuid } from "../util/id.js";
import { budget, normalizeBoard, type Board, type Bot, type Team, type Plan } from "./state.js";

/** Shared preferences belong to the authenticated owner. Task and routine snapshots remain private to the project. */
export type Library = Pick<Board, "chiefId" | "bots" | "teams" | "taskBudgetDefaults">;
export function libraryOf({ chiefId, bots, teams, taskBudgetDefaults }: Board): Library {
  return { chiefId, bots, teams, taskBudgetDefaults };
}

function insert<T extends Bot | Team>(items: T[], item: T) {
  const match = items.find(v => v.id === item.id);
  if (match && isDeepStrictEqual({ ...match, version: item.version }, item)) {
    match.version = Math.max(match.version, item.version);
    return match.id;
  }
  // The same built-in ID can have been customized differently in different projects.
  const copy = structuredClone(item);
  if (match) {
    copy.id = uuid();
    if (items.some(v => v.name === copy.name)) {
      const suffix = " · " + copy.id.slice(0, 6);
      copy.name = copy.name.slice(0, 64 - suffix.length).replace(/[\uD800-\uDBFF]$/, "") + suffix;
    }
  }
  items.push(copy);
  return copy.id;
}

/** Migrate only colliding IDs. Never combine unrelated same-name roles or copy one project's private state to another. */
export function mergeLibraries(boards: Board[]): Library {
  const library: Library = { chiefId: boards[0]!.chiefId, bots: [], teams: [], taskBudgetDefaults: budget({}) };
  const liveBots = new Set(boards.flatMap(b => b.bots.map(x => x.id)));
  const liveTeams = new Set(boards.flatMap(b => b.teams.map(x => x.id)));
  for (const board of boards) {
    const bots = new Map<string, string>(), teams = new Map<string, string>();
    const bot = (id: string) => bots.get(id) ?? id;
    const team = (id: string) => teams.get(id) ?? id;
    for (const b of board.bots) bots.set(b.id, insert(library.bots, b));
    for (const t of board.teams) teams.set(t.id, insert(library.teams,
      { ...t, members: t.members.map(bot), coordinator: bot(t.coordinator) }));
    // A removed participant must not acquire a different project's model or review preferences.
    for (const prior of [...board.topics, ...board.runs, ...board.routines.map(r => r.plan)]) {
      for (const m of prior.members) if (!bots.has(m.id) && liveBots.has(m.id)) bots.set(m.id, uuid());
      if (prior.teamId && !teams.has(prior.teamId) && liveTeams.has(prior.teamId)) teams.set(prior.teamId, uuid());
    }
    if (![...bots, ...teams].some(([old, current]) => old !== current)) continue;
    function remapPlan(plan: Plan) {
      plan.teamId = team(plan.teamId);
      plan.coordinator = bot(plan.coordinator);
      if (plan.botId) plan.botId = bot(plan.botId);
      for (const m of plan.members) m.id = bot(m.id);
    }
    for (const t of board.topics) {
      t.botId = bot(t.botId);
      t.teamId = team(t.teamId);
      t.coordinator = bot(t.coordinator);
      for (const member of t.members) member.id = bot(member.id);
      for (const m of t.messages) m.author = bot(m.author);
    }
    for (const m of board.memories) if (m.scope === "bot") m.target = bot(m.target);
    if (board.botDesign?.createdBotId) board.botDesign.createdBotId = bot(board.botDesign.createdBotId);
    for (const r of board.routines) remapPlan(r.plan);
    for (const r of board.runs) {
      remapPlan(r);
      for (const step of r.steps) step.author = bot(step.author);
      if (!r.assignment) continue;
      if (r.assignment.testerId) r.assignment.testerId = bot(r.assignment.testerId);
      r.assignment.reviewerId = bot(r.assignment.reviewerId);
      for (const writer of r.assignment.writers) writer.botId = bot(writer.botId);
    }
    board.reviewSettings.bots = Object.fromEntries(Object.entries(board.reviewSettings.bots).map(([k,v]) => [bot(k), v]));
    board.reviewSettings.teams = Object.fromEntries(Object.entries(board.reviewSettings.teams).map(([k,v]) => [team(k), v]));
  }
  return library;
}

/** Refresh the model used for future messages. Topic prompts and saved task/routine snapshots stay frozen. */
export function withLibrary(board: Board, library: Library): Board {
  const live = new Map(library.bots.map(bot => [bot.id, bot]));
  for (const topic of board.topics) for (const member of topic.members) {
    const role = live.get(member.id);
    if (!role) continue;
    if (member.name === role.name && member.prompt === role.prompt && member.skill === role.skill) member.version = role.version;
    member.modelId = role.modelId;
    member.thinking = role.thinking;
    if (role.providerId && role.baseUrl) { member.providerId = role.providerId; member.baseUrl = role.baseUrl; }
    else { delete member.providerId; delete member.baseUrl; }
  }
  board.memories = board.memories.filter(m => m.scope !== "bot" || live.has(m.target));
  if (board.botDesign?.createdBotId && !live.has(board.botDesign.createdBotId)) delete board.botDesign;
  return normalizeBoard(Object.assign(board, library));
}
