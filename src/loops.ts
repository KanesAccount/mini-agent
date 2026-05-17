import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { InternalMsg, Config, ToolCall } from "./types.ts";
import { Session } from "./session.ts";
import { runTool, capToolResult, TOOL_DEFS } from "./tools.ts";
import { ANTHROPIC_TOOLS, OPENAI_TOOLS, toAnthropicMessages, toOpenAIMessages } from "./history.ts";
import { startSpinner } from "./ui.ts";
import { C } from "./ansi.ts";

export const SYSTEM = `You are a helpful terminal assistant. You have tools for reading files, listing directories, searching text, writing and editing workspace files, running approved local development commands, and saving notes. Keep responses concise and practical.`;

let _stopCurrentSpinner: (() => void) | null = null;

export function cancelCurrentSpinner() {
  if (_stopCurrentSpinner) {
    _stopCurrentSpinner();
    _stopCurrentSpinner = null;
  }
}

export function printToolCall(name: string, args: Record<string, unknown>) {
  const snippet = JSON.stringify(args);
  process.stdout.write(`\n${C.dim}tool use${C.reset}  ${C.yellow}${name}${C.reset}  ${C.dim}${snippet.slice(0, 80)}${snippet.length > 80 ? "…" : ""}${C.reset}`);
}

export function printToolResult(result: string) {
  const isError = result.startsWith("Error:");
  const limit = isError ? 400 : 120;
  const color = isError ? C.red : C.dim;
  const preview = result.slice(0, limit);
  process.stdout.write(`\n${color}  → ${preview}${result.length > limit ? "…" : ""}${C.reset}`);
}

export async function runAnthropicLoop(
  client: Anthropic,
  config: Config,
  session: Session,
  history: InternalMsg[],
  signal?: AbortSignal,
) {
  while (true) {
    if (signal?.aborted) break;
    process.stdout.write("\n");

    let textOut = "";
    const pendingTCs: Map<number, { id: string; name: string; inputJson: string }> = new Map();

    const stopSpinner = startSpinner();
    let spinnerDone = false;
    const ensureStop = () => { if (!spinnerDone) { spinnerDone = true; _stopCurrentSpinner = null; stopSpinner(); } };
    _stopCurrentSpinner = stopSpinner;

    const stream = await client.messages.stream({
      model: config.model,
      max_tokens: 8192,
      system: SYSTEM,
      tools: ANTHROPIC_TOOLS,
      messages: toAnthropicMessages(history),
    }, { signal });

    try {
      for await (const event of stream) {
        if (event.type === "content_block_start" && event.content_block.type === "tool_use") {
          ensureStop();
          pendingTCs.set(event.index, { id: event.content_block.id, name: event.content_block.name, inputJson: "" });
        } else if (event.type === "content_block_delta") {
          if (event.delta.type === "text_delta") {
            ensureStop();
            process.stdout.write(event.delta.text);
            textOut += event.delta.text;
          } else if (event.delta.type === "input_json_delta") {
            const tc = pendingTCs.get(event.index);
            if (tc) tc.inputJson += event.delta.partial_json;
          }
        }
      }
    } finally {
      ensureStop();
    }

    const final = await stream.finalMessage();

    const toolCalls: ToolCall[] = [];
    for (const block of final.content) {
      if (block.type === "tool_use") {
        toolCalls.push({ id: block.id, name: block.name, args: block.input as Record<string, unknown> });
      }
    }

    history.push({ role: "assistant", text: textOut, toolCalls });
    session.append("assistant", {
      text: textOut,
      model: final.model,
      tokens: { input: final.usage.input_tokens, output: final.usage.output_tokens },
    });

    if (final.stop_reason !== "tool_use") { process.stdout.write("\n"); break; }

    for (const tc of toolCalls) {
      if (signal?.aborted) break;
      printToolCall(tc.name, tc.args);
      session.append("tool_call", { callId: tc.id, name: tc.name, args: tc.args });
      const result = capToolResult(runTool(tc.name, tc.args, config), tc.name);
      printToolResult(result);
      session.append("tool_result", { callId: tc.id, result });
      history.push({ role: "tool_result", toolCallId: tc.id, toolName: tc.name, result });
    }
    process.stdout.write("\n");
  }
}

