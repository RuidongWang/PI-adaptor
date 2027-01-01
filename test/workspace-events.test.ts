import { expect, it } from "vitest";
import { DeterministicAgentDriver } from "../src/agent/driver.js";
import type { Cursor, HostEvent } from "../src/events/journal.js";
import { HostService, type AuthContext } from "../src/server/host-service.js";
import { pairOwner, projectFixture } from "./fixtures/host.js";

it("invalidates shared projects and providers once per committed change without publishing their content", async () => {
  const { config, project } = await projectFixture("catalog-events-");
  const service = new HostService({ ...config, projectRoot: project }, new DeterministicAgentDriver(), {
    testOnly: { lookup: async () => [{ address: "93.184.216.34" }] }
  });
  try {
    await service.init();
    const owner = await pairOwner(service);
    const other = await pairOwner(service);
    const start = service.journal.currentCursor();
    const register = { path: project, label: "personal label", context: { idempotencyKey: "register-once" } };
    const result = await service.handle("project/register", register, owner) as { project: { id: string } };
    expect(await service.handle("project/register", register, owner)).toEqual(result);
    const projectId = result.project.id;
    await service.handle("project/update", { projectId, archived: true }, owner);
    await service.handle("project/delete", { projectId, confirmProjectId: projectId }, owner);
    await expect(service.handle("project/update", { projectId, archived: false }, owner)).rejects.toMatchObject({ code: "NOT_FOUND" });
    const provider = { name: "personal provider", vendorKey: "local", type: "openai_compatible", protocol: "openai_compatible",
      baseUrl: "https://local.invalid/v1", authKind: "none", models: [] };
    const created = await service.handle("provider/create", { provider }, owner) as { provider: { id: string } };
    const providerId = created.provider.id;
    await service.handle("provider/update", { providerId, provider: { ...provider, name: "new" } }, owner);
    await service.handle("provider/delete", { providerId, confirmProviderId: providerId }, owner);
    const replay = await service.handle("events/subscribe", { scope: "host", after: start }, other) as { replay: HostEvent[] };
    expect(replay.replay.map(event => event.payload.entities)).toEqual([
      ["projects"], ["projects"], ["projects"], ["providers"], ["providers"], ["providers"]
    ]);
    for (const event of replay.replay) {
      expect(event.kind).toBe("host.changed");
      expect(event.payload).toEqual({ revision: expect.any(Number), entities: expect.any(Array) });
    }
  } finally { await service.shutdown(); }
});

it("broadcasts live, buffered and replayed host-shared workspace changes with projectId to all paired owners", async () => {
  const { config, project } = await projectFixture("workspace-events-");
  let service = new HostService(config, new DeterministicAgentDriver());
  const subscribe = async (auth: AuthContext, after?: Cursor) => service.handle("events/subscribe", { scope: "host", after }, auth) as
    Promise<{ subscriptionId: string; starting: Cursor; replay: HostEvent[] }>;
  try {
    await service.init();
    const owner = await pairOwner(service);
    const other = await pairOwner(service);
    const registered = await service.meta.registerProject(project, "project");
    const first = await subscribe(owner);
    const second = await subscribe(other);
    const live: HostEvent[] = [], buffered: HostEvent[] = [];
    service.setSubscriptionSink(first.subscriptionId, event => live.push(event));
    await service.handle("workspace/apply", {
      action: "taskBudgetDefaults", key: crypto.randomUUID(), expectedRevision: 0, projectId: "", maxRequests: 10
    }, owner);
    await service.handle("session/create", { projectId: registered.id }, owner);
    await service.handle("workspace/apply", {
      action: "topic", key: crypto.randomUUID(), expectedRevision: 1, projectId: registered.id, name: "Shared chat", botId: "dev"
    }, other);
    await service.journal.checkpoint();
    service.setSubscriptionSink(second.subscriptionId, event => buffered.push(event));
    expect(live.map(event => event.kind)).toEqual(["host.changed", "session.created", "host.changed"]);
    expect(buffered).toEqual(live);
    expect(live[0]?.payload).toEqual({ entities: ["workspace"], revision: 1 });
    expect(live[2]?.payload).toEqual({ entities: ["workspace"], projectId: registered.id, revision: 2 });
    expect(JSON.stringify([live, buffered])).not.toContain(owner.device.deviceId);
    expect(JSON.stringify([live, buffered])).not.toContain(other.device.deviceId);
    await service.shutdown();
    service = new HostService(config, new DeterministicAgentDriver());
    await service.init();
    expect((await subscribe(owner, first.starting)).replay).toEqual(live);
    expect((await subscribe(other, second.starting)).replay).toEqual(buffered);
  } finally { await service.shutdown(); }
});
