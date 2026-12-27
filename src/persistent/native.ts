import { sha256 } from "../util/id.js";

// Stateless Responses continuations must preserve *all* raw output items. The SDK's
// normalized assistant message drops clock and timing items. Keep these in RAM only.
type Item = { type?: string; role?: string; id?: string; call_id?: string; deadline?: string };
type Segment = { output: Item[]; start: number; prefix: string };
export class NativeReasoning {
  private segments: Segment[] = [];
  private start = 0;
  private prefix = "";
  expired = false;
  deadline?: string;

  request(value: unknown) {
    const data = value as { input: Item[]; tools?: Item[]; include?: string[]; truncation?: unknown };
    if (!Array.isArray(data.input)) throw new Error("Expected a Responses input array");
    const input = data.input.filter(item => item.type !== "configuration_update");
    // Replace each SDK projection by the original segment, newest first so the
    // insertion indices still refer to the unmodified SDK input on each pass.
    const last = this.segments.at(-1);
    if (last && sha256(JSON.stringify(input.slice(0, last.start))) !== last.prefix) {
      throw new Error("Native reasoning prefix changed");
    }
    this.start = input.length;
    this.prefix = sha256(JSON.stringify(input));
    for (const { output, start } of this.segments.toReversed()) {
      let end = start;
      while (end < input.length && (input[end]?.role === "assistant" ||
        ["function_call", "custom_tool_call", "reasoning"].includes(input[end]?.type ?? ""))) end++;
      if (start >= end || !output.some(raw => input.slice(start, end).some(item =>
        (raw.id && raw.id === item.id) || (raw.call_id && raw.call_id === item.call_id)))) {
        throw new Error("Native reasoning history changed");
      }
      input.splice(start, end - start, ...output);
    }
    const { truncation: _, ...payload } = data;
    return { ...payload, input, store: false, include: [...new Set([...(data.include ?? []), "reasoning.encrypted_content"])],
      tools: [...(data.tools ?? []).filter(item => item.type !== "clock"), { type: "clock" }],
      reasoning: { experimental: { persistent: { deadline: "24h" } } } };
  }

  observe(value: unknown) {
    const data = value as { type: string; response?: { output?: Item[]; incomplete_details?: { reason?: string } } };
    if (data.type !== "response.completed" && data.type !== "response.incomplete") return;
    if (data.response?.incomplete_details?.reason === "reasoning_deadline_exceeded") this.expired = true;
    const output = data.response?.output;
    if (!Array.isArray(output) || !output.length) return;
    const deadline = output.findLast(item => item.type === "reasoning_deadline")?.deadline;
    if (deadline && Number.isFinite(Date.parse(deadline))) this.deadline = deadline;
    this.segments.push({ start: this.start, prefix: this.prefix, output: structuredClone(output) });
  }
}
