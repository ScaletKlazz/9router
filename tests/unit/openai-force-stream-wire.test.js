// OpenAI (forceStream) must get stream:true on the wire, and a JSON client must
// get one parseable chat.completion back whatever the upstream answered.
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
    fetchMock.mockImplementation(async () => sse([
      chunk({ role: "assistant", content: "Hel" }),
      chunk({ content: "lo" }, "stop"),
      { id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "gpt-5.5", choices: [], usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 } },
    ]));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(makeOptions(stream));

    expect(sentBody().stream).toBe(true);
    expect(sentBody().stream_options).toEqual({ include_usage: true });
    expect(result.response.headers.get("content-type")).toContain("application/json");
    const out = JSON.parse(await result.response.text());
    expect(out.choices[0].message.content).toBe("Hello");
    expect(out.usage.total_tokens).toBe(10);
  });

  it("still returns parseable JSON when the upstream answers JSON anyway", async () => {
    fetchMock.mockImplementation(async () => json({
      id: "chatcmpl-1", object: "chat.completion", created: 1, model: "gpt-5.5",
      choices: [{ index: 0, message: { role: "assistant", content: "Hello!" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
    }));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(makeOptions(false));

    expect(result.response.headers.get("content-type")).toContain("application/json");
    const text = await result.response.text();
    expect(text).not.toContain("[DONE]");
    expect(JSON.parse(text).choices[0].message.content).toBe("Hello!");
  });

  it("keeps streaming clients on SSE without adding stream_options", async () => {
    fetchMock.mockImplementation(async () => sse([chunk({ role: "assistant", content: "Hi" }, "stop")]));
    const { handleChatCore } = await import("../../open-sse/handlers/chatCore.js");
    const result = await handleChatCore(makeOptions(true));

    expect(sentBody().stream).toBe(true);
    expect(sentBody().stream_options).toBeUndefined();
    expect(result.response.headers.get("content-type")).toContain("text/event-stream");
    expect(await result.response.text()).toContain("data: ");
  });
});
