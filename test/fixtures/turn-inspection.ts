import type { HostService } from "../../src/server/host-service.js";
import type { PendingApproval, TurnState } from "../../src/server/turn-coordinator.js";

/** White-box assertions about cleanup belong to the tests, not to the production Host API. */
export function inspectTurns(service: HostService): {
  executingDrivers: ReadonlyMap<string, string>;
  turns: ReadonlyMap<string, Readonly<TurnState>>;
  turnEventChains: ReadonlyMap<string, Promise<void>>;
  pendingApprovals: ReadonlyMap<string, Readonly<PendingApproval>>;
} {
  const turns = service["turnCoordinator"];
  return {
    executingDrivers: turns["executingDrivers"],
    turns: turns["turns"],
    turnEventChains: turns["turnEventChains"],
    pendingApprovals: turns["pendingApprovals"]
  };
}
