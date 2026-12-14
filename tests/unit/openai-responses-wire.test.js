// OpenAI API-key provider speaks the Responses API (POST /v1/responses):
// Chat clients are translated to it and get Chat Completions back.
import { beforeEach, describe, expect, it, vi } from "vitest";

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));


vi.mock("../../open-sse/utils/requestLogger.js", () => ({
  createRequestLogger: vi.fn(async () => ({
    logClientRawRequest: vi.fn(),
    logRawRequest: vi.fn(),
    logTargetRequest: vi.fn(),
    logError: vi.fn(),
    logProviderResponse: vi.fn(),
    logConvertedResponse: vi.fn(),
  })),
}));

vi.mock("../../open-sse/utils/clientDetector.js", () => ({
  detectClientTool: vi.fn(() => null),
  isNativePassthrough: vi.fn(() => false),
}));

vi.mock("../../open-sse/utils/bypassHandler.js", () => ({
  handleBypassRequest: vi.fn(() => null),
}));


vi.mock("../../open-sse/services/tokenRefresh.js", () => ({
  refreshWithRetry: vi.fn(),
}));

vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ default: fetchMock, proxyAwareFetch: fetchMock }));

vi.mock("../../open-sse/translator/formats/claude.js", () => ({
  normalizeClaudePassthrough: vi.fn(),
}));

vi.mock("../../open-sse/utils/toolDeduper.js", () => ({
  dedupeTools: vi.fn((tools) => ({ tools, stripped: [] })),
}));

vi.mock("../../open-sse/rtk/caveman.js", () => ({
  injectCaveman: vi.fn(),
}));

vi.mock("../../open-sse/rtk/ponytail.js", () => ({
  injectPonytail: vi.fn(),
}));

vi.mock("../../open-sse/rtk/index.js", () => ({
  compressMessages: vi.fn(() => null),
  formatRtkLog: vi.fn(() => ""),
}));

vi.mock("../../open-sse/rtk/headroom.js", () => ({
  compressWithHeadroom: vi.fn(async () => null),
  formatHeadroomLog: vi.fn(() => ""),
  // chatCore also imports these (fb543a1f); a mock missing them fails the import.
  formatHeadroomSizeLog: vi.fn(() => ""),
  isHeadroomPhantomSavings: vi.fn(() => false),
}));


vi.mock("../../open-sse/translator/concerns/modality.js", () => ({
  stripUnsupportedModalities: vi.fn(() => false),
}));

vi.mock("../../open-sse/translator/concerns/prefetch.js", () => ({
  prefetchRemoteImages: vi.fn(async () => 0),
}));



vi.mock("@/lib/usageDb.js", async (orig) => { const m = await orig(); return Object.fromEntries(Object.keys(m).map(k => [k, typeof m[k] === "function" ? vi.fn(async () => undefined) : m[k]])); });


const sseEvents = (events) => new Response(
  events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
  { status: 200, headers: { "content-type": "text/event-stream" } },
);
const textEvents = (text, usage = { input_tokens: 8, output_tokens: 2, total_tokens: 10 }) => [
  { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress", model: "gpt-5.5", output: [] } },
  { type: "response.output_item.added", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [] } },
  { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: text },
  { type: "response.output_item.done", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text }] } },
  { type: "response.completed", response: { id: "resp_1", object: "response", status: "completed", model: "gpt-5.5", output: [{ id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text }] }], usage } },
];
const toolEvents = [
  { type: "response.created", response: { id: "resp_2", object: "response", status: "in_progress", model: "gpt-5.5", output: [] } },
  { type: "response.output_item.added", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_abc", name: "calc", arguments: "" } },
  { type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: '{"expr":"2+2"}' },
  { type: "response.output_item.done", output_index: 0, item: { id: "fc_1", type: "function_call", call_id: "call_abc", name: "calc", arguments: '{"expr":"2+2"}' } },
  { type: "response.completed", response: { id: "resp_2", object: "response", status: "completed", model: "gpt-5.5", output: [{ id: "fc_1", type: "function_call", call_id: "call_abc", name: "calc", arguments: '{"expr":"2+2"}' }], usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 } } },
];

