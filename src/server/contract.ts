import { Compile } from "typebox/compile";
import { definitions, methodParams } from "../contract.generated.js";
import { HostError } from "../errors.js";

const requestId = Compile(definitions.requestId);
export function validRequestId(value: unknown): value is string | number {
  return requestId.Check(value) && (typeof value !== "number" || Number.isSafeInteger(value));
}

// One validator per finite schema method, not per untrusted method name.
const checks = new Map<string, (value: unknown) => boolean>();
function register(method: string, params: object) {
  const schema = Compile({ $defs: definitions, ...params });
  checks.set(method, value => schema.Check(value));
}
for (const [method, name] of Object.entries(methodParams)) register(method, definitions[name]);
register(definitions.initializedNotification.properties.method.const, definitions.initializedNotification.properties.params);

/** The transport authenticates first. Never include validator inputs or errors in wire responses. */
export function validateParams(method: string, params: unknown): void {
  const check = checks.get(method);
  if (!check || !check(params === undefined ? {} : params)) {
    throw new HostError("INVALID_ARGUMENT", "invalid method or parameters");
  }
}
