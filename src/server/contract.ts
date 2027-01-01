import { Compile } from "typebox/compile";
import { definitions, methodParams, type MethodParams, type ParamsWorkspaceApply, type RpcMethod } from "../contract.generated.js";
import { HostError } from "../errors.js";

export type { MethodParams, ParamsWorkspaceApply, RpcMethod };

type CompiledCheck = ReturnType<typeof Compile>;

let requestIdCheck: CompiledCheck | undefined;

export function validRequestId(value: unknown): value is string | number {
  requestIdCheck ??= Compile(definitions.requestId);
  return requestIdCheck.Check(value) && (typeof value !== "number" || Number.isSafeInteger(value));
}

// Finite schema allowlist built cheaply at import time; each method's TypeBox
// validator is compiled lazily on first use so cold start does not compile all 66+ schemas.
const methodSchemas = new Map<string, object>();
for (const [method, name] of Object.entries(methodParams)) {
  methodSchemas.set(method, definitions[name]);
}
methodSchemas.set(
  definitions.initializedNotification.properties.method.const,
  definitions.initializedNotification.properties.params
);

const compiledChecks = new Map<string, CompiledCheck>();

function validatorFor(method: string): CompiledCheck | undefined {
  let compiled = compiledChecks.get(method);
  if (compiled) return compiled;
  const paramsSchema = methodSchemas.get(method);
  if (!paramsSchema) return undefined;
  compiled = Compile({ $defs: definitions, ...paramsSchema });
  compiledChecks.set(method, compiled);
  return compiled;
}

/** Exported for diagnostics and unit tests verifying lazy compilation behavior. */
export function compiledValidatorCount(): number {
  return compiledChecks.size;
}

/** The transport authenticates first. Never include validator inputs or errors in wire responses. */
export function validateParams(method: string, params: unknown): void {
  const check = validatorFor(method);
  if (!check || !check.Check(params === undefined ? {} : params)) {
    throw new HostError("INVALID_ARGUMENT", "invalid method or parameters");
  }
}
