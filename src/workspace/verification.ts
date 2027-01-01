import { sha256, uuid } from "../util/id.js";
import { fingerprint } from "./delivery.js";
import { parseReply, validateAssignment } from "./assignment.js";
import { conflict, usedModel, type Bot, type Run, type Step, type StepToolTrace } from "./state.js";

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
  let parsed: Record<string, unknown> | null = null;
  try { parsed = parseReply(reply); } catch { /* no valid verdict */ }
  const checks = parsed?.checks;
  const explicitSummary = typeof parsed?.summary === "string" ? parsed.summary.trim().slice(0, 600) : "";
  if (run.criteria.length === 0) {
    if (typeof parsed?.pass === "boolean") {
      const passed = parsed.pass;
      const summary = explicitSummary || (passed ? "审查通过" : "审查未通过");
      return { passed, items: [], summary, explicitSummary };
    }
    if (Array.isArray(checks) && checks.length > 0) {
      const details = checks
        .map(c => (c && typeof c === "object" && typeof (c as Record<string, unknown>).evidence === "string"
          ? ((c as Record<string, unknown>).evidence as string).trim().slice(0, 384)
          : ""))
        .filter(Boolean);
      const passed = checks.every(c => !!c && typeof c === "object" && (c as Record<string, unknown>).pass === true);
      const fallback = details.join("；").slice(0, 600);
      return { passed, items: [], summary: explicitSummary || fallback, explicitSummary };
    }
    if (parsed && Array.isArray(checks) && checks.length === 0 && explicitSummary) {
      return { passed: true, items: [], summary: explicitSummary, explicitSummary };
    }
    return { passed: false, items: [], summary: explicitSummary || "无有效审查结论", explicitSummary };
  }
  const observations = Array.isArray(checks) && checks.length === run.criteria.length ? checks : [];
  let passed = true;
  const allDetails: string[] = [];
  const failedDetails: string[] = [];
  const items = run.criteria.map((rule, i) => {
    const actual = inspect(run.artifact, rule);
    const verdict = observations[i];
    const detail = typeof verdict?.evidence === "string" ? verdict.evidence.trim().slice(0, 384) : "";
    const ok = actual !== false && verdict?.pass === true && detail.length > 0;
    passed &&= ok;
    if (detail) {
      allDetails.push(detail);
      if (!ok) failedDetails.push(detail);
    }
    const label = actual === undefined ? "模型意见，需人工确认" : actual ? "文本检查通过" : "文本检查未通过";
    return `${ok ? "✓" : "✗"} ${rule} · ${label} · ${detail || "无有效证据"}`;
  });
  const fallback = (passed ? allDetails : failedDetails.length ? failedDetails : allDetails).join("；").slice(0, 600);
  return { passed, items, summary: explicitSummary || fallback, explicitSummary };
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
export function record(
  run: Run,
  actor: Bot,
  tokens: number,
  text: string,
  passed = true,
  evidence: string[] = [],
  options: { id?: string; startedAt?: number; tools?: StepToolTrace[] } = {}
): Step {
  const tools = options.tools?.length ? options.tools.slice(0, 24) : undefined;
  const step: Step = {
    id: options.id || uuid(),
    kind: run.stage,
    author: actor.id,
    taskRevision: run.taskRevision,
    attempt: run.attempt,
    digest: run.digest || sha256(text),
    text: text.slice(0, 1400),
    at: options.startedAt ?? Date.now(),
    passed,
    evidence,
    tokens,
    ...usedModel(actor, run),
    ...(tools ? { tools } : {})
  };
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
  if (r.members.length === 2) {
    const reviewerId = assignment?.reviewerId ?? r.members[1]?.id;
    if (review?.kind !== "review" || review.author !== reviewerId || review.author === r.coordinator ||
        !review.passed || review.taskRevision !== r.taskRevision || review.attempt !== r.attempt ||
        review.digest !== digest || review.evidence.length !== r.criteria.length) conflict("delivery evidence expired");
    return r.criteria.length > 0 && r.criteria.every(rule => inspect(r.artifact, rule) === true);
  }
  if (test?.kind !== "test" || review?.kind !== "review" || test.author !== (assignment?.testerId ?? r.members[1]?.id) ||
      review.author !== (assignment?.reviewerId ?? r.members[2]?.id) ||
      new Set([test.author, review.author, r.coordinator]).size !== 3 ||
      [test, review].some(s => !s.passed || s.taskRevision !== r.taskRevision || s.attempt !== r.attempt ||
        s.digest !== digest || s.evidence.length !== r.criteria.length)) conflict("delivery evidence expired");
  return r.criteria.length > 0 && r.criteria.every(rule => inspect(r.artifact, rule) === true);
}