function chatOptions(body, endpoint = "/v1/chat/completions") {
  return {
    body,
    modelInfo: { provider: "openai", model: body.model || "gpt-5.5" },
    credentials: { apiKey: "sk-test" },
    clientRawRequest: { endpoint, body, headers: { "content-type": "application/json" } },
    connectionId: "test-connection",
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}
const call = () => fetchMock.mock.calls[0];
const sent = () => JSON.parse(call()[1].body);

describe("openai API key on the Responses API", { timeout: 30_000 }, () => {
  beforeEach(() => fetchMock.mockReset());

  it("posts a Chat client's request to /v1/responses and returns a chat.completion", async () => {
    fetchMock.mockImplementation(async () => sseEvents(textEvents("Hello")));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(chatOptions({
      model: "gpt-5.5", stream: false, max_tokens: 1024,
      messages: [{ role: "system", content: "Be brief." }, { role: "user", content: "hi" }],
    }));

    expect(call()[0]).toBe("https://api.openai.com/v1/responses");
    expect(call()[1].headers.Authorization).toBe("Bearer sk-test");
    const req = sent();
    expect(req.stream).toBe(true);
    expect(req.store).toBe(false);
    expect(req.instructions).toBe("Be brief.");
    expect(req.max_output_tokens).toBe(1024);
    expect(req.input).toEqual([{ type: "message", role: "user", content: [{ type: "input_text", text: "hi" }] }]);
    for (const key of ["messages", "max_tokens", "max_completion_tokens", "stream_options"]) expect(req).not.toHaveProperty(key);

    expect(result.response.headers.get("content-type")).toContain("application/json");
    const out = JSON.parse(await result.response.text());
    expect(out.object).toBe("chat.completion");
    expect(out.choices[0].message.content).toBe("Hello");
    expect(out.usage.completion_tokens).toBe(2);
    expect(out.usage.prompt_tokens).toBeGreaterThanOrEqual(8);
  });

  it("carries tools, tool_choice, response_format and reasoning to the Responses shape", async () => {
    fetchMock.mockImplementation(async () => sseEvents(toolEvents));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(chatOptions({
      model: "gpt-5.5", stream: false, reasoning_effort: "high", temperature: 0.2,
      messages: [{ role: "user", content: "2+2? use the tool" }],
      tools: [{ type: "function", function: { name: "calc", description: "math", parameters: { type: "object", properties: { expr: { type: "string" } } } } }],
      tool_choice: { type: "function", function: { name: "calc" } },
      response_format: { type: "json_schema", json_schema: { name: "answer", schema: { type: "object" }, strict: true } },
    }));

    const req = sent();
    expect(req.tools).toEqual([{ type: "function", name: "calc", description: "math", parameters: { type: "object", properties: { expr: { type: "string" } } }, strict: false }]);
    expect(req.tool_choice).toEqual({ type: "function", name: "calc" });
    expect(req.text).toEqual({ format: { type: "json_schema", name: "answer", schema: { type: "object" }, strict: true } });
    expect(req.reasoning).toEqual({ effort: "high" });
    expect(req.include).toContain("reasoning.encrypted_content");
    expect(req).not.toHaveProperty("temperature");
    expect(req).not.toHaveProperty("reasoning_effort");

    const out = JSON.parse(await result.response.text());
    expect(out.choices[0].finish_reason).toBe("tool_calls");
    expect(out.choices[0].message.tool_calls[0]).toMatchObject({ id: "call_abc", type: "function", function: { name: "calc", arguments: '{"expr":"2+2"}' } });
  });

  it("sends reasoning effort none instead of dropping it", async () => {
    fetchMock.mockImplementation(async () => sseEvents(textEvents("ok")));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    await handleChatCore(chatOptions({ model: "gpt-5.5", stream: false, reasoning_effort: "none", messages: [{ role: "user", content: "hi" }] }));
    expect(sent().reasoning).toEqual({ effort: "none" });
    expect(sent()).not.toHaveProperty("include");
  });

  it("replays a tool turn statelessly with call ids and no stored item ids", async () => {
    fetchMock.mockImplementation(async () => sseEvents(textEvents("4")));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    await handleChatCore(chatOptions({
      model: "gpt-5.5", stream: false,
      messages: [
        { role: "user", content: "2+2?" },
        { role: "assistant", content: null, tool_calls: [{ id: "call_abc", type: "function", function: { name: "calc", arguments: '{"expr":"2+2"}' } }] },
        { role: "tool", tool_call_id: "call_abc", content: "4" },
      ],
      tools: [{ type: "function", function: { name: "calc", parameters: { type: "object", properties: {} } } }],
    }));
    const req = sent();
    expect(req.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "2+2?" }] },
      { type: "function_call", call_id: "call_abc", name: "calc", arguments: '{"expr":"2+2"}' },
      { type: "function_call_output", call_id: "call_abc", output: "4" },
    ]);
    expect(req).not.toHaveProperty("instructions");
  });

  it("streams Chat Completions chunks to a streaming Chat client", async () => {
    fetchMock.mockImplementation(async () => sseEvents(textEvents("Hi there")));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(chatOptions({ model: "gpt-5.5", stream: true, messages: [{ role: "user", content: "hi" }] }));

    expect(result.response.headers.get("content-type")).toContain("text/event-stream");
    const text = await result.response.text();
    const chunks = text.split("\n").filter((l) => l.startsWith("data: ") && !l.includes("[DONE]")).map((l) => JSON.parse(l.slice(6)));
    expect(chunks.every((c) => c.object === "chat.completion.chunk")).toBe(true);
    expect(chunks.map((c) => c.choices?.[0]?.delta?.content || "").join("")).toBe("Hi there");
    expect(text).toContain("data: [DONE]");
  });

  it("forwards a native Responses client and keeps an explicit reasoning summary", async () => {
    fetchMock.mockImplementation(async () => sseEvents(textEvents("pong")));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const body = { model: "gpt-5.5", stream: false, input: "ping", instructions: "sys", reasoning: { effort: "low", summary: "detailed" }, text: { verbosity: "low" } };
    const result = await handleChatCore({ ...chatOptions(body, "/v1/responses"), sourceFormatOverride: "openai-responses" });

    expect(call()[0]).toBe("https://api.openai.com/v1/responses");
    const req = sent();
    expect(req.input).toBe("ping");
    expect(req.instructions).toBe("sys");
    expect(req.reasoning).toEqual({ effort: "low", summary: "detailed" });
    expect(req.text).toEqual({ verbosity: "low" });
    expect(req.stream).toBe(true);

    const out = JSON.parse(await result.response.text());
    expect(out.object).toBe("response");
    expect(JSON.stringify(out.output)).toContain("pong");
  });

  it("keeps the generic default provider config on Chat Completions", async () => {
    const { DEFAULT_PROVIDER_CONFIG, PROVIDERS } = await import("../../open-sse/config/providers.js");
    expect(PROVIDERS.openai.format).toBe("openai-responses");
    expect(PROVIDERS.openai.baseUrl).toBe("https://api.openai.com/v1/responses");
    expect(DEFAULT_PROVIDER_CONFIG.format).toBe("openai");
    expect(DEFAULT_PROVIDER_CONFIG.baseUrl).toBe("https://api.openai.com/v1/chat/completions");
    const { getTargetFormat } = await import("../../open-sse/services/provider.js");
    expect(getTargetFormat("openai")).toBe("openai-responses");
    expect(getTargetFormat("openai-compatible-chat-x", { providerSpecificData: {} })).toBe("openai");
  });
});
