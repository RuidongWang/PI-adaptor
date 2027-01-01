import { uuid } from "../util/id.js";
import {
  draft, field, find, integer, invalid, manage, strings, taskDefaults, teamPlan, usedModel,
  type Board, type Input, type Routine, type Run
} from "./state.js";
import { validatePath } from "./delivery.js";

const day = 86_400_000;

function calendar(timeZone: string) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  } catch { return invalid("invalid time zone"); }
}

// Represent wall-clock components on a UTC time line for date arithmetic only.
function localTime(format: Intl.DateTimeFormat, at: number) {
  const parts = Object.fromEntries(format.formatToParts(at).map(p => [p.type, Number(p.value)]));
  return Date.UTC(parts.year!, parts.month! - 1, parts.day!, parts.hour!, parts.minute!);
}

function instant(format: Intl.DateTimeFormat, local: number) {
  const offset = (at: number) => localTime(format, at) - at;
  const times = [local - offset(local - day), local - offset(local + day)].sort((a, b) => a - b);
  // On fall-back choose the first occurrence. On spring-forward move through the gap.
  return times.find(time => localTime(format, time) === local) ?? times[1]!;
}

function weekend(date: number) {
  const weekday = new Date(date).getUTCDay();
  return weekday === 0 || weekday === 6;
}

/** Fixed intervals retain their anchor. Calendar schedules keep the selected local time across DST. */
export function nextFire(routine: Routine, now: number): number {
  const interval = routine.intervalMinutes * 60_000;
  if (!routine.schedule || routine.schedule === "interval") {
    return routine.nextAt + (Math.floor((now - routine.nextAt) / interval) + 1) * interval;
  }
  const format = calendar(routine.timeZone);
  const currentDay = Math.floor(localTime(format, now) / day);
  const first = localTime(format, routine.nextAt);
  const startDay = Math.floor(first / day);
  const stride = routine.schedule === "weekly" ? 7 : 1;
  let date = (startDay + Math.max(1, Math.floor((currentDay - startDay) / stride)) * stride) * day;
  const time = (routine.localMinute ?? (first % day) / 60_000) * 60_000;
  for (;;) {
    if (routine.schedule !== "weekdays" || !weekend(date)) {
      const candidate = instant(format, date + time);
      if (candidate > now) return candidate;
    }
    date += stride * day;
  }
}

function setSchedule(routine: Routine, schedule: unknown) {
  if (schedule !== "interval" && schedule !== "daily" && schedule !== "weekdays" && schedule !== "weekly") invalid("invalid schedule");
  const format = calendar(routine.timeZone);
  routine.schedule = schedule;
  delete routine.localMinute;
  if (schedule === "interval") return;
  routine.intervalMinutes = schedule === "weekly" ? 10080 : 1440;
  const first = localTime(format, routine.nextAt);
  routine.localMinute = (first % day) / 60_000;
  if (schedule === "weekdays" && weekend(first)) routine.nextAt = nextFire(routine, routine.nextAt);
}

export function makeRoutine(board: Board, p: Input, device: string, now = Date.now()): Routine {
  const solo = p.dispatch === "direct";
  if (solo ? (p.teamId !== undefined || !p.botId || p.parallel || p.path) :
      (p.dispatch !== undefined || p.botId !== undefined || p.notifyOnResult !== undefined)) {
    invalid("choose a single bot or a fixed team");
  }
  const plan = teamPlan(board, solo ? { ...p, topicId: "" } : p);
  validatePath(plan.path);
  const timeZone = field(p.timeZone, 80);
  const routine: Routine = { id: uuid(), name: field(p.name, 64), enabled: true, timeZone, plan,
    intervalMinutes: integer(p.intervalMinutes, 15, 525600), nextAt: integer(p.nextAt, now - 60_000, now + 366 * day) };
  setSchedule(routine, p.schedule ?? "interval");
  if (!solo) return routine;
  if (p.notifyOnResult !== undefined && typeof p.notifyOnResult !== "boolean") invalid("invalid notification preference");
  routine.notifyOnResult = p.notifyOnResult !== false;
  routine.authorizedBy = device;
  // The conversation is a delivery address only. Never forward the chat history or
  // another topic's memory to this scheduled task. Bind to exactly one bot.
  const member = plan.members[0]!;
  const topicId = field(p.topicId, 180, true);
  let topic = topicId ? find(board.topics, topicId) : board.topics.filter(t => !t.teamId && t.botId === member.id)
    .sort((a, b) => Number(b.members[0]?.version === member.version) - Number(a.members[0]?.version === member.version) ||
      (b.messages.at(-1)?.at ?? 0) - (a.messages.at(-1)?.at ?? 0))[0];
  if (!topic) {
    manage(board, { action: "topic", botId: member.id, name: member.name });
    topic = board.topics[0]!;
  }
  if (topic.teamId || topic.botId !== member.id || topic.members.length !== 1 || topic.members[0]?.id !== member.id) {
    invalid("choose this bot's private conversation");
  }
  plan.topicId = topic.id;
  return routine;
}

