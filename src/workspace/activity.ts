import { active, terminal, type Board, type Run } from "./state.js";
import type { Scope } from "./store.js";

const inboxLimit = 80;

function summary(projectId: string, run: Run) {
  const { id, createdAt, status, taskRevision, attempt, requests, tokens } = run;
  return { id, projectId, createdAt, status, taskRevision, attempt, requests, tokens,
    routine: !!run.routineId, rank: terminal(run) ? 2 : active(run) ? 1 : 0 };
}

type Item = ReturnType<typeof summary>;
type Activity = { nextAt: number; items: Item[] };

function priority(left: Item, right: Item) {
  return left.rank - right.rank || right.createdAt - left.createdAt || left.id.localeCompare(right.id);
}

export class WorkspaceActivity {
  private readonly owners = new Map<string, Map<string, Activity>>();

  update({ owner, projectId }: Scope, board: Board) {
    if (!projectId) return;
    const projects = this.owners.get(owner) ?? new Map<string, Activity>();
    const nextAt = board.routines.reduce((next, routine) => routine.enabled ? Math.min(next, routine.nextAt) : next, Infinity);
    if (!board.runs.length && nextAt === Infinity) {
      projects.delete(projectId);
      if (!projects.size) this.owners.delete(owner);
      return;
    }
    const items = board.runs.map(run => summary(projectId, run)).sort(priority).slice(0, inboxLimit + 1);
    projects.set(projectId, { nextAt, items });
    this.owners.set(owner, projects);
  }

  due(now: number): Scope[] {
    const scopes: Scope[] = [];
    for (const [owner, projects] of this.owners) {
      for (const [projectId, activity] of projects) if (activity.nextAt <= now) scopes.push({ owner, projectId });
    }
    return scopes;
  }

  inboxProjects(owner: string) {
    return Array.from(this.owners.get(owner) ?? []).filter(([, project]) => project.items.length).map(([id]) => id);
  }

  inbox(owner: string, visible: string[]) {
    const projects = this.owners.get(owner);
    const items = visible.flatMap(id => projects?.get(id)?.items ?? []).sort(priority);
    return { items: items.slice(0, inboxLimit).map(({ rank, ...item }) => item), truncated: items.length > inboxLimit };
  }

  clear() { this.owners.clear(); }
}
