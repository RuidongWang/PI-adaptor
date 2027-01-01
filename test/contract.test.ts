import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkScenarios } from "./fixtures/scenarios.js";
import { validateParams, type MethodParams, type ParamsWorkspaceApply } from "../src/server/contract.js";

type FixtureGroups = {
  requests: Array<{ method: string; params?: unknown }>;
  responses: unknown[];
  notifications: unknown[];
  errors: unknown[];
  extensionScenarios: unknown[];
  events: Array<{ params: { event: { kind: string; payload: Record<string, unknown> } } }>;
  invalid: unknown[];
};

type Schema = {
  $schema?: string;
  $defs: {
    request: {
      oneOf: Array<{
        properties: {
          method: { const: string };
          params: { $ref: string };
        };
      }>;
    };
    successResponse: {
      properties: {
        result: unknown;
      };
      [key: string]: unknown;
    };
    [key: string]: unknown;
  };
};

const schemaURL = new URL("../docs/api/pi-adaptor.schema.json", import.meta.url);
const goldenURL = new URL("../docs/api/pi-adaptor.golden.json", import.meta.url);
const require = createRequire(import.meta.url);
const Ajv2020 = require("ajv/dist/2020") as new (options?: object) => {
  compile(schema: object): ((value: unknown) => boolean) & { errors?: unknown[] };
};
const addFormats = require("ajv-formats") as (ajv: object) => void;

/** Method → `$defs/result_*` name, derived from the request's params `$ref` (no naming guesswork). */
function resultDefinitionFor(entry: Schema["$defs"]["request"]["oneOf"][number]): string {
  const paramsRef = entry.properties.params.$ref;
  const paramsName = paramsRef.slice(paramsRef.lastIndexOf("/") + 1);
  return `result_${paramsName.replace(/^params_/, "")}`;
}

/**
 * The schema's `successResponse.result` is a plain `anyOf` over every result type, so a
 * response can validate even when its result belongs to a different method. Compile a
 * per-method copy that only accepts that method's result definition.
 */
function compileResponseForMethod(schema: Schema, resultDefinition: string) {
  const copy = JSON.parse(JSON.stringify(schema)) as Schema;
  copy.$defs.successResponse = {
    ...copy.$defs.successResponse,
    properties: {
      ...copy.$defs.successResponse.properties,
      result: { $ref: `#/$defs/${resultDefinition}` },
    },
  };
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  addFormats(ajv);
  return ajv.compile({
    $schema: copy.$schema,
    $ref: "#/$defs/successResponse",
    $defs: copy.$defs,
  });
}

