import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkScenarios } from "./fixtures/scenarios.js";
import { validateParams } from "../src/server/contract.js";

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
    await checkScenarios(persistentBudgetSchema, goldenFixtures);
  }, 30_000);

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