export async function runOpenAILoop(
  client: OpenAI,
  config: Config,
  session: Session,
  history: InternalMsg[],
  signal?: AbortSignal,
) {
  while (true) {
    if (signal?.aborted) break;
    process.stdout.write("\n");

    let textOut = "";
    const pendingTCs: Record<number, { id: string; name: string; argsJson: string }> = {};

    const stopSpinner = startSpinner();
    let spinnerDone = false;
    const ensureStop = () => { if (!spinnerDone) { spinnerDone = true; _stopCurrentSpinner = null; stopSpinner(); } };
    _stopCurrentSpinner = stopSpinner;

    const stream = client.chat.completions.stream({
      model: config.model,
      messages: [{ role: "system", content: SYSTEM }, ...toOpenAIMessages(history)],
      tools: OPENAI_TOOLS,
    }, { signal } as any);

    try {
      for await (const chunk of stream) {
        const delta = chunk.choices[0]?.delta;
        if (delta?.content) {
          ensureStop();
          process.stdout.write(delta.content);
          textOut += delta.content;
        }
        if (delta?.tool_calls) {
          ensureStop();
          for (const tc of delta.tool_calls) {
            if (!pendingTCs[tc.index]) {
              pendingTCs[tc.index] = { id: "", name: "", argsJson: "" };
            }
            if (tc.id) pendingTCs[tc.index].id = tc.id;
            if (tc.function?.name) pendingTCs[tc.index].name = tc.function.name;
            if (tc.function?.arguments) pendingTCs[tc.index].argsJson += tc.function.arguments;
          }
        }
      }
    } finally {
      ensureStop();
    }

    const final = await stream.finalChatCompletion();
    const finishReason = final.choices[0]?.finish_reason;

    const toolCalls: ToolCall[] = Object.values(pendingTCs).map((tc) => ({
      id: tc.id,
      name: tc.name,
      args: (() => { try { return JSON.parse(tc.argsJson); } catch { return {}; } })(),
    }));

    history.push({ role: "assistant", text: textOut, toolCalls });
    session.append("assistant", {
      text: textOut,
      model: final.model,
      tokens: {
        input: final.usage?.prompt_tokens ?? 0,
        output: final.usage?.completion_tokens ?? 0,
      },
    });

    if (finishReason !== "tool_calls") { process.stdout.write("\n"); break; }

    for (const tc of toolCalls) {
      if (signal?.aborted) break;
      printToolCall(tc.name, tc.args);
      session.append("tool_call", { callId: tc.id, name: tc.name, args: tc.args });
      const result = capToolResult(runTool(tc.name, tc.args, config), tc.name);
      printToolResult(result);
      session.append("tool_result", { callId: tc.id, result });
      history.push({ role: "tool_result", toolCallId: tc.id, toolName: tc.name, result });
    }
    process.stdout.write("\n");
  }
}

// ─── OpenAI Codex (ChatGPT subscription) ─────────────────────────────────────
//
// Pi and Codex both route subscription-tier models through chatgpt.com/backend-api
// rather than api.openai.com. The access_token from the OAuth PKCE flow is valid
// there without needing api.responses.write scope or an API platform org.

const CHATGPT_BASE_URL = "https://chatgpt.com/backend-api";
const JWT_CLAIM_PATH = "https://api.openai.com/auth";

function extractChatGptAccountId(token: string): string {
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Token is not a JWT — cannot extract account ID");
  // JWT uses base64url; atob needs standard base64
  const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
  const payload = JSON.parse(atob(b64)) as Record<string, unknown>;
  const claims = payload[JWT_CLAIM_PATH] as Record<string, unknown> | undefined;
  const id = claims?.chatgpt_account_id;
  if (typeof id !== "string" || !id) throw new Error("No chatgpt_account_id in token — is this a ChatGPT access_token?");
  return id;
}

function buildCodexBody(config: Config, history: InternalMsg[]) {
  const input: unknown[] = [];
  for (const msg of history) {
    if (msg.role === "user") {
      input.push({ role: "user", content: msg.text });
    } else if (msg.role === "assistant") {
      // Responses API uses a flat item list — function_call items must not be
      // preceded by a role:"assistant" text item in the same turn, or the API
      // loses track of the call_id when matching function_call_output items.
      if (msg.toolCalls.length > 0) {
        for (const tc of msg.toolCalls) {
          input.push({ type: "function_call", call_id: tc.id, name: tc.name, arguments: JSON.stringify(tc.args) });
        }
      } else if (msg.text) {
        input.push({ role: "assistant", content: msg.text });
      }
    } else {
      input.push({ type: "function_call_output", call_id: msg.toolCallId, output: msg.result });
    }
  }

  const tools = TOOL_DEFS.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.parameters,
    strict: null,
  }));

  return {
    model: config.model,
    store: false,
    stream: true,
    instructions: SYSTEM,
    input,
    tools,
    tool_choice: "auto",
    text: { verbosity: "low" },
  };
}