describe("pi-adaptor contract", () => {
  it("validates method fixtures and restricts unlimited budgets to persistent turns", async () => {
    await checkScenarios(persistentBudgetSchema, workspaceApplySchema, goldenFixtures);
  }, 30_000);

  async function workspaceApplySchema() {
    const schema = JSON.parse(await readFile(schemaURL, "utf8")) as Schema;
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    addFormats(ajv);
    const ajvCheck = ajv.compile({ $schema: schema.$schema, $defs: schema.$defs, $ref: "#/$defs/params_workspaceApply" });
    const base = { projectId: "p", key: "k", expectedRevision: 0 };
    const binding = { providerId: "prov", baseUrl: "https://local.invalid/v1", modelId: "m1" };
    const keys = [{ providerId: "prov", baseUrl: "https://local.invalid/v1", apiKey: "secret" }];

    // Compile-time verification that MethodParams["workspace/apply"] covers each action.
    const validPayloads: Array<MethodParams["workspace/apply"]> = [
      { ...base, action: "bot", name: "Editor", prompt: "Review" },
      { ...base, action: "bot", id: "dev", modelId: "m2", thinking: "high" },
      { ...base, action: "team", name: "Team", members: ["dev", "review"], coordinator: "dev" },
      { ...base, action: "topic", name: "Group", teamId: "dev", readOnlyTools: true },
      { ...base, action: "topic", name: "Private", botId: "dev", readOnlyTools: false },
      { ...base, action: "topicSettings", topicId: "t1", readOnlyTools: true },
      { ...base, action: "topicSettings", topicId: "t1", readOnlyTools: null },
      { ...base, action: "memory", scope: "project", text: "Always cite sources" },
      { ...base, action: "import", archive: "e30=", language: "zh" },
      { ...base, action: "remove", id: "run-1", target: "run" },
      { ...base, action: "send", topicId: "t1", text: "hello", ...binding, providerKeys: keys },
      { ...base, action: "discuss", topicId: "t1", text: "hello", ...binding, providerKeys: keys },
      { ...base, action: "discuss", topicId: "t1", text: "check", ...binding, toolPolicy: "coding" },
      { ...base, action: "stopDiscussion", topicId: "t1", id: "round1" },
      { ...base, action: "draft", ...binding, goal: "Write", criteria: [], dispatch: "direct", botId: "dev",
        path: "src/nested/doc.md", toolPolicy: "coding", approvalMode: "auto", deliveryMode: "direct" },
      { ...base, action: "plan", id: "r1", providerKeys: keys },
      { ...base, action: "start", id: "r1", apiKey: "secret", providerBinding: { providerId: "prov", baseUrl: binding.baseUrl } },
      { ...base, action: "resume", id: "r1" },
      { ...base, action: "pause", id: "r1" },
      { ...base, action: "edit", id: "r1", maxRequests: 0, unlimitedRepairs: true,
        toolPolicy: "read_only", approvalMode: "ask", deliveryMode: "proposal" },
      { ...base, action: "edit", id: "r1", toolPolicy: "full_access" },
      { ...base, action: "draft", ...binding, goal: "Cross-project task", teamId: "dev", toolPolicy: "full_access" },
      { ...base, action: "taskBudgetDefaults", projectId: "", toolPolicy: "full_access" },
      { ...base, action: "cancel", id: "r1" },
      { ...base, action: "accept", id: "r1", digest: "sha-1", applyMode: "direct" },
      { ...base, action: "revise", id: "r1", digest: "sha-1", text: "fix typos" },
      { ...base, action: "idleReview", enabled: true, ...binding, minutes: 60, intervalMinutes: 5, count: 2, maxTokens: 64000 },
      { ...base, action: "idleReview", enabled: false, id: "grant-1" },
      { ...base, action: "reviewSetting", id: "dev", target: "bot", scope: "review", enabled: true, grantId: "grant-1" },
      { ...base, action: "designBot", topicId: "t1", ...binding, enabled: true },
      { ...base, action: "createDesignedBot", id: "d1", name: "Custom" },
      { ...base, action: "discardBotDesign", id: "d1" },
      { ...base, action: "taskBudgetDefaults", projectId: "", unlimitedRepairs: true,
        toolPolicy: "read_only", approvalMode: "ask", deliveryMode: "direct", chatReadOnlyTools: true },
      { ...base, action: "improve", id: "r1" },
      { ...base, action: "routine", name: "Daily", teamId: "dev", ...binding, goal: "Report", criteria: [],
        toolPolicy: "none", approvalMode: "ask", deliveryMode: "proposal",
        timeZone: "UTC", intervalMinutes: 60, nextAt: 1000 },
      { ...base, action: "routine", name: "Solo", dispatch: "direct", botId: "dev", ...binding, goal: "Report",
        schedule: "weekdays", timeZone: "UTC", intervalMinutes: 1440, nextAt: 1000, notifyOnResult: true, providerKeys: keys },
      { ...base, action: "routineSettings", id: "rt1", enabled: true, providerKeys: keys },
      { ...base, action: "routineSettings", id: "rt1", notifyOnResult: false },
      { ...base, action: "editRoutine", id: "rt1", nextAt: 2000, timeZone: "UTC", schedule: "weekly",
        name: "Weekly", goal: "New report", criteria: ["contains:verified"], toolPolicy: "full_access",
        approvalMode: "ask", deliveryMode: "direct", notifyOnResult: false, providerKeys: keys },
      { ...base, action: "editRoutine", id: "rt2", criteria: [] },
      { ...base, action: "runRoutineNow", id: "rt1" },
      { ...base, action: "runRoutineNow", id: "rt2", providerKeys: keys },
      { ...base, action: "delegate", id: "rt1", minutes: 60, count: 1, providerKeys: keys },
      { ...base, action: "revoke", id: "rt1" },
      { ...base, action: "toggle", id: "rt1" }
    ];
    const coveredActions = new Set<ParamsWorkspaceApply["action"]>(validPayloads.map(payload => payload.action));
    expect(coveredActions.size).toBe(33);

    for (const payload of validPayloads) {
      expect.soft(ajvCheck(payload), `${payload.action}: ${JSON.stringify(ajvCheck.errors)}`).toBe(true);
      expect(() => validateParams("workspace/apply", payload), payload.action).not.toThrow();
    }

    const solo = { ...base, action: "routine", name: "Solo", dispatch: "direct", ...binding,
      goal: "Report", timeZone: "UTC", intervalMinutes: 1440, nextAt: 1000 };
    const invalidPayloads: Array<{ label: string; payload: Record<string, unknown> }> = [
      { label: "discussion cannot target a single member", payload: { ...base, action: "discuss", topicId: "t", text: "hello", botId: "dev", ...binding } },
      { label: "discussion cannot auto-approve", payload: { ...base, action: "discuss", topicId: "t", text: "hello", approvalMode: "auto", ...binding } },
      { label: "discussion forbids tool escalation", payload: { ...base, action: "discuss", topicId: "t", text: "hello", toolPolicy: "full_access", ...binding } },
      { label: "discussion stop needs a round", payload: { ...base, action: "stopDiscussion", topicId: "t" } },
      { label: "solo routine missing bot", payload: solo },
      { label: "solo routine with a team", payload: { ...solo, botId: "dev", teamId: "dev" } },
      { label: "solo routine with an invalid schedule", payload: { ...solo, botId: "dev", schedule: "hourly" } },
      { label: "empty routine settings", payload: { ...base, action: "routineSettings", id: "rt" } },
      { label: "empty routine edit", payload: { ...base, action: "editRoutine", id: "rt" } },
      { label: "run once missing routine", payload: { ...base, action: "runRoutineNow" } },
      { label: "run once with modified deadline", payload: { ...base, action: "runRoutineNow", id: "rt", nextAt: 0 } },
      { label: "run once enables paused plan", payload: { ...base, action: "runRoutineNow", id: "rt", enabled: true } },
      { label: "run once overrides permissions", payload: { ...base, action: "runRoutineNow", id: "rt", toolPolicy: "full_access" } },
      { label: "routine edit without ID", payload: { ...base, action: "editRoutine", goal: "x" } },
      { label: "routine edit swaps target", payload: { ...base, action: "editRoutine", id: "rt", goal: "x", botId: "qa" } },
      { label: "routine edit enables execution", payload: { ...base, action: "editRoutine", id: "rt", goal: "x", enabled: true } },
      { label: "invalid routine interval", payload: { ...base, action: "editRoutine", id: "rt", intervalMinutes: 14 } },
      { label: "invalid routine permission", payload: { ...base, action: "editRoutine", id: "rt", toolPolicy: "admin" } },
      { label: "invalid notification switch", payload: { ...base, action: "routineSettings", id: "rt", notifyOnResult: "yes" } },
      { label: "bot missing id and prompt", payload: { ...base, action: "bot", name: "Incomplete" } },
      { label: "bot with unrelated archive field", payload: { ...base, action: "bot", name: "A", prompt: "B", archive: "e30=" } },
      { label: "topic with both teamId and botId", payload: { ...base, action: "topic", name: "Both", teamId: "dev", botId: "dev" } },
      { label: "topic with neither teamId nor botId", payload: { ...base, action: "topic", name: "Neither" } },
      { label: "accept missing digest", payload: { ...base, action: "accept", id: "r1" } },
      { label: "accept with credentials", payload: { ...base, action: "accept", id: "r1", digest: "d", apiKey: "k" } },
      { label: "pause missing id", payload: { ...base, action: "pause" } },
      { label: "pause with unknown field", payload: { ...base, action: "pause", id: "r1", extra: true } },
      { label: "idleReview enable with id", payload: { ...base, action: "idleReview", enabled: true, id: "g1", ...binding, minutes: 60, intervalMinutes: 5, count: 1, maxTokens: 4096 } },
      { label: "idleReview disable missing id", payload: { ...base, action: "idleReview", enabled: false } },
      { label: "taskBudgetDefaults missing budget fields", payload: { ...base, projectId: "", action: "taskBudgetDefaults" } },
      { label: "remove invalid target", payload: { ...base, action: "remove", id: "x", target: "unknown" } },
      { label: "reviewSetting invalid scope", payload: { ...base, action: "reviewSetting", id: "dev", target: "bot", scope: "other", enabled: true } },
      { label: "team with fewer than 2 members", payload: { ...base, action: "team", name: "Solo", members: ["dev"], coordinator: "dev" } },
      { label: "topicSettings invalid readOnlyTools", payload: { ...base, action: "topicSettings", topicId: "t1", readOnlyTools: "yes" } },
      { label: "accept invalid applyMode", payload: { ...base, action: "accept", id: "r1", digest: "d", applyMode: "overwrite" } }
    ];
    for (const { label, payload } of invalidPayloads) {
      expect.soft(ajvCheck(payload), `${label} unexpectedly passed ajv`).toBe(false);
      expect(() => validateParams("workspace/apply", payload), label).toThrow();
    }
  }

  async function persistentBudgetSchema() {
    const schema = JSON.parse(await readFile(schemaURL, "utf8")) as Schema;
    const ajv = new Ajv2020({ strict: true, allErrors: true });
    addFormats(ajv);
    const compile = (name: string) => ajv.compile({ $schema: schema.$schema, $defs: schema.$defs, $ref: "#/$defs/" + name });
    const validateStart = compile("params_turnStart");
    const validateTurn = compile("turn");
    const budget = { maxSeconds: 0, maxTokens: 0, maxRequests: 0 };
    const params = { sessionId: "s", input: { text: "Review" }, context: { requestId: "r", idempotencyKey: "start" }, budget };
    expect(validateStart(params)).toBe(false);
    expect(validateStart({ ...params, persistent: { enabled: true } })).toBe(true);
    expect(validateStart({ ...params, persistent: { enabled: true }, budget: { maxTokens: -1 } })).toBe(false);
    const createdAt = new Date().toISOString();
    const turn = { id: "t", sessionId: "s", status: "running", createdAt, settledAt: null, settledReason: null, budget };
    expect(validateTurn(turn)).toBe(false);
    expect(validateTurn({ ...turn, persistent: { options: { enabled: true }, phase: "planning", goal: "Review",
      constraints: [], criteria: [], completed: [], remaining: [], failedApproaches: [], evidence: [], nextAction: "",
      verification: "unconfirmed", checks: 0, continuations: 0, replans: 0, stalled: 0, lastProgressAt: createdAt } })).toBe(true);
  }

  async function goldenFixtures() {
    const schema = JSON.parse(await readFile(fileURLToPath(schemaURL), "utf8")) as Schema;
    const golden = JSON.parse(
      await readFile(fileURLToPath(goldenURL), "utf8")
    ) as FixtureGroups;

    const ajv = new Ajv2020({ strict: true, allErrors: true });
    addFormats(ajv);
    const validate = ajv.compile(schema);

    for (const [group, fixtures] of Object.entries(golden)) {
      if (group === "invalid") {
        continue;
      }
      for (const [index, fixture] of (fixtures as unknown[]).entries()) {
        const valid = validate(fixture);
        expect.soft(valid, `${group}[${index}] ${JSON.stringify(validate.errors)}`).toBe(true);
      }
    }
    for (const [index, fixture] of golden.invalid.entries()) {
      expect.soft(validate(fixture), `invalid[${index}] unexpectedly passed`).toBe(false);
    }

    const entries = schema.$defs.request.oneOf;
    const schemaMethods = entries.map((entry) => entry.properties.method.const);
    const goldenMethods = golden.requests.map((request) => request.method);
    for (const request of golden.requests) {
      expect(() => validateParams(request.method, request.params), request.method).not.toThrow();
    }

    // Duplicate or missing methods must fail: equal totals alone cannot catch them.
    expect.soft(new Set(schemaMethods).size).toBe(schemaMethods.length);
    expect.soft(new Set(goldenMethods).size).toBe(goldenMethods.length);
    expect.soft(goldenMethods.slice().sort()).toEqual(schemaMethods.slice().sort());
    expect.soft(golden.responses).toHaveLength(schemaMethods.length);

    // Pair each request with the response in the same slot, then require the result to be
    // the one defined for that method (the generic successResponse accepts any result type).
    const validators = new Map<string, ReturnType<typeof compileResponseForMethod>>();
    for (const [index, entry] of entries.entries()) {
      const method = entry.properties.method.const;
      const resultDefinition = resultDefinitionFor(entry);
      expect.soft(schema.$defs[resultDefinition], `${method} 缺少 ${resultDefinition}`).toBeDefined();
      const validateResponse = compileResponseForMethod(schema, resultDefinition);
      validators.set(resultDefinition, validateResponse);
      const response = golden.responses[index];
      expect.soft(
        validateResponse(response),
        `${method} 的 response[${index}] 不是该方法的 result：${JSON.stringify(validateResponse.errors)}`
      ).toBe(true);
    }

    expect.soft(golden.extensionScenarios).toHaveLength(3);
    for (const [index, fixture] of golden.extensionScenarios.entries()) {
      const definition = index === 0 ? "result_extensionList" : "result_sessionExtensions";
      const check = validators.get(definition);
      if (!check) throw new Error("Missing validator for " + definition);
      expect.soft(check(fixture), JSON.stringify(check.errors)).toBe(true);
    }

    const fixture = golden.events.find(value => value.params.event.kind === "session.extensions.updated")!.params.event;
    const validateEvent = ajv.compile({ $schema: schema.$schema, $defs: schema.$defs, $ref: "#/$defs/extensionEvent" });
    expect.soft(validateEvent(fixture)).toBe(true);
    expect.soft(validateEvent({ ...fixture, payload: { snapshot: fixture.payload } })).toBe(false);
    for (const field of Object.keys(fixture.payload)) {
      const payload = { ...fixture.payload };
      delete payload[field];
      expect.soft(validateEvent({ ...fixture, payload }), `missing ${field}`).toBe(false);
    }
  }
});
