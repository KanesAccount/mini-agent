import * as fs from "fs";
import * as path from "path";
import { randomUUID } from "crypto";
import type { InternalMsg, Provider, SessionMeta } from "./types.ts";

export class Session {
  readonly filePath: string;

  constructor(sessionDir: string) {
    const ts = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const id = randomUUID().slice(0, 8);
    this.filePath = path.join(sessionDir, `${ts}-${id}.jsonl`);
    this.append("session", { cwd: process.cwd() });
  }

  append(type: string, data: Record<string, unknown> = {}) {
    const record = {
      type,
      id: randomUUID(),
      timestamp: new Date().toISOString(),
      ...data,
    };
    fs.appendFileSync(this.filePath, JSON.stringify(record) + "\n", { mode: 0o600 });
    fs.chmodSync(this.filePath, 0o600);
  }
}

export function parseSessionMeta(filePath: string): SessionMeta | null {
  try {
    const lines = fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean);
    let preview = "";
    let exchanges = 0;
    let model: string | null = null;
    for (const line of lines) {
      try {
        const r = JSON.parse(line) as Record<string, unknown>;
        if (r.type === "user") {
          preview = (r.text as string) || "";
          exchanges++;
        } else if (r.type === "model_change") {
          model = (r.model as string) || null;
        }
      } catch {}
    }
    if (!preview) return null; // skip empty sessions

    // Filename: "2026-05-17T18-30-00-uuid.jsonl" → "2026-05-17 18:30"
    const base = path.basename(filePath, ".jsonl");
    const tIdx = base.indexOf("T");
    const datePart = tIdx > 0 ? base.slice(0, tIdx) : base.slice(0, 10);
    const timePart = tIdx > 0 ? base.slice(tIdx + 1, tIdx + 6).replace("-", ":") : "";
    const label = timePart ? `${datePart} ${timePart}` : datePart;

    return { filePath, label, preview, exchanges, model };
  } catch {
    return null;
  }
}

export function loadSessionHistory(filePath: string): {
  history: InternalMsg[];
  model: string | null;
  provider: Provider | null;
} {
  const history: InternalMsg[] = [];
  const toolCallNames = new Map<string, string>(); // callId → toolName
  let model: string | null = null;
  let provider: Provider | null = null;

  try {
    const lines = fs.readFileSync(filePath, "utf8").split("\n").filter(Boolean);
    for (const line of lines) {
      try {
        const r = JSON.parse(line) as Record<string, unknown>;
        switch (r.type) {
          case "user":
            history.push({ role: "user", text: (r.text as string) || "" });
            break;
          case "assistant":
            history.push({ role: "assistant", text: (r.text as string) || "", toolCalls: [] });
            break;
          case "tool_call": {
            const callId = r.callId as string;
            const name = r.name as string;
            toolCallNames.set(callId, name);
            const last = history[history.length - 1];
            if (last?.role === "assistant") {
              last.toolCalls.push({
                id: callId,
                name,
                args: (r.args as Record<string, unknown>) || {},
              });
            }
            break;
          }
          case "tool_result":
            history.push({
              role: "tool_result",
              toolCallId: r.callId as string,
              toolName: toolCallNames.get(r.callId as string) || "unknown",
              result: (r.result as string) || "",
            });
            break;
          case "clear":
            history.length = 0;
            toolCallNames.clear();
            break;
          case "model_change":
            model = (r.model as string) || null;
            provider = (r.provider as Provider) || null;
            break;
        }
      } catch {}
    }
  } catch {}

  return { history, model, provider };
}
