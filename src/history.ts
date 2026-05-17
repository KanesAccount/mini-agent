import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { InternalMsg, Config } from "./types.ts";
import { TOOL_DEFS } from "./tools.ts";

export const CONTEXT_WINDOWS: Record<string, number> = {
  "claude-opus-4-7":   1_000_000,
  "claude-opus-4-6":   1_000_000,
  "claude-sonnet-4-6": 1_000_000,
  "claude-haiku-4-5":    200_000,
  "gpt-5.5":             128_000,
  "gpt-5.2":             128_000,
  "gpt-5.2-codex":       128_000,
};

export function estimateTokens(history: InternalMsg[]): number {
  let chars = 0;
  for (const m of history) {
    if (m.role === "user") chars += m.text.length;
    else if (m.role === "assistant") chars += m.text.length + m.toolCalls.reduce((s, t) => s + JSON.stringify(t.args).length, 0);
    else chars += m.result.length;
  }
  return Math.round(chars / 4);
}

export function contextPercent(history: InternalMsg[], model: string): number | null {
  const window = CONTEXT_WINDOWS[model] ?? (model.includes("gemma") ? 128_000 : null);
  if (!window) return null;
  return Math.min(100, Math.round((estimateTokens(history) / window) * 100));
}

export async function compactHistory(
  history: InternalMsg[],
  config: Config,
  clients: { anthropic: Anthropic | null; openai: OpenAI | null; ollama: OpenAI },
): Promise<string> {
  const transcript = history.map((m) => {
    if (m.role === "user") return `User: ${m.text}`;
    if (m.role === "assistant") {
      const tools = m.toolCalls.length ? ` [used: ${m.toolCalls.map((t) => t.name).join(", ")}]` : "";
      return `Assistant:${tools} ${m.text}`;
    }
    return `Tool result (${m.toolName}): ${m.result.slice(0, 300)}`;
  }).join("\n\n");

  const prompt =
    "Summarise the following conversation concisely. Preserve all important context, " +
    "decisions, facts, file paths, and any information needed to continue the conversation.\n\n" +
    transcript;

  if (config.provider === "anthropic" && clients.anthropic) {
    const resp = await clients.anthropic.messages.create({
      model: config.model,
      max_tokens: 2048,
      messages: [{ role: "user", content: prompt }],
    });
    const block = resp.content[0];
    return block.type === "text" ? block.text : "";
  }

  const client = config.provider === "ollama" ? clients.ollama : clients.openai!;
  const resp = await client.chat.completions.create({
    model: config.model,
    messages: [{ role: "user", content: prompt }],
  });
  return resp.choices[0]?.message?.content ?? "";
}

export const ANTHROPIC_TOOLS: Anthropic.Tool[] = TOOL_DEFS.map((t) => ({
  name: t.name,
  description: t.description,
  input_schema: t.parameters as Anthropic.Tool["input_schema"],
}));

export const OPENAI_TOOLS: OpenAI.ChatCompletionTool[] = TOOL_DEFS.map((t) => ({
  type: "function" as const,
  function: { name: t.name, description: t.description, parameters: t.parameters },
}));

export function toAnthropicMessages(history: InternalMsg[]): Anthropic.MessageParam[] {
  const out: Anthropic.MessageParam[] = [];
  let i = 0;
  while (i < history.length) {
    const msg = history[i];
    if (msg.role === "user") {
      out.push({ role: "user", content: msg.text });
      i++;
    } else if (msg.role === "assistant") {
      const content: Array<Anthropic.TextBlockParam | Anthropic.ToolUseBlockParam> = [];
      if (msg.text) content.push({ type: "text", text: msg.text });
      for (const tc of msg.toolCalls) {
        content.push({ type: "tool_use", id: tc.id, name: tc.name, input: tc.args });
      }
      out.push({ role: "assistant", content });
      i++;
    } else {
      // Collect consecutive tool_result messages into one user turn
      const results: Anthropic.ToolResultBlockParam[] = [];
      while (i < history.length && history[i].role === "tool_result") {
        const tr = history[i] as Extract<InternalMsg, { role: "tool_result" }>;
        results.push({ type: "tool_result", tool_use_id: tr.toolCallId, content: tr.result });
        i++;
      }
      out.push({ role: "user", content: results });
    }
  }
  return out;
}

export function toOpenAIMessages(history: InternalMsg[]): OpenAI.ChatCompletionMessageParam[] {
  const out: OpenAI.ChatCompletionMessageParam[] = [];
  for (const msg of history) {
    if (msg.role === "user") {
      out.push({ role: "user", content: msg.text });
    } else if (msg.role === "assistant") {
      const m: OpenAI.ChatCompletionAssistantMessageParam = {
        role: "assistant",
        content: msg.text || null,
      };
      if (msg.toolCalls.length) {
        m.tool_calls = msg.toolCalls.map((tc) => ({
          id: tc.id,
          type: "function" as const,
          function: { name: tc.name, arguments: JSON.stringify(tc.args) },
        }));
      }
      out.push(m);
    } else {
      out.push({ role: "tool", tool_call_id: msg.toolCallId, content: msg.result });
    }
  }
  return out;
}
