import { sha256, uuid } from "../util/id.js";
import { fingerprint } from "./delivery.js";
import { validateAssignment } from "./assignment.js";
import { conflict, usedModel, type Bot, type Run, type Step } from "./state.js";

// An explicit finite language. User-supplied tests cannot become shell commands or regular expressions.
function inspect(text: string, rule: string) {
  const colon = rule.indexOf(":");
  if (colon < 1 || !rule.slice(colon + 1).trim()) return;
  const value = rule.slice(colon + 1).trim();
  switch (rule.slice(0, colon)) {
    case "contains": return text.includes(value);
    case "excludes": return !text.includes(value);
    case "heading": return text.split("\n").some(line => /^#{1,6}\s/.test(line) && line.replace(/^#{1,6}\s+/, "").trim() === value);
    case "jsonKey": {
      try {
        const document: unknown = JSON.parse(text);
        return !!document && typeof document === "object" && !Array.isArray(document) && Object.hasOwn(document, value);
      } catch { return false; }
    }
  }
}
export function evidence(run: Run, reply: string) {
  let checks: unknown = null;
  try { checks = JSON.parse(reply)?.checks; } catch { /* no valid verdict */ }
  const observations = Array.isArray(checks) && checks.length === run.criteria.length ? checks : [];
  let passed = true;
  const items = run.criteria.map((rule, i) => {
    const actual = inspect(run.artifact, rule);
    const verdict = observations[i];
    const detail = typeof verdict?.evidence === "string" ? verdict.evidence.trim().slice(0, 384) : "";
    const ok = actual !== false && verdict?.pass === true && detail.length > 0;
    passed &&= ok;
    const label = actual === undefined ? "模型意见，需人工确认" : actual ? "文本检查通过" : "文本检查未通过";
    return `${ok ? "✓" : "✗"} ${rule} · ${label} · ${detail || "无有效证据"}`;
  });
  return { passed, items };
}
export function directChecks(run: Run) {
  let passed = true;
  const items = run.criteria.map(rule => {
    const actual = inspect(run.artifact, rule);
    if (actual === false) passed = false;
    return (actual === undefined ? "需人工验收" : actual ? "✓ 文本检查通过" : "✗ 文本检查未通过") + " · " + rule;
  });
  return { passed, items };
}
export function record(run: Run, actor: Bot, tokens: number, text: string, passed = true, evidence: string[] = []): Step {
  const step: Step = { id: uuid(), kind: run.stage, author: actor.id, taskRevision: run.taskRevision, attempt: run.attempt,
    digest: run.digest || sha256(text), text: text.slice(0, 1400), at: Date.now(), passed, evidence, tokens, ...usedModel(actor, run) };
  run.steps.push(step);
  return step;
}
export function authorizedDelivery(r: Run, digest: unknown) {
  const test = r.steps.at(-2), review = r.steps.at(-1);
  if (r.status !== "approval" || !r.artifact || !r.digest || digest !== r.digest || fingerprint(r) !== digest) conflict("delivery expired");
  if (r.dispatch === "direct") {
    if (r.members.length !== 1 || r.members[0]?.id !== r.botId || r.botId !== r.coordinator || review?.kind !== "write" ||
        review.author !== r.botId || review.digest !== digest || !review.passed || review.attempt !== r.attempt ||
        review.taskRevision !== r.taskRevision || !directChecks(r).passed) conflict("draft expired");
    return false; // A solo draft always requires human acceptance.
  }
  const assignment = r.dispatch === "chief" ? validateAssignment(r, r.assignment) : undefined;
  if (test?.kind !== "test" || review?.kind !== "review" || test.author !== (assignment?.testerId ?? r.members[1]?.id) ||
      review.author !== (assignment?.reviewerId ?? r.members[2]?.id) ||
      new Set([test.author, review.author, r.coordinator]).size !== 3 ||
      [test, review].some(s => !s.passed || s.taskRevision !== r.taskRevision || s.attempt !== r.attempt ||
        s.digest !== digest || s.evidence.length !== r.criteria.length)) conflict("delivery evidence expired");
  return r.criteria.every(rule => inspect(r.artifact, rule) === true);
}
