import { HostError } from "../errors.js";
import type { Cursor, EventJournal, HostEvent } from "../events/journal.js";
import { uuid } from "../util/id.js";

export type EventSink = (event: HostEvent) => void;
export const SUBSCRIPTION_BYTE_LIMIT = 2 * 1024 * 1024;
export const SUBSCRIPTION_EVENT_LIMIT = 512;

export type Subscription = {
  id: string;
  deviceId: string;
  scope: "host" | "session";
  sessionId: string | undefined;
  sink?: EventSink;
  buffer: HostEvent[];
  bufferedBytes: number;
};

export class SubscriptionBroker {
  private readonly items = new Map<string, Subscription>();

  constructor(private readonly journal: EventJournal) {}

  get size(): number {
    return this.items.size;
  }

  has(id: string): boolean {
    return this.items.has(id);
  }

  subscribe(params: Record<string, unknown>, deviceId: string) {
    const scope = params.scope === "host" ? "host" : "session";
    const sessionId = typeof params.sessionId === "string" ? params.sessionId : undefined;
    const after = (params.after ?? null) as Cursor | null;
    const starting = this.journal.currentCursor();
    const replay = this.journal.replay(scope, sessionId, after, deviceId);
    const id = uuid();
    this.addSubscription({ id, deviceId, scope, sessionId, buffer: [], bufferedBytes: 0 });
    return { subscriptionId: id, starting, replayComplete: true, replay };
  }

  addSubscription(subscription: Subscription): void {
    this.items.set(subscription.id, subscription);
  }

  setSink(id: string, sink: EventSink): void {
    const subscription = this.items.get(id);
    if (!subscription) throw new HostError("CLIENT_TOO_SLOW", "subscription is no longer active");
    subscription.sink = sink;
    const pending = subscription.buffer.splice(0);
    subscription.bufferedBytes = 0;
    for (const event of pending) {
      sink(event);
    }
  }

  removeSubscription(id: string): void {
    this.items.delete(id);
  }

  fanout(event: HostEvent, scope: "host" | "session", sessionId?: string, recipient?: string): void {
    for (const subscription of this.items.values()) {
      if (subscription.scope !== scope) continue;
      if (recipient !== undefined && subscription.deviceId !== recipient) continue;
      if (scope === "session" && subscription.sessionId !== sessionId) continue;
      if (subscription.sink) {
        try {
          subscription.sink(event);
        } catch {
          this.removeSubscription(subscription.id);
        }
      } else {
        subscription.bufferedBytes += Buffer.byteLength(JSON.stringify(event));
        if (subscription.buffer.length >= SUBSCRIPTION_EVENT_LIMIT || subscription.bufferedBytes > SUBSCRIPTION_BYTE_LIMIT) {
          this.removeSubscription(subscription.id);
        } else {
          subscription.buffer.push(event);
        }
      }
    }
  }
}
