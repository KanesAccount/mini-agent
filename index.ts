#!/usr/bin/env bun
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import { execSync } from "child_process";
import { loadConfig, ensureDirs, OLLAMA_BASE_URL } from "./src/config.ts";
import { loadCredentials, fetchOllamaModels } from "./src/credentials.ts";
import { Session } from "./src/session.ts";
import { initSpinnerEffects, printBanner, readUserInput } from "./src/ui.ts";
import { expandAtRefs } from "./src/tools.ts";
import { runAnthropicLoop, runOpenAILoop, runOpenAIResponsesLoop, cancelCurrentSpinner } from "./src/loops.ts";
import { handleSlash } from "./src/commands.ts";
import { C } from "./src/ansi.ts";
import type { InternalMsg, Clients } from "./src/types.ts";

async function main() {
  const config = loadConfig();
  ensureDirs(config);
  await initSpinnerEffects();

  // Env vars take priority; credentials file fills in what's missing.
  const creds = loadCredentials();
  const anthropicKey = process.env.ANTHROPIC_API_KEY ?? creds.anthropic_api_key;
  const openaiKey = process.env.OPENAI_API_KEY ?? creds.openai_api_key;

  const ollamaModels = await fetchOllamaModels();

  // Shared mutable clients — /login can replace them mid-session.
  // openaiIsAccessToken tracks whether the saved key is a ChatGPT OAuth access_token
  // (vs an sk-* API key), so we can route to the correct API endpoint.
  const clients: Clients = {
    anthropic: anthropicKey ? new Anthropic({ apiKey: anthropicKey }) : null,
    openai: openaiKey ? new OpenAI({ apiKey: openaiKey }) : null,
    openaiIsAccessToken: !!(openaiKey && !openaiKey.startsWith("sk-")),
    openaiRawKey: openaiKey ?? "",
    ollama: new OpenAI({ baseURL: OLLAMA_BASE_URL, apiKey: "ollama" }),
    ollamaModels,
  };

  // Default to OpenAI provider when only an OpenAI key is present.
  if (!clients.anthropic && clients.openai && config.provider === "anthropic") {
    config.provider = "openai";
    config.model = "gpt-5.5";
  }

  const session = new Session(config.session_dir);
  const history: InternalMsg[] = [];

  printBanner(config, clients, session);

  while (true) {
    const input = await readUserInput(history, config.model);
    const trimmed = input.trim();
    if (!trimmed) continue;

    if (trimmed.startsWith("/")) {
      await handleSlash(trimmed, history, config, session, clients);
      continue;
    }

    if (trimmed.startsWith("!")) {
      const cmd = trimmed.slice(1).trim();
      if (cmd) {
        try {
          execSync(cmd, { stdio: "inherit", shell: process.env.SHELL || "/bin/sh" });
        } catch (e: unknown) {
          const code = (e as { status?: number }).status;
          if (code !== undefined) process.stderr.write(`${C.dim}exit ${code}${C.reset}\n`);
        }
      }
      continue;
    }

    const userText = expandAtRefs(trimmed);
    session.append("user", { text: userText });
    history.push({ role: "user", text: userText });

    const ac = new AbortController();
    const onSigint = () => {
      ac.abort();
      cancelCurrentSpinner();
      process.stdout.write(`\r\x1b[2K\n${C.dim}Cancelled.${C.reset}\n`);
    };
    process.on("SIGINT", onSigint);

    try {
      if (config.provider === "anthropic") {
        if (!clients.anthropic) { console.error(`\n${C.red}No Anthropic key — run /login anthropic.${C.reset}\n`); history.pop(); continue; }
        await runAnthropicLoop(clients.anthropic, config, session, history, ac.signal);
      } else if (config.provider === "ollama") {
        await runOpenAILoop(clients.ollama, config, session, history, ac.signal);
      } else {
        if (!clients.openai) { console.error(`\n${C.red}No OpenAI key — run /login openai.${C.reset}\n`); history.pop(); continue; }
        if (clients.openaiIsAccessToken) {
          await runOpenAIResponsesLoop(clients.openai, config, session, history, clients.openaiRawKey, ac.signal);
        } else {
          await runOpenAILoop(clients.openai, config, session, history, ac.signal);
        }
      }
    } catch (e: unknown) {
      if (!ac.signal.aborted) {
        const msg = e instanceof Error ? e.message : String(e);
        console.error(`\n${C.red}Error: ${msg}${C.reset}\n`);
      }
      while (history.length && history[history.length - 1].role !== "user") history.pop();
      history.pop();
    } finally {
      process.off("SIGINT", onSigint);
    }
  }
}

main();
