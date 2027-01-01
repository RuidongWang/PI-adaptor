// Keep the deployed runtime independent of docs/ and AJV's development tools.
import { readFile, writeFile } from "node:fs/promises";

const source = new URL("../docs/api/pi-adaptor.schema.json", import.meta.url);
const out = new URL("../src/contract.generated.ts", import.meta.url);
const { $defs } = JSON.parse(await readFile(source, "utf8"));
const definitions = {};
function include(name) {
  if (Object.hasOwn(definitions, name)) return;
  if (!$defs[name]) throw new Error(`Unknown definition: ${name}`);
  definitions[name] = $defs[name];
  JSON.stringify($defs[name], (key, value) => {
    if (key === "$ref") {
      if (!value.startsWith("#/$defs/")) throw new Error(`Unsupported reference: ${value}`);
      // A JSON pointer may also refer to a nested property of a definition.
      include(value.split("/")[2]);
    }
    return value;
  });
}
const methods = {};
for (const { properties } of $defs.request.oneOf) {
  const method = properties.method.const;
  const name = properties.params.$ref.split("/")[2];
  if (Object.hasOwn(methods, method) || !name.startsWith("params_")) throw new Error(`Invalid RPC mapping for ${method}`);
  methods[method] = name;
  include(name);
}
include("requestId");
include("initializedNotification");

const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
function formatPropKey(key) {
  return IDENTIFIER.test(key) ? key : JSON.stringify(key);
}

const typeNames = new Map();
const usedTypeNames = new Set();
function typeNameFor(defName) {
  const existing = typeNames.get(defName);
  if (existing) return existing;
  const candidate = defName
    .split("_")
    .map((part) => (part ? part[0].toUpperCase() + part.slice(1) : ""))
    .join("");
  if (!candidate || usedTypeNames.has(candidate)) {
    throw new Error(`Type name collision for definition: ${defName}`);
  }
  usedTypeNames.add(candidate);
  typeNames.set(defName, candidate);
  return candidate;
}

function resolvePointer(pointer) {
  if (!pointer.startsWith("#/$defs/")) throw new Error(`Unsupported reference: ${pointer}`);
  const parts = pointer.slice("#/$defs/".length).split("/");
  if (parts.length === 1) return { refName: parts[0] };
  let cursor = definitions[parts[0]];
  for (const segment of parts.slice(1)) {
    if (!cursor || typeof cursor !== "object" || !Object.hasOwn(cursor, segment)) {
      throw new Error(`Unresolvable reference: ${pointer}`);
    }
    cursor = cursor[segment];
  }
  return { schema: cursor };
}

function schemaToTs(schema, indent = "") {
  if (!schema || typeof schema !== "object") return "unknown";
  if (typeof schema.$ref === "string") {
    const resolved = resolvePointer(schema.$ref);
    return resolved.refName ? typeNameFor(resolved.refName) : schemaToTs(resolved.schema, indent);
  }
  if (Object.hasOwn(schema, "const")) return JSON.stringify(schema.const);
  if (Array.isArray(schema.enum)) return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
  const unionBranches = schema.oneOf ?? schema.anyOf;
  if (Array.isArray(unionBranches) && !schema.properties) {
    const variants = unionBranches.map((branch) => schemaToTs(branch, indent));
    if (variants.some((variant) => variant.includes("\n")) || variants.length > 3) {
      return `\n${indent}  | ${variants.map((variant) => variant.replace(/\n/g, `\n${indent}    `)).join(`\n${indent}  | `)}`;
    }
    return variants.join(" | ");
  }
  if (Array.isArray(schema.type)) {
    return schema.type.map((entry) => schemaToTs({ ...schema, type: entry }, indent)).join(" | ");
  }
  switch (schema.type) {
    case "string": return "string";
    case "integer":
    case "number": return "number";
    case "boolean": return "boolean";
    case "null": return "null";
    case "array": return `Array<${schema.items ? schemaToTs(schema.items, indent) : "unknown"}>`;
    case "object":
    default: {
      if (schema.type !== "object" && !schema.properties) return "unknown";
      const entries = schema.properties ? Object.entries(schema.properties) : [];
      if (entries.length === 0) {
        if (schema.additionalProperties === false) return "Record<string, never>";
        if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
          return `Record<string, ${schemaToTs(schema.additionalProperties, indent)}>`;
        }
        return "Record<string, unknown>";
      }
      const required = new Set(schema.required ?? []);
      const childIndent = `${indent}  `;
      const lines = entries.map(([key, propSchema]) => {
        const opt = required.has(key) ? "" : "?";
        return `${childIndent}${formatPropKey(key)}${opt}: ${schemaToTs(propSchema, childIndent)};`;
      });
      if (schema.additionalProperties === true) {
        lines.push(`${childIndent}[key: string]: unknown;`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === "object") {
        lines.push(`${childIndent}[key: string]: ${schemaToTs(schema.additionalProperties, childIndent)};`);
      }
      return `{\n${lines.join("\n")}\n${indent}}`;
    }
  }
}

// Pre-register deterministic names for all included definitions.
for (const defName of Object.keys(definitions)) {
  typeNameFor(defName);
}

const typeDeclarations = Object.entries(definitions).map(([defName, defSchema]) => {
  const rendered = schemaToTs(defSchema, "");
  return rendered.startsWith("\n")
    ? `export type ${typeNameFor(defName)} =${rendered};`
    : `export type ${typeNameFor(defName)} = ${rendered};`;
});

const initializedMethod = definitions.initializedNotification.properties.method.const;
const initializedParamsType = schemaToTs(definitions.initializedNotification.properties.params, "  ");
const methodParamLines = Object.entries(methods).map(
  ([method, defName]) => `  ${formatPropKey(method)}: ${typeNameFor(defName)};`
);
methodParamLines.push(`  ${formatPropKey(initializedMethod)}: ${initializedParamsType};`);

const generated = `// Generated by scripts/generate-validators.mjs from docs/api/pi-adaptor.schema.json.
export const methodParams = ${JSON.stringify(methods, null, 2)} as const;
export const definitions = ${JSON.stringify(definitions, null, 2)} as const;

${typeDeclarations.join("\n")}

export interface MethodParams {
${methodParamLines.join("\n")}
}

export type RpcMethod = keyof MethodParams;
`;
if (process.argv.includes("--check")) {
  if (generated !== await readFile(out, "utf8")) throw new Error("Run node scripts/generate-validators.mjs");
} else {
  await writeFile(out, generated);
}
