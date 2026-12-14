// OpenAI (forceStream, Responses API) must get stream:true on the wire, and a JSON
// client must get one parseable chat.completion back whatever the upstream answered.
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

vi.mock("../../open-sse/providers/capabilities.js", () => ({
  getCapabilitiesForModel: vi.fn(() => ({})),
}));

vi.mock("../../open-sse/translator/concerns/modality.js", () => ({
  stripUnsupportedModalities: vi.fn(() => false),
}));

vi.mock("../../open-sse/translator/concerns/prefetch.js", () => ({
  prefetchRemoteImages: vi.fn(async () => 0),
}));



vi.mock("@/lib/usageDb.js", async (orig) => { const m = await orig(); return Object.fromEntries(Object.keys(m).map(k => [k, typeof m[k] === "function" ? vi.fn(async () => undefined) : m[k]])); });


const sse = (chunks) => new Response(chunks.map((c) => "data: " + JSON.stringify(c) + "\n\n").join("") + "data: [DONE]\n\n", { status: 200, headers: { "content-type": "text/event-stream" } });
const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
const chunk = (delta, finish = null, extra = {}) => ({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "gpt-5.5", choices: [{ index: 0, delta, finish_reason: finish }], ...extra });

// Same body the dashboard model test sends (src/app/api/models/test/ping.js).
function makeOptions(stream) {
  const body = { model: "gpt-5.5", max_tokens: 1024, messages: [{ role: "user", content: "hi" }] };
  if (stream !== undefined) body.stream = stream;
  return {
    body,
    modelInfo: { provider: "openai", model: "gpt-5.5" },
    credentials: { apiKey: "sk-test" },
    clientRawRequest: { endpoint: "/v1/chat/completions", body, headers: { "content-type": "application/json" } },
    connectionId: "test-connection",
    log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  };
}
const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1].body);

describe("openai forced streaming on the wire", { timeout: 30_000 }, () => {
  beforeEach(() => fetchMock.mockReset());

  it.each([false, undefined])("sends stream:true and returns JSON when the client sends stream=%s", async (stream) => {
    // OpenAI API key now speaks the Responses API, so the upstream answers Responses SSE.
    fetchMock.mockImplementation(async () => new Response([
      { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress", model: "gpt-5.5", output: [] } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Hel" },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "lo" },
      { type: "response.output_item.done", output_index: 0, item: { id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello" }] } },
      { type: "response.completed", response: { id: "resp_1", object: "response", status: "completed", model: "gpt-5.5", output: [{ id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello" }] }], usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 } } },
    ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } }));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(makeOptions(stream));

    expect(sentBody().stream).toBe(true);
    expect(result.response.headers.get("content-type")).toContain("application/json");
    const out = JSON.parse(await result.response.text());
    expect(out.choices[0].message.content).toBe("Hello");
    // 9router reports prompt_tokens with its fixed usage buffer (usageTracking.js).
    expect(out.usage.completion_tokens).toBe(2);
    expect(out.usage.prompt_tokens).toBeGreaterThanOrEqual(8);
  });

  it("still returns parseable JSON when the upstream answers JSON anyway", async () => {
    fetchMock.mockImplementation(async () => json({
      id: "resp_1", object: "response", created_at: 1, model: "gpt-5.5", status: "completed",
      output: [{ id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: "Hello!" }] }],
      usage: { input_tokens: 8, output_tokens: 2, total_tokens: 10 },
    }));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(makeOptions(false));

    expect(result.response.headers.get("content-type")).toContain("application/json");
    const text = await result.response.text();
    expect(text).not.toContain("[DONE]");
    const out = JSON.parse(text);
    expect(out.object).toBe("chat.completion");
    expect(out.choices[0].message.content).toBe("Hello!");
    // 9router reports prompt_tokens with its fixed usage buffer (usageTracking.js).
    expect(out.usage.completion_tokens).toBe(2);
    expect(out.usage.prompt_tokens).toBeGreaterThanOrEqual(8);
  });

  it("keeps streaming clients on SSE without adding stream_options", async () => {
    fetchMock.mockImplementation(async () => new Response([
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Hi" },
      { type: "response.completed", response: { id: "resp_1", object: "response", status: "completed", model: "gpt-5.5", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ].map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { status: 200, headers: { "content-type": "text/event-stream" } }));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(makeOptions(true));

    expect(sentBody().stream).toBe(true);
    expect(sentBody().stream_options).toBeUndefined();
    expect(result.response.headers.get("content-type")).toContain("text/event-stream");
    expect(await result.response.text()).toContain("data: ");
  });
});
