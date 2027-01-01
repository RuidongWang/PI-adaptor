import { active, terminal, type Board, type Run, type Scope } from "./state.js";

const inboxLimit = 80;

function summary(projectId: string, run: Run) {
  const { id, createdAt, status, taskRevision, attempt, requests, tokens } = run;
  return { id, projectId, createdAt, status, taskRevision, attempt, requests, tokens,
    ...(run.notifyOnResult !== undefined ? { notifyOnResult: run.notifyOnResult } : {}),
    ...(run.resultTopicId ? { resultTopicId: run.resultTopicId, resultAt: run.resultAt } : {}),
    routine: !!run.routineId, rank: terminal(run) ? 2 : active(run) ? 1 : 0 };
}

type Item = ReturnType<typeof summary>;
type Activity = { nextAt: number; items: Item[]; hasSolo: boolean };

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
    projects.set(projectId, { nextAt, items, hasSolo: board.routines.some(r => r.plan.dispatch === "direct") });
    this.owners.set(owner, projects);
  }

  remove({ owner, projectId }: Scope) {
    if (!projectId) return;
    const projects = this.owners.get(owner);
    if (!projects) return;
    projects.delete(projectId);
    if (!projects.size) this.owners.delete(owner);
  }

  due(now: number): Scope[] {
    const scopes: Scope[] = [];
    for (const [owner, projects] of this.owners) {
      for (const [projectId, activity] of projects) if (activity.nextAt <= now) scopes.push({ owner, projectId });
    }
    return scopes;
  }

  inboxProjects(owner: string) {
    return Array.from(this.owners.get(owner) ?? []).filter(([, project]) => project.items.length || project.hasSolo).map(([id]) => id);
  }

  inbox(owner: string, visible: string[]) {
    const projects = this.owners.get(owner);
    const items = visible.flatMap(id => projects?.get(id)?.items ?? []).sort(priority);
    // Compare result and snapshot times on the same clock, including before the first scheduled run.
    const hasSolo = visible.some(id => projects?.get(id)?.hasSolo);
    return { items: items.slice(0, inboxLimit).map(({ rank, ...item }) => item), truncated: items.length > inboxLimit,
      ...(hasSolo ? { observedAt: Date.now() } : {}) };
  }

  clear() { this.owners.clear(); }
}
