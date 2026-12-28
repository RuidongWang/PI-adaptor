import type { SessionManager } from "@earendil-works/pi-coding-agent";
import { publicAssistantMessage } from "../providers/runtime.js";

type Completion = (historyItemId: string) => void;
type Half = string | Completion;
type Pending<K> = Pick<Map<K, Half>, "get" | "delete"> & { set(key: K, value: Half): unknown };

// A tool execution and its message share one native entry, but have separate
// notifications. Join each notification with the write in either SDK order.
export function observeMessageCommits(manager: SessionManager, onFailure: (error: unknown) => void) {
  const messages = new WeakMap<object, Half>();
  const tools = new Map<string, Half>();
  function join<K>(pending: Pending<K>, key: K, value: Half) {
    const other = pending.get(key);
    if (other === undefined) { pending.set(key, value); return; }
    pending.delete(key);
    try {
      if (typeof other === "function" && typeof value === "string") other(value);
      else if (typeof other === "string" && typeof value === "function") value(other);
      else throw new Error("Duplicate SDK completion or native write");
    } catch (error) {
      // An event sink failure must not make the SDK retry a committed append.
      onFailure(error);
    }
  }

  const append = manager.appendMessage.bind(manager);
  manager.appendMessage = message => {
    let id: string;
    try { id = append(message.role === "assistant" ? publicAssistantMessage(message) : message); }
    catch (error) { onFailure(error); throw error; }
    if (message.role === "toolResult") join(tools, message.toolCallId, id);
    join(messages, message, id);
    return id;
  };
  return {
    message: (message: object, notify: Completion) => join(messages, message, notify),
    tool: (toolCallId: string, notify: Completion) => join(tools, toolCallId, notify)
  };
}
