import { constants } from "node:fs";
import { access, readdir, realpath, stat } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { HostError } from "../errors.js";
import { permitted, previewProjectFile, searchProjectFiles } from "./project-files.js";

export type ProjectFilesystemDeps = {
  projectRoot: string;
  privateRoots: readonly string[];
};

export class ProjectFilesystem {
  constructor(private readonly deps: ProjectFilesystemDeps) {}

  async listProjectDirectory(path?: string) {
    const target = await this.projectDirectory(path ?? this.deps.projectRoot);
    const entries = await readdir(target, { withFileTypes: true });
    return {
      path: target,
      entries: entries
        .filter(
          (entry) =>
            !entry.isSymbolicLink() &&
            permitted(entry.name) &&
            !this.deps.privateRoots.includes(join(target, entry.name))
        )
        .map((entry) => ({
          name: entry.name,
          path: join(target, entry.name),
          kind: entry.isDirectory() ? "directory" : "file",
          readable: true
        }))
    };
  }

  async projectDirectory(path: string): Promise<string> {
    const requested = resolve(path);
    const allowed = (root: string, candidate: string) => {
      const suffix = relative(root, candidate);
      return !suffix || suffix.split(sep).every(permitted);
    };
    if (!allowed(this.deps.projectRoot, requested)) {
      throw new HostError("FORBIDDEN", "outside project root");
    }
    try {
      const [root, target] = await Promise.all([realpath(this.deps.projectRoot), realpath(requested)]);
      if (
        !allowed(root, target) ||
        this.deps.privateRoots.some((base) => {
          const suffix = relative(this.deps.projectRoot, base);
          const canonical = resolve(root, suffix);
          return target === canonical || target.startsWith(canonical + sep);
        })
      ) {
        throw new HostError("FORBIDDEN", "outside project root");
      }
      if (!(await stat(target)).isDirectory()) {
        throw new HostError("INVALID_ARGUMENT", "project path is not a directory", { field: "path" });
      }
      await access(target, constants.R_OK | constants.X_OK);
      return resolve(this.deps.projectRoot, relative(root, target));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        throw new HostError("NOT_FOUND", "project directory does not exist", { field: "path" });
      }
      if (code === "EACCES" || code === "EPERM") {
        throw new HostError("FORBIDDEN", "project directory is not accessible", { field: "path" });
      }
      throw error;
    }
  }

  searchProjectFiles(root: string, query: unknown) {
    return searchProjectFiles(root, query);
  }

  readProjectFile(root: string, path: string) {
    return previewProjectFile(root, path);
  }
}