/** Patch the saved copy. Never resolve live members, defaults or a different conversation on edit. */
export function editRoutine(routine: Routine, p: Input, now = Date.now()) {
  const fields = ["name", "goal", "criteria", "nextAt", "timeZone", "schedule", "intervalMinutes", "notifyOnResult",
    "toolPolicy", "approvalMode", "deliveryMode", "maxRequests", "maxTokens", "maxSeconds", "maxRepairs", "unlimitedRepairs"];
  if (!fields.some(key => p[key] !== undefined) || Object.keys(p).some(key => !fields.includes(key) &&
      !["projectId", "key", "expectedRevision", "action", "id", "providerKeys"].includes(key))) invalid("invalid routine edit");
  const plan = routine.plan;
  if (p.name !== undefined) routine.name = field(p.name, 64);
  if (p.goal !== undefined) plan.goal = field(p.goal, 8192);
  if (p.criteria !== undefined) plan.criteria = strings(p.criteria, 10, 512, true);
  if (p.notifyOnResult !== undefined) {
    if (plan.dispatch !== "direct" || typeof p.notifyOnResult !== "boolean") invalid("invalid notification preference");
    routine.notifyOnResult = p.notifyOnResult;
  }
  const settings = taskDefaults(p, plan);
  if (!settings.unlimitedRepairs) delete plan.unlimitedRepairs;
  Object.assign(plan, settings);
  // An untouched date may have advanced while the editor was open, or be overdue on a paused plan.
  if (p.nextAt !== undefined || p.intervalMinutes !== undefined || p.timeZone !== undefined || p.schedule !== undefined) {
    if (p.nextAt !== undefined) routine.nextAt = integer(p.nextAt, now + 1, now + 366 * day);
    if (p.timeZone !== undefined) routine.timeZone = field(p.timeZone, 80);
    if (p.intervalMinutes !== undefined) routine.intervalMinutes = integer(p.intervalMinutes, 15, 525600);
    const schedule = p.schedule ?? routine.schedule ?? "interval";
    if (p.intervalMinutes !== undefined && schedule !== "interval" && p.intervalMinutes !== (schedule === "weekly" ? 10080 : 1440)) {
      invalid("interval does not match schedule");
    }
    setSchedule(routine, schedule);
    if (routine.enabled && routine.nextAt <= now) routine.nextAt = nextFire(routine, now);
  }
  routine.editRevision = (routine.editRevision ?? 0) + 1;
}

export function hasRoutineDestination(board: Board, routine: Routine): boolean {
  const { botId, topicId } = routine.plan;
  return !!botId && board.bots.some(bot => bot.id === botId) && board.topics.some(t =>
    t.id === topicId && !t.teamId && t.botId === botId && t.members.length === 1 && t.members[0]?.id === botId);
}

/** Both triggers start from the saved plan. Only the timer owns nextAt and delegation counters. */
export function routineRun(routine: Routine, now: number, manual = false): Run {
  const run = draft(routine.plan, routine.id);
  run.createdAt = now;
  if (manual) run.manualRoutine = true;
  if (run.dispatch === "direct") {
    run.routineName = routine.name;
    run.routineTimeZone = routine.timeZone;
    run.notifyOnResult = routine.notifyOnResult !== false;
    run.stage = "write";
  }
  return run;
}

export type RoutineResult = { projectId: string; runId: string; topicId: string; failed: boolean; at: number };

/** Append the message and settle the run in the same board commit. */
export function deliverRoutineResult(board: Board, run: Run): RoutineResult | undefined {
  if (!run.routineId || !(run.automatic || run.manualRoutine) || run.dispatch !== "direct" || run.resultTopicId ||
      !["approval", "failed", "budget", "paused", "conflict"].includes(run.status)) return;
  const routine = board.routines.find(item => item.id === run.routineId && item.plan.dispatch === "direct");
  if (!routine || (!routine.enabled && !run.manualRoutine) || routine.plan.topicId !== run.topicId || routine.plan.botId !== run.botId) return;
  const topic = board.topics.find(t => t.id === run.topicId && !t.teamId && t.botId === run.botId &&
    t.members.length === 1 && t.members[0]?.id === run.botId);
  if (!topic || topic.messages.some(m => m.routineRunId === run.id)) return;
  const failed = run.status !== "approval";
  const at = Date.now();
  if (run.status === "budget") run.note = "本次执行已达到预算上限，请核对执行记录。";
  const text = failed ? "本次例行任务未完成。" + run.note : run.artifact;
  const message = { id: uuid(), author: run.coordinator, text, at, tokens: run.tokens,
    routineName: run.routineName ?? routine.name, routineRunId: run.id, routineFailed: failed,
    ...(run.manualRoutine ? { manualRoutine: true } : {}), ...usedModel(run.members[0]!, run) };
  topic.messages.push(message);
  run.resultTopicId = topic.id;
  run.notifyOnResult = routine.notifyOnResult !== false;
  run.resultAt = at;
  run.status = failed ? "failed" : "completed";
  if (!failed) run.note = "例行任务结果已发送到私聊";
  return { projectId: board.projectId, runId: run.id, topicId: topic.id, failed, at };
}
