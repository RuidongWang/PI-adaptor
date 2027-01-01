import { createServer } from "node:http";

type ToolCall = { name: string; arguments: string };

// Scripted local transport, not a live model. Alternates a tool call and final text.
export async function scriptedProvider(toolCall: ToolCall | null = { name: "fixture_tool", arguments: "{}" },
  options: { retryFirst?: boolean; usage?: boolean; replies?: (string | ToolCall | Promise<string | ToolCall>)[];
    chunks?: (text: string) => AsyncIterable<string> } = {}) {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    bodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    if (options.retryFirst && bodies.length === 1) {
      response.writeHead(400, { "Content-Type": "application/json" });
      response.end(JSON.stringify({ error: { message: "overloaded private-upstream-message" } }));
      return;
    }
    response.writeHead(200, { "Content-Type": "text/event-stream" });
    const reply = await options.replies?.[bodies.length - 1] ?? (toolCall && bodies.length % 2 === 1 ? toolCall : "done");
    if (request.url?.endsWith("/responses") && typeof reply === "string") {
      const number = bodies.length;
      const output = [
        { type: "reasoning_deadline", deadline: "2030-01-01T00:00:00Z" },
        { type: "reasoning", id: "rs_" + number, summary: [], encrypted_content: "encrypted_" + number },
        { type: "clock_call", id: "clock_" + number },
        { type: "message", id: "msg_" + number, role: "assistant", status: "completed", phase: "final_answer",
          content: [{ type: "output_text", annotations: [], text: reply }] }
      ];
      const send = (data: object) => response.write("data: " + JSON.stringify(data) + "\n\n");
      output.forEach((item, output_index) => send({ type: "response.output_item.done", item, output_index }));
      send({ type: "response.completed", response: { id: "resp_" + number, status: "completed", output,
        usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 } } });
      response.end();
      return;
    }
    const tool = typeof reply !== "string";
    const chunk = (delta: unknown, finish: string | null = null) => response.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    if (tool) chunk({ role: "assistant", tool_calls: [{ index: 0, id: "fixture_call", type: "function", function: reply }] });
    else if (options.chunks) {
      for await (const content of options.chunks(reply)) chunk({ role: "assistant", content });
    } else chunk({ role: "assistant", content: reply });
    chunk({}, tool ? "tool_calls" : "stop");
    if (options.usage) response.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, bodies, requests: () => bodies.length, close: () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); }) };
}
