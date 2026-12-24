import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const sourceRoot = resolve(import.meta.dirname, "../src");

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.isFile() && entry.name.endsWith(".ts") ? [path] : [];
  });
}

function importsOf(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  return source.statements.flatMap(statement => {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return [];
    const specifier = statement.moduleSpecifier;
    if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith(".")) return [];
    const target = resolve(dirname(path), specifier.text.replace(/\.js$/, ".ts"));
    return existsSync(target) ? [target] : [];
  });
}

const files = sourceFiles(sourceRoot).map(path => ({ path, text: readFileSync(path, "utf8") }));
const graph = new Map(files.map(({ path, text }) => [path, importsOf(path, text)]));

function cycles(): string[][] {
  const indexes = new Map<string, number>();
  const lows = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const found: string[][] = [];
  let next = 0;
  const visit = (node: string) => {
    indexes.set(node, next);
    lows.set(node, next++);
    stack.push(node);
    onStack.add(node);
    for (const dependency of graph.get(node) ?? []) {
      if (!indexes.has(dependency)) {
        visit(dependency);
        lows.set(node, Math.min(lows.get(node)!, lows.get(dependency)!));
      } else if (onStack.has(dependency)) {
        lows.set(node, Math.min(lows.get(node)!, indexes.get(dependency)!));
      }
    }
    if (lows.get(node) !== indexes.get(node)) return;
    const component: string[] = [];
    for (;;) {
      const member = stack.pop()!;
      onStack.delete(member);
      component.push(relative(sourceRoot, member));
      if (member === node) break;
    }
    if (component.length > 1) found.push(component.sort());
  };
  for (const node of graph.keys()) if (!indexes.has(node)) visit(node);
  return found.sort((left, right) => left[0]!.localeCompare(right[0]!));
}

describe("Host architecture", () => {
  it("enforces layer boundaries, an acyclic graph and a single SerialQueue implementation", () => {
    expect.soft(cycles()).toEqual([]);

    const forbidden = ["agent", "events", "extensions", "media", "meta", "pi", "providers", "server", "skills"];
    for (const [path, dependencies] of graph) {
      const source = relative(sourceRoot, path);
      const imports = dependencies.map(dependency => relative(sourceRoot, dependency));
      if (source.startsWith("security/")) {
        const blocked = imports.filter(name => forbidden.some(layer => name.startsWith(layer + "/")));
        expect.soft(blocked, source).toEqual([]);
      }
      if (source.startsWith("util/")) {
        const blocked = imports.filter(name => !name.startsWith("util/") && name !== "errors.ts");
        expect.soft(blocked, source).toEqual([]);
      }
    }

    const violations = files
      .filter(({ path }) => relative(sourceRoot, path) !== "util/serial-queue.ts")
      .filter(({ text }) => /private\s+serialized<|pending:\s*Promise<void>/.test(text))
      .map(({ path }) => relative(sourceRoot, path));
    expect.soft(violations).toEqual([]);
  });
});
