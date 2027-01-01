import { expect, it } from "vitest";
import { botDesignRequest, parseBotDesign } from "../src/workspace/bot-designer.js";
import { emptyBoard, manage } from "../src/workspace/state.js";

it("designs a text-only PI Bot from bounded private history with the current project chief", () => {
  const board = emptyBoard("p");
  manage(board, { action: "bot", id: board.chiefId, name: "Pi", prompt: "custom chief", modelId: "chief-model" });
  manage(board, { action: "topic", name: "private", botId: board.chiefId });
  const topic = board.topics[0]!;
  const add = (author: string, text: string) => topic.messages.push({
    id: crypto.randomUUID(), text, at: topic.messages.length, author, tokens: 0
  });
  const binding = { providerId: "local", modelId: "default", baseUrl: "https://local.invalid" };
  const request = { ...binding, topicId: topic.id, apiKey: "private-key", messages: [{ role: "user", text: "forged" }] };
  expect(() => botDesignRequest(board, binding)).toThrow();
  expect(() => botDesignRequest(board, { ...request, text: "description alone" })).toThrow();
  add("user", " ");
  add(board.chiefId, "需要什么助手？");
  expect(() => botDesignRequest(board, request)).toThrow();
  add("user", "整理访谈材料");
  add(board.chiefId, "需要附上逐字记录吗？");
  add("user", "  只写摘要  ");
  topic.pending = "waiting";
  expect(() => botDesignRequest(board, request)).toThrow();
  delete topic.pending;
  manage(board, { action: "topic", name: "another chat", botId: board.chiefId });
  board.topics[0]!.messages.push({ id: "other", text: "other private chat", at: 0, author: "user", tokens: 0 });
  manage(board, { action: "memory", scope: "project", text: "private project memory" });
  manage(board, { action: "bot", name: "Research", prompt: "private instructions", skill: "private skill" });
  const before = structuredClone(board);
  const design = botDesignRequest(board, request);
  expect(design).toEqual({ ...binding, kind: "design", limit: 4096, bot: board.bots.find(b => b.id === board.chiefId),
    data: { text: "", existingNames: board.bots.map(b => b.name), messages: [
      { role: "assistant", text: "需要什么助手？" }, { role: "user", text: "整理访谈材料" },
      { role: "assistant", text: "需要附上逐字记录吗？" }, { role: "user", text: "只写摘要" }
    ] } });
  expect(botDesignRequest(board, { ...request, text: "  中文  " }).data).toMatchObject({ text: "中文" });
  expect(board).toEqual(before);
  for (let i = 0; i < 30; i++) add(i % 2 ? "user" : board.chiefId, String(i));
  const history = () => (botDesignRequest(board, request).data as { messages: { text: string }[] }).messages;
  expect(history().map(m => m.text)).toEqual(Array.from({ length: 24 }, (_, i) => String(i + 6)));
  for (let i = 0; i < 4; i++) add("user", String(i).repeat(8000));
  expect(history().map(m => m.text)).toEqual(["1", "2", "3"].map(s => s.repeat(8000)));
  for (const params of [{ text: "a".repeat(8193) }, { botId: "qa" }, { topicId: "missing" }]) {
    expect(() => botDesignRequest(board, { ...request, ...params })).toThrow();
  }
  for (const audience of [{ teamId: "dev" }, { botId: "qa" }]) {
    manage(board, { action: "topic", name: "another", ...audience });
    expect(() => botDesignRequest(board, { ...request, topicId: board.topics[0]!.id })).toThrow();
  }
  manage(board, { action: "bot", id: board.chiefId, name: "New Pi", prompt: "changed" });
  expect(() => botDesignRequest(board, { ...request, topicId: topic.id })).toThrow(expect.objectContaining({ code: "CONFLICT" }));

  const role = { name: "访谈整理员", prompt: "提炼访谈中的事实和观点。", skill: "逐条核对来源。" };
  expect(parseBotDesign(JSON.stringify({ ...role, name: "  访谈整理员  " }))).toEqual(role);
  for (const key of ["permissions", "endpoint", "apiKey", "script", "contract", "modelId", "autoCheck", "__proto__"]) {
    expect(() => parseBotDesign(JSON.stringify({ ...role, [key]: "unexpected" }))).toThrow();
  }
  for (const value of [null, [role], { name: "A" }, { ...role, skill: {} }, { ...role, prompt: "" },
    { ...role, name: "a".repeat(65) }, { ...role, prompt: "a".repeat(8193) }, { ...role, skill: "pibot-contract: required" }]) {
    expect(() => parseBotDesign(JSON.stringify(value))).toThrow();
  }
  expect(() => parseBotDesign("extra text " + JSON.stringify(role))).toThrow();
});
