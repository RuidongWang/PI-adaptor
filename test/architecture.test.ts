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

function importsOf(path: string): string[] {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  return source.statements.flatMap(statement => {
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) return [];
    const specifier = statement.moduleSpecifier;
    if (!specifier || !ts.isStringLiteral(specifier) || !specifier.text.startsWith(".")) return [];
    const target = resolve(dirname(path), specifier.text.replace(/\.js$/, ".ts"));
    return existsSync(target) ? [target] : [];
  });
}

const graph = new Map(sourceFiles(sourceRoot).map(path => [path, importsOf(path)]));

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
  it("has no cyclic local imports", () => {
    expect(cycles()).toEqual([]);
  });

  it("keeps security independent from business and server modules", () => {
    const forbidden = ["agent", "events", "extensions", "media", "meta", "pi", "providers", "server", "skills"];
    const violations = [...graph].flatMap(([source, dependencies]) => {
      if (!relative(sourceRoot, source).startsWith("security/")) return [];
      return dependencies
        .map(dependency => relative(sourceRoot, dependency))
        .filter(dependency => forbidden.some(layer => dependency.startsWith(`${layer}/`)))
        .map(dependency => `${relative(sourceRoot, source)} -> ${dependency}`);
    });
    expect(violations).toEqual([]);
  });

  it("keeps generic utilities independent from application modules", () => {
    const violations = [...graph].flatMap(([source, dependencies]) => {
      if (!relative(sourceRoot, source).startsWith("util/")) return [];
      return dependencies
        .map(dependency => relative(sourceRoot, dependency))
        .filter(dependency => !dependency.startsWith("util/") && dependency !== "errors.ts")
        .map(dependency => `${relative(sourceRoot, source)} -> ${dependency}`);
    });
    expect(violations).toEqual([]);
  });

  it("keeps async serialization in the one SerialQueue implementation", () => {
    const violations = sourceFiles(sourceRoot)
      .filter(path => relative(sourceRoot, path) !== "util/serial-queue.ts")
      .filter(path => /private\s+serialized<|pending:\s*Promise<void>/.test(readFileSync(path, "utf8")))
      .map(path => relative(sourceRoot, path));
    expect(violations).toEqual([]);
  });
});
