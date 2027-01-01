import { HostError } from "../errors.js";
import type { ProviderStore } from "../providers/store.js";
import { binding, conflict, discussionMembers, find, invalid, keyFor, resolvedModel, type Binding, type Board, type Bot,
  type Input, type Plan, type ProviderKeys, type Run } from "./state.js";

type Provider = Awaited<ReturnType<ProviderStore["list"]>>[number];
type Target = Binding & { bot?: Pick<Bot, "providerId" | "thinking"> };

function members(plan: Plan, run?: Run, planningOnly = false) {
  if (planningOnly || plan.dispatch === "direct") return [find(plan.members, plan.coordinator)];
  if (plan.dispatch !== "chief") return plan.parallel ? plan.members : plan.members.slice(0, Math.min(plan.members.length, 3));
  if (!run?.assignment || run.status === "conflict") return plan.members;
  const a = run.assignment;
  const ids = new Set([plan.coordinator, ...(a.testerId ? [a.testerId] : []), a.reviewerId, ...a.writers.map(w => w.botId)]);
  return plan.members.filter(m => ids.has(m.id));
}

function targets(board: Board, input: Input): Target[] {
  const target = (bot: Bot, fallback: Binding): Target => ({ ...resolvedModel(bot, fallback), bot });
  switch (input.action) {
    case "routine":
      return input.dispatch === "direct" ? [target(find(board.bots, input.botId), binding(input))] : [];
    case "editRoutine": {
      const { enabled, plan } = find(board.routines, input.id);
      if (!enabled || plan.dispatch !== "direct") return [];
      return [target(find(plan.members, plan.botId), plan)];
    }
    case "routineSettings": {
      if (input.enabled !== true) return [];
      const plan = find(board.routines, input.id).plan;
      if (plan.dispatch !== "direct") invalid("not a solo schedule");
      return [target(find(plan.members, plan.botId), plan)];
    }
    case "discuss": {
      const fallback = binding(input);
      return discussionMembers(find(board.topics, input.topicId)).map(bot => target(bot, fallback));
    }
    case "send": case "designBot": {
      const topic = find(board.topics, input.topicId);
      const bot = find(topic.members, input.action === "designBot" ? board.chiefId : input.botId || topic.coordinator);
      return [target(bot, binding(input))];
    }
    case "idleReview": return input.enabled === true ? [binding(input)] : [];
    case "runRoutineNow": case "delegate": {
      const plan = find(board.routines, input.id).plan;
      return members(plan).map(bot => target(bot, plan));
    }
    case "start": case "plan": case "resume": {
      const r = find(board.runs, input.id);
      const planning = input.action === "plan" || (input.action === "resume" && r.planOnly);
      return members(r, r, planning).map(bot => target(bot, r));
    }
    default: return [];
  }
}

/** Check the catalog twice: before starting work and again at the actual provider call. */
export function checkModel(providers: Provider[], model: Target) {
  const provider = providers.find(p => p.id === model.providerId);
  if (!provider || provider.baseUrl !== model.baseUrl) conflict("model service or address changed");
  const selected = provider.models.find(m => m.id === model.modelId);
  if (!selected) throw new HostError("PROVIDER_NOT_CONFIGURED");
  const thinking = model.bot?.thinking;
  if (model.bot?.providerId && thinking && thinking !== "off" && !selected.thinkingLevels.includes(thinking)) {
    invalid("unsupported thinking level for bot model");
  }
  return { provider, selected };
}

/** Never accept a bag of unrelated secrets. Model configuration itself requires no keys. */
export async function validateModelAccess(board: Board, input: Input, keys: ProviderKeys, providers?: Pick<ProviderStore, "list">) {
  const selected = targets(board, input);
  if (keys.some(k => !selected.some(t => t.providerId === k.providerId && t.baseUrl === k.baseUrl))) {
    conflict("unexpected provider credential");
  }
  if (!providers) return;
  if (input.action === "bot") {
    const current = input.id ? find(board.bots, input.id) : undefined;
    const merged = { ...current, ...input };
    if (merged.providerId) {
      const pin = binding(merged);
      checkModel(await providers.list(), { ...pin, bot: { providerId: pin.providerId, thinking: String(merged.thinking ?? "") } });
    }
    return;
  }
  if (!selected.length) return;
  const catalog = await providers.list();
  const topic = input.action === "discuss" ? find(board.topics, input.topicId) : undefined;
  const available = new Set<string>();
  for (const [i, model] of selected.entries()) {
    const member = topic?.members[i];
    const key = keyFor(keys, model);
    try {
      const { provider } = checkModel(catalog, model);
      if (provider.authKind === "api_key" && !key) throw new HostError("PROVIDER_SECRET_MISSING");
      if (provider.authKind === "none" && key) invalid("credential for unauthenticated provider");
      if (member) available.add(member.id);
    } catch (error) {
      // Discussion peers are optional. The chair and every explicit task binding remain mandatory.
      if (!member || member.id === topic?.coordinator || key || !(error instanceof HostError)) throw error;
    }
  }
  return topic ? available : undefined;
}
