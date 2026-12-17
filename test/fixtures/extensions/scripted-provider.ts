import { createServer } from "node:http";

// Scripted local transport, not a live model. Alternates a tool call and final text.
export async function scriptedProvider(toolCall: { name: string; arguments: string } | null = { name: "fixture_tool", arguments: "{}" },
  options: { retryFirst?: boolean; usage?: boolean } = {}) {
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
    const tool = toolCall !== null && bodies.length % 2 === 1;
    const chunk = (delta: unknown, finish: string | null = null) => response.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    chunk(tool ? { role: "assistant", tool_calls: [{ index: 0, id: "fixture_call", type: "function", function: toolCall }] } : { role: "assistant", content: "done" });
    chunk({}, tool ? "tool_calls" : "stop");
    if (options.usage) response.write(`data: ${JSON.stringify({ id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [], usage: { prompt_tokens: 12, completion_tokens: 5, total_tokens: 17 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return { baseUrl: `http://127.0.0.1:${port}/v1`, bodies, requests: () => bodies.length, close: () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); }) };
}