async function* parseCodexSSE(response: Response): AsyncGenerator<Record<string, unknown>> {
  if (!response.body) return;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx = buffer.indexOf("\n\n");
      while (idx !== -1) {
        const chunk = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        const data = chunk
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("\n")
          .trim();
        if (data && data !== "[DONE]") yield JSON.parse(data) as Record<string, unknown>;
        idx = buffer.indexOf("\n\n");
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
}

export async function runOpenAIResponsesLoop(
  _client: OpenAI,
  config: Config,
  session: Session,
  history: InternalMsg[],
  accessToken: string,
  signal?: AbortSignal,
) {
  const accountId = extractChatGptAccountId(accessToken);

  while (true) {
    if (signal?.aborted) break;
    process.stdout.write("\n");

    let textOut = "";
    let completedModel = config.model;
    let inputTokens = 0, outputTokens = 0;

    const stopSpinner = startSpinner();
    let spinnerDone = false;
    const ensureStop = () => { if (!spinnerDone) { spinnerDone = true; _stopCurrentSpinner = null; stopSpinner(); } };
    _stopCurrentSpinner = stopSpinner;

    const response = await fetch(`${CHATGPT_BASE_URL}/codex/responses`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "chatgpt-account-id": accountId,
        "originator": "mini-agent",
        "OpenAI-Beta": "responses=experimental",
        "accept": "text/event-stream",
        "content-type": "application/json",
      },
      body: JSON.stringify(buildCodexBody(config, history)),
      signal,
    });

    if (!response.ok) {
      ensureStop();
      const errText = await response.text();
      throw new Error(`${response.status}: ${errText}`);
    }

    const streamedToolCalls: ToolCall[] = [];
    let streamCompleted = false;

    try {
      for await (const event of parseCodexSSE(response)) {
        const type = typeof event.type === "string" ? event.type : "";

        if (type === "response.output_item.done") {
          ensureStop();
          const item = event.item as Record<string, unknown> | undefined;
          if (item?.type === "function_call") {
            const argsStr = (item.arguments as string) || "{}";
            streamedToolCalls.push({
              id: item.call_id as string,
              name: item.name as string,
              args: (() => { try { return JSON.parse(argsStr); } catch { return {}; } })(),
            });
          }
        } else if (type === "response.output_text.delta") {
          ensureStop();
          const delta = (event.delta as string) || "";
          process.stdout.write(delta);
          textOut += delta;
        } else if (type === "response.completed" || type === "response.done" || type === "response.incomplete") {
          ensureStop();
          const r = event.response as Record<string, unknown> | undefined;
          if (r) {
            completedModel = (r.model as string) || config.model;
            const usage = r.usage as Record<string, unknown> | undefined;
            inputTokens = (usage?.input_tokens as number) ?? 0;
            outputTokens = (usage?.output_tokens as number) ?? 0;
          }
          streamCompleted = true;
        } else if (type === "response.failed") {
          ensureStop();
          const r = event.response as Record<string, unknown> | undefined;
          const err = r?.error as Record<string, unknown> | undefined;
          throw new Error((err?.message as string) || "Response failed");
        } else if (type === "error") {
          ensureStop();
          throw new Error((event.message as string) || "Stream error");
        }
      }
    } finally {
      ensureStop();
    }

    if (!streamCompleted) { process.stdout.write("\n"); break; }

    history.push({ role: "assistant", text: textOut, toolCalls: streamedToolCalls });
    session.append("assistant", {
      text: textOut,
      model: completedModel,
      tokens: { input: inputTokens, output: outputTokens },
    });

    if (streamedToolCalls.length === 0) { process.stdout.write("\n"); break; }

    for (const tc of streamedToolCalls) {
      if (signal?.aborted) break;
      printToolCall(tc.name, tc.args);
      session.append("tool_call", { callId: tc.id, name: tc.name, args: tc.args });
      const result = capToolResult(runTool(tc.name, tc.args, config), tc.name);
      printToolResult(result);
      session.append("tool_result", { callId: tc.id, result });
      history.push({ role: "tool_result", toolCallId: tc.id, toolName: tc.name, result });
    }
    process.stdout.write("\n");
  }
}
