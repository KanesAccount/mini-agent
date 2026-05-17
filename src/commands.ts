import * as fs from "fs";
import * as path from "path";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { InternalMsg, Config, Provider, Clients, SessionMeta } from "./types.ts";
import { C } from "./ansi.ts";
import { detectProvider, OLLAMA_BASE_URL, workspaceRoots, expandHomePath } from "./config.ts";
import { saveCredential, fetchOllamaModels } from "./credentials.ts";
import { loginOpenAIOAuth } from "./oauth.ts";
import { Session, parseSessionMeta, loadSessionHistory } from "./session.ts";
import { TOOL_DEFS } from "./tools.ts";
import { estimateTokens, compactHistory } from "./history.ts";
import { arrowPicker, promptSecret } from "./ui.ts";

export async function handleSlash(
  cmd: string,
  history: InternalMsg[],
  config: Config,
  session: Session,
  clients: Clients,
): Promise<boolean> {
  const [name, ...rest] = cmd.trim().split(/\s+/);

  switch (name) {
    case "/help":
      console.log(`
${C.bold}Commands:${C.reset}
  !<command>                  Run a shell command (e.g. ! ls -la)
  /help                       Show this message
  /clear                      Clear conversation history
  /compact                    Summarise history to free up context space
  /tools                      List available tools
  /history                    Show conversation history
  /resume                     Resume a previous session
  /workspace [path]           Add a directory to the workspace (no arg = list)
  /model <name>               Switch model (auto-detects provider by name)
  /login [anthropic|openai]   Save API key(s) to ~/.mini-agent/credentials.json
  /exit                       Quit

${C.bold}Model examples:${C.reset}
  /model claude-opus-4-7     → Anthropic
  /model gpt-5.5             → OpenAI
  /model gemma4:e4b          → Ollama (local)
`);
      return true;

    case "/clear":
      history.length = 0;
      session.append("clear", {});
      console.log(`${C.dim}History cleared.${C.reset}`);
      return true;

    case "/compact": {
      if (history.length === 0) {
        console.log(`${C.dim}Nothing to compact.${C.reset}`);
        return true;
      }
      const beforeTokens = estimateTokens(history);
      console.log(`${C.dim}Compacting ~${beforeTokens.toLocaleString()} tokens…${C.reset}`);
      try {
        const summary = await compactHistory(history, config, clients);
        if (!summary) { console.log(`${C.red}Compact failed: empty summary.${C.reset}`); return true; }
        history.length = 0;
        history.push({ role: "user", text: `[Conversation summary]\n\n${summary}` });
        history.push({ role: "assistant", text: "Understood — I have the summary of our conversation and am ready to continue.", toolCalls: [] });
        const afterTokens = estimateTokens(history);
        session.append("compact", { beforeTokens, afterTokens, summary });
        console.log(`${C.green}✓ Compacted to ~${afterTokens.toLocaleString()} tokens  (was ~${beforeTokens.toLocaleString()})${C.reset}\n`);
      } catch (e) {
        console.log(`${C.red}Compact failed: ${e instanceof Error ? e.message : String(e)}${C.reset}`);
      }
      return true;
    }

    case "/tools":
      console.log(`\n${C.bold}Available tools:${C.reset}`);
      for (const t of TOOL_DEFS) {
        console.log(`  ${C.cyan}${t.name}${C.reset} — ${t.description}`);
      }
      console.log();
      return true;

    case "/history":
      if (history.length === 0) {
        console.log(`${C.dim}No history yet.${C.reset}`);
        return true;
      }
      console.log(`\n${C.bold}History:${C.reset}`);
      for (const m of history) {
        if (m.role === "user") {
          console.log(`  ${C.green}user${C.reset}: ${C.dim}${m.text.slice(0, 120)}${m.text.length > 120 ? "…" : ""}${C.reset}`);
        } else if (m.role === "assistant") {
          const snippet = m.text || (m.toolCalls.length ? `[${m.toolCalls.map((t) => t.name).join(", ")}]` : "");
          console.log(`  ${C.blue}assistant${C.reset}: ${C.dim}${snippet.slice(0, 120)}${snippet.length > 120 ? "…" : ""}${C.reset}`);
        } else {
          console.log(`  ${C.yellow}tool_result${C.reset} (${m.toolName}): ${C.dim}${m.result.slice(0, 80)}…${C.reset}`);
        }
      }
      console.log();
      return true;

    case "/resume": {
      const sessionFiles = fs.readdirSync(config.session_dir)
        .filter((f) => f.endsWith(".jsonl"))
        .sort()
        .reverse()
        .slice(0, 30)
        .map((f) => path.join(config.session_dir, f));

      const metas = sessionFiles.map(parseSessionMeta).filter((m): m is SessionMeta => m !== null);
      if (metas.length === 0) {
        console.log(`${C.dim}No sessions to resume.${C.reset}`);
        return true;
      }

      const maxLabel = Math.max(...metas.map((m) => m.label.length));
      const items = metas.map((m) => ({
        label: `${m.label.padEnd(maxLabel + 2)}${C.dim}${String(m.exchanges).padStart(2)} msg${m.exchanges === 1 ? " " : "s"}  ${m.model ? `[${m.model}]  ` : ""}${m.preview.slice(0, 45)}${m.preview.length > 45 ? "…" : ""}${C.reset}`,
        value: m,
      }));

      const picked = await arrowPicker("Resume session:", items, 0, true);
      if (!picked) { console.log(`${C.dim}Cancelled.${C.reset}\n`); return true; }

      const { history: loaded, model, provider } = loadSessionHistory(picked.filePath);
      history.length = 0;
      for (const msg of loaded) history.push(msg);

      session.append("resume", { from: picked.filePath, messages: loaded.length });

      if (model && provider) {
        const prevModel = config.model;
        config.model = model;
        config.provider = provider;
        if (model !== prevModel) {
          console.log(`${C.yellow}Model switched to ${config.model}  (${config.provider})${C.reset}`);
        }
      }

      const tail = loaded.filter((m) => m.role === "user" || m.role === "assistant");
      if (tail.length > 0) {
        const cols = process.stdout.columns || 80;
        const wrap = (text: string, indent: number) => {
          const width = cols - indent - 2;
          const words = text.split(" ");
          const lines: string[] = [];
          let line = "";
          for (const word of words) {
            if (line.length + word.length + 1 > width && line.length > 0) {
              lines.push(line);
              line = word;
            } else {
              line = line ? `${line} ${word}` : word;
            }
          }
          if (line) lines.push(line);
          return lines.map((l, i) => `${" ".repeat(i === 0 ? 0 : indent)}${l}`).join("\n");
        };

        console.log(`${C.dim}${"─".repeat(cols)}${C.reset}`);
        for (const msg of tail) {
          if (msg.role === "user") {
            const text = wrap(msg.text, 8);
            console.log(`  ${C.dim}you   ${C.reset}${C.dim}${text}${C.reset}`);
          } else {
            const text = msg.text || (msg.toolCalls.length ? `[used ${msg.toolCalls.map((t) => t.name).join(", ")}]` : "…");
            const wrapped = wrap(text.replace(/\n+/g, " "), 8);
            console.log(`  ${C.dim}agent ${C.reset}${C.dim}${wrapped}${C.reset}`);
          }
        }
        console.log(`${C.dim}${"─".repeat(cols)}${C.reset}`);
      }
      console.log();
      return true;
    }

    case "/workspace": {
      if (rest.length === 0) {
        console.log(`\n${C.bold}Workspace roots:${C.reset}`);
        for (const r of workspaceRoots) {
          console.log(`  ${C.dim}${r}${C.reset}`);
        }
        console.log();
        return true;
      }
      const raw = rest.join(" ");
      const dir = path.resolve(expandHomePath(raw));
      if (!fs.existsSync(dir)) {
        console.log(`${C.red}Directory not found: ${dir}${C.reset}`);
        return true;
      }
      if (!fs.statSync(dir).isDirectory()) {
        console.log(`${C.red}Not a directory: ${dir}${C.reset}`);
        return true;
      }
      if (workspaceRoots.includes(dir)) {
        console.log(`${C.dim}Already in workspace: ${dir}${C.reset}`);
        return true;
      }
      workspaceRoots.push(dir);
      session.append("workspace_add", { path: dir });
      console.log(`${C.green}✓ Added to workspace: ${dir}${C.reset}\n`);
      return true;
    }

    case "/model": {
      if (rest.length > 0) {
        config.model = rest[0];
        config.provider = detectProvider(config.model);
        session.append("model_change", { model: config.model, provider: config.provider });
        console.log(`${C.dim}Model → ${config.model}  (${config.provider})${C.reset}`);
        return true;
      }

      const ollamaModels = await fetchOllamaModels();
      const ollamaEntries = ollamaModels.map((name) => ({
        label: `${name.padEnd(21)}ollama     · local`,
        value: name,
        provider: "ollama" as Provider,
      }));

      type ModelEntry = { label: string; value: string; provider: Provider };
      const MODEL_LIST: ModelEntry[] = [
        { label: "claude-opus-4-7      anthropic  · most capable", value: "claude-opus-4-7",   provider: "anthropic" as Provider },
        { label: "claude-sonnet-4-6    anthropic  · balanced",      value: "claude-sonnet-4-6", provider: "anthropic" as Provider },
        { label: "claude-haiku-4-5     anthropic  · fastest",       value: "claude-haiku-4-5",  provider: "anthropic" as Provider },
        { label: "gpt-5.5              openai     · latest",        value: "gpt-5.5",           provider: "openai" as Provider },
        { label: "gpt-5.2              openai     · stable",        value: "gpt-5.2",           provider: "openai" as Provider },
        { label: "gpt-5.2-codex        openai     · coding",        value: "gpt-5.2-codex",     provider: "openai" as Provider },
        ...ollamaEntries,
      ].map((m) => ({
        ...m,
        label: m.value === config.model ? `${m.label}  (current)` : m.label,
      }));

      const currentIdx = MODEL_LIST.findIndex((m) => m.value === config.model);
      const picked = await arrowPicker(
        ollamaModels.length > 0 ? "Select model:" : "Select model:  (start ollama for local models)",
        MODEL_LIST.map((m) => ({ label: m.label, value: m })),
        currentIdx >= 0 ? currentIdx : 0,
        true,
      );
      if (!picked) { console.log(`${C.dim}Cancelled.${C.reset}\n`); return true; }

      config.model = picked.value;
      config.provider = picked.provider;
      session.append("model_change", { model: config.model, provider: config.provider });
      console.log(`${C.dim}Model → ${config.model}  (${config.provider})${C.reset}`);
      return true;
    }

    case "/login": {
      let targetProvider: Provider | null;

      if (rest.length) {
        const p = rest[0];
        if (p !== "anthropic" && p !== "openai") {
          console.log(`${C.red}Unknown provider: ${p}. Use 'anthropic' or 'openai'.${C.reset}`);
          return true;
        }
        targetProvider = p;
      } else {
        targetProvider = await arrowPicker("Select provider to login:", [
          { label: "Anthropic", value: "anthropic" as Provider },
          { label: "OpenAI  (ChatGPT Plus/Pro)", value: "openai" as Provider },
        ]);
      }

      if (!targetProvider) { console.log(`${C.dim}Cancelled.${C.reset}\n`); return true; }

      if (targetProvider === "openai") {
        const method = await arrowPicker("OpenAI sign-in:", [
          { label: "Sign in with ChatGPT Plus/Pro  (opens browser)", value: "oauth" },
          { label: "Enter API key manually", value: "key" },
        ]);
        if (!method) { console.log(`${C.dim}Cancelled.${C.reset}\n`); return true; }

        let apiKey: string;
        let isAccessToken = false;

        if (method === "oauth") {
          try {
            const result = await loginOpenAIOAuth();
            apiKey = result.key;
            isAccessToken = result.isAccessToken;
          } catch (e: unknown) {
            console.log(`${C.red}OAuth failed: ${e instanceof Error ? e.message : String(e)}${C.reset}\n`);
            return true;
          }
        } else {
          apiKey = await promptSecret("Enter OpenAI API key: ");
          if (!apiKey.trim()) { console.log(`${C.dim}Skipped.${C.reset}\n`); return true; }
          apiKey = apiKey.trim();
        }

        saveCredential("openai", apiKey);
        clients.openai = new OpenAI({ apiKey });
        clients.openaiIsAccessToken = isAccessToken;
        clients.openaiRawKey = apiKey;
        console.log(`${C.green}✓ OpenAI key saved.${C.reset}`);
        if (isAccessToken) {
          config.provider = "openai";
          config.model = "gpt-5.5";
          console.log(`${C.dim}Model → gpt-5.5  (ChatGPT subscription tier)${C.reset}`);
        }
      } else {
        console.log(`\n${C.bold}Anthropic API Key${C.reset}`);
        console.log(`${C.dim}Get your key at: https://console.anthropic.com/keys${C.reset}`);
        const key = await promptSecret("Enter Anthropic API key (Enter to skip): ");
        if (!key.trim()) { console.log(`${C.dim}Skipped.${C.reset}\n`); return true; }
        saveCredential("anthropic", key.trim());
        clients.anthropic = new Anthropic({ apiKey: key.trim() });
        console.log(`${C.green}✓ Anthropic key saved.${C.reset}`);
      }

      console.log();
      return true;
    }

    case "/exit":
    case "/quit":
      console.log(`\n${C.dim}Goodbye.${C.reset}\n`);
      process.exit(0);

    default:
      console.log(`${C.red}Unknown command: ${name}${C.reset}  (try /help)`);
      return true;
  }
}
