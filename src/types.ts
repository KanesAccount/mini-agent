import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";

export type Provider = "anthropic" | "openai" | "ollama";

export type ToolCall = { id: string; name: string; args: Record<string, unknown> };

// Provider-neutral message store — converted to API format on each call.
export type InternalMsg =
  | { role: "user"; text: string }
  | { role: "assistant"; text: string; toolCalls: ToolCall[] }
  | { role: "tool_result"; toolCallId: string; toolName: string; result: string };

export interface Config {
  model: string;
  provider: Provider;
  session_dir: string;
  notes_dir: string;
}

export interface Credentials {
  anthropic_api_key?: string;
  openai_api_key?: string;
}

export interface SessionMeta {
  filePath: string;
  label: string;
  preview: string;
  exchanges: number;
  model: string | null;
}

export interface Clients {
  anthropic: Anthropic | null;
  openai: OpenAI | null;
  openaiIsAccessToken: boolean;
  openaiRawKey: string;
  ollama: OpenAI;
  ollamaModels: string[];
}
