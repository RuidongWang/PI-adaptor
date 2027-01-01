import { obj } from "../server/request-params.js";
import { field, find, invalid, type Assignment, type Run } from "./state.js";

// A planner may choose among frozen PI Bot identities. It cannot create roles, change budgets or set delivery paths.
export function roster(r: Run) {
  return { coordinator: r.coordinator, parallel: r.parallel,
    candidates: r.members.map(({ id, name, prompt }) => ({ id, name, role: prompt.slice(0, 320) })) };
}

export function validateAssignment(run: Run, value: unknown): Assignment {
  const a = obj(value);
  if (!Array.isArray(a.writers) || (run.parallel ? a.writers.length < 2 || a.writers.length > 4 : a.writers.length !== 1)) {
    invalid("invalid number of authors");
  }
  const writers = a.writers.map(raw => {
    const w = obj(raw);
    return { botId: find(run.members, w.botId).id, task: field(w.task, 1024) };
  });
  const reviewerId = find(run.members, a.reviewerId).id;
  const ids = writers.map(w => w.botId);
  if (run.members.length === 2) {
    if (a.testerId !== undefined && a.testerId !== "") invalid("two-member team has no separate tester");
    if (new Set([...ids, reviewerId]).size !== ids.length + 1 || reviewerId === run.coordinator) {
      invalid("independent verification required");
    }
    return { writers, testerId: "", reviewerId };
  }
  const testerId = find(run.members, a.testerId).id;
  if (new Set([...ids, testerId, reviewerId]).size !== ids.length + 2 ||
      testerId === run.coordinator || reviewerId === run.coordinator) invalid("independent verification required");
  return { writers, testerId, reviewerId };
}

export function parseReply(text: string) {
  return obj(JSON.parse(text.trim().replace(/^`{3}(?:json)?\s*/i, "").replace(/\s*`{3}$/, "")));
}

export function chiefPlan(run: Run, text: string) {
  const parsed = parseReply(text);
  return { plan: field(parsed.plan, 4096), assignment: validateAssignment(run, parsed) };
}
