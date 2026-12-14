// Final request shaping for the first-party OpenAI API-key provider on the
// Responses API (POST /v1/responses). The generic Chat -> Responses translator
// is shared with Codex, Grok CLI, GitHub and Zed; everything OpenAI-specific
// lives here so those upstreams are untouched.
import { RESPONSES_ITEM } from "../schema/index.js";

// Responses API request fields. Anything else (Chat-only knobs, client
// metadata other gateways tolerate) is a 400 "Unknown parameter" on OpenAI.
const OPENAI_RESPONSES_FIELDS = new Set([
  "model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls",
  "stream", "stream_options", "store", "include", "reasoning", "text", "truncation",
  "max_output_tokens", "max_tool_calls", "temperature", "top_p", "top_logprobs",
  "metadata", "service_tier", "prompt_cache_key", "prompt_cache_retention",
  "safety_identifier", "user", "background", "previous_response_id", "conversation",
  "prompt", "context_management",
]);

// Server-generated item ids: with store:false OpenAI cannot resolve them and
// answers 404 "Item with id ... not found" on the next turn.
const STORED_ITEM_ID = /^(rs|fc|msg|resp|ctc|ws|ig|ci|mcp)_/;

// Chat Completions tool_choice -> Responses tool_choice.
function convertToolChoice(choice) {
  if (!choice || typeof choice !== "object" || Array.isArray(choice)) return choice;
  if (choice.type === "function" && choice.function?.name) {
    return { type: "function", name: choice.function.name };
  }
  if (choice.type === "allowed_tools" && choice.allowed_tools) {
    const { mode, tools } = choice.allowed_tools;
    return {
      type: "allowed_tools",
      mode: mode || "auto",
      tools: (tools || []).map((t) => (t?.type === "function" && t.function?.name ? { type: "function", name: t.function.name } : t)),
    };
  }
  return choice;
}

// Chat response_format -> Responses text.format.
function convertResponseFormat(rf) {
  if (!rf || typeof rf !== "object") return null;
  if (rf.type === "json_schema" && rf.json_schema) {
    const { name, schema, strict, description } = rf.json_schema;
    return {
      type: "json_schema",
      name: name || "response",
      schema: schema || {},
      ...(strict !== undefined ? { strict } : {}),
      ...(description ? { description } : {}),
    };
  }
  if (rf.type === "json_object" || rf.type === "text") return { type: rf.type };
  return null;
}

function stripStoredItemIds(input) {
  if (!Array.isArray(input)) return input;
  return input.map((item) => {
    if (!item || typeof item !== "object" || typeof item.id !== "string" || !STORED_ITEM_ID.test(item.id)) return item;
    const { id, ...rest } = item;
    return rest;
  });
}

/**
 * Shape a translated (or native) Responses body for OpenAI /v1/responses.
 * @param {object} body Responses-format body (after the Chat -> Responses translator, if any)
 * @param {object} [options]
 * @param {object|null} [options.chatBody] Snapshot of the client's Chat Completions fields, when it spoke Chat
 * @param {string|undefined} [options.reasoningSummary] reasoning.summary the client sent explicitly
 */
export function finalizeOpenAIResponsesRequest(body, { chatBody = null, reasoningSummary } = {}) {
  if (!body || typeof body !== "object") return body;
  const out = { ...body };

  // Chat Completions fields the shared translator does not carry over.
  if (chatBody) {
    if (chatBody.tool_choice !== undefined && out.tool_choice === undefined) out.tool_choice = convertToolChoice(chatBody.tool_choice);
    if (chatBody.parallel_tool_calls !== undefined && out.parallel_tool_calls === undefined) out.parallel_tool_calls = chatBody.parallel_tool_calls;
    const format = convertResponseFormat(chatBody.response_format);
    if (format || chatBody.verbosity) {
      out.text = { ...(out.text || {}), ...(format ? { format } : {}), ...(chatBody.verbosity ? { verbosity: chatBody.verbosity } : {}) };
    }
    for (const key of ["metadata", "user", "safety_identifier", "prompt_cache_retention", "store", "top_logprobs"]) {
      if (chatBody[key] !== undefined && out[key] === undefined) out[key] = chatBody[key];
    }
    // Chat functions are non-strict by default; Responses tries strict mode when
    // strict is omitted. Keep the Chat semantics so existing schemas behave the same.
    if (Array.isArray(out.tools)) {
      out.tools = out.tools.map((tool) => (tool?.type === "function" && tool.strict === undefined ? { ...tool, strict: false } : tool));
    }
  } else if (out.tool_choice) {
    out.tool_choice = convertToolChoice(out.tool_choice);
  }

  // The shared translator writes instructions:"" when there is no system
  // message; OpenAI treats that as an explicit empty system prompt.
  if (typeof out.instructions === "string" && !out.instructions.trim()) delete out.instructions;

  // Every Chat history item is replayed in input, so nothing needs server storage.
  if (out.store === undefined) out.store = false;
  out.input = stripStoredItemIds(out.input);
  if (out.store === false) delete out.previous_response_id;

  // Reasoning continuity: with store:false a multi-turn tool loop needs the
  // encrypted reasoning items back, so ask for them whenever reasoning runs.
  if (out.store === false && out.reasoning?.effort && out.reasoning.effort !== "none") {
    const include = new Set(Array.isArray(out.include) ? out.include : []);
    include.add("reasoning.encrypted_content");
    out.include = [...include];
  }
  // Reasoning summaries need a verified organization (400 otherwise), so only
  // send one when the client asked for it explicitly.
  if (out.reasoning && typeof out.reasoning === "object") {
    out.reasoning = { ...out.reasoning };
    if (typeof reasoningSummary === "string" && reasoningSummary) out.reasoning.summary = reasoningSummary;
    else delete out.reasoning.summary;
  }

  // Sampling knobs that reasoning models reject (400 "Unsupported parameter").
  if (out.reasoning?.effort && out.reasoning.effort !== "none") {
    delete out.temperature;
    delete out.top_p;
    delete out.top_logprobs;
  }

  // Responses rejects max_output_tokens below 16.
  if (Number.isFinite(out.max_output_tokens) && out.max_output_tokens < 16) out.max_output_tokens = 16;

  out.stream = true;
  delete out.stream_options;

  for (const key of Object.keys(out)) {
    if (!OPENAI_RESPONSES_FIELDS.has(key)) delete out[key];
  }
  // Responses items the API does not accept as input.
  if (Array.isArray(out.input)) {
    out.input = out.input.filter((item) => !(item?.type === RESPONSES_ITEM.REASONING && !item.encrypted_content && !(item.summary?.length)));
  }
  return out;
}
