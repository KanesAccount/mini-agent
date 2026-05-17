# mini-agent

A lightweight terminal AI assistant built with Bun and TypeScript. It supports Anthropic, OpenAI, and local Ollama models, streams responses, can call local tools, and stores session history locally.

## Features

- Interactive terminal chat UI with arrow-key command picker and searchable model selector
- Anthropic, OpenAI, and Ollama (local) provider support
- OpenAI ChatGPT OAuth login or manual API key login
- Streaming model responses with animated loading states
- Slash commands for model switching, login, history, tools, and more
- `!command` shell passthrough directly from the prompt
- Local tools:
  - read files in the launch directory
  - list directories in the launch directory
  - search text with `grep` in the launch directory
  - write and edit text files in the launch directory
  - run approved local development commands for inspection, testing, linting, typechecking, and building
  - save notes to `~/.mini-agent/notes/`
- JSONL session logs in `~/.mini-agent/sessions/`

## Requirements

- [Bun](https://bun.sh)
- An Anthropic API key and/or OpenAI credentials, and/or [Ollama](https://ollama.com) running locally

## Install

```bash
bun install
```

## Run

```bash
bun start
```

or:

```bash
bun run index.ts
```

## Global command

Install `ma` as a global command so you can launch mini-agent from anywhere:

```bash
bun link
```

Then make sure `~/.bun/bin` is on your PATH.

**fish:**
```bash
echo 'fish_add_path ~/.bun/bin' >> ~/.config/fish/config.fish
```

**zsh / bash:**
```bash
echo 'export PATH="$HOME/.bun/bin:$PATH"' >> ~/.zshrc  # or ~/.bashrc
```

Open a new terminal and run:

```bash
ma
```

## Configuration

On first run, mini-agent creates local files under `~/.mini-agent/`:

- `config.json` — selected provider, model, and storage directories
- `credentials.json` — saved API keys or OAuth access tokens
- `sessions/` — JSONL session transcripts
- `notes/` — notes saved by the assistant

Environment variables are also supported and take priority over saved credentials:

```bash
ANTHROPIC_API_KEY=... bun start
OPENAI_API_KEY=... bun start
```

## Login

Inside the app, run:

```text
/login
```

You can choose Anthropic or OpenAI. For OpenAI, you can either sign in with ChatGPT in the browser or enter an API key manually.

## Slash commands

```text
/help                       Show help
/clear                      Clear conversation history
/tools                      List available tools
/history                    Show conversation history
/resume                     Resume a previous session
/model <name>               Switch model
/login [anthropic|openai]   Save credentials
/exit                       Quit
```

Examples:

```text
/model claude-opus-4-7     → Anthropic
/model gpt-5.5             → OpenAI
/model gemma4:e4b          → Ollama (local)
```

## File references

Prefix any file path in the launch directory with `@` to inject its contents into the prompt:

```text
can you summarise @./docs/report.txt?
what's wrong with @./src/index.ts?
```

File reads are sandboxed to the directory where you started mini-agent. `@` references can also read mini-agent's private large-result files under `~/.mini-agent/tmp/`.

This is especially useful with large tool results. When a tool returns more than 20,000 characters, mini-agent automatically:

1. Saves the full output to `~/.mini-agent/tmp/<tool>-<timestamp>.txt`
2. Prints the path and an `@` hint in the terminal
3. Sends the model a truncated result with a note to inform you

You can then pull in the full output for a follow-up:

```text
> summarise the full result @~/.mini-agent/tmp/read_file-1234567890.txt
```

## Approved commands

The assistant can autonomously run a small set of local development commands without invoking a shell. These commands run from the launch directory with a minimal environment.

Allowed command families include:

- file/code inspection: `pwd`, `ls`, `find`, `rg`, `grep`, `sed`, `cat`, `wc`, `head`, `tail`
- git inspection: `git status`, `git diff`, `git log`, `git show`, `git blame`
- local checks: `bun test`, `bun run test`, `bun run build`, `bun run lint`, `bun run typecheck`, `bunx tsc --noEmit`, and equivalent `npm`/`pnpm`/`yarn run` scripts

The assistant can edit workspace files through dedicated sandboxed `write_file` and `edit_file` tools. Mutating shell features, network commands, installers, publishing, git mutation, and destructive filesystem operations are not available to the assistant through shell tools. You can still run your own unrestricted commands with the `!command` prompt shortcut.

## Sessions

Conversations are saved as JSONL files in `~/.mini-agent/sessions/`. Use `/resume` to pick up where you left off — the picker shows each session's timestamp, model, message count, and last message. Selecting a session restores the full conversation history and switches back to the model that was active at the time.

## Adding models

### Anthropic and OpenAI

Add entries to `MODEL_LIST` inside the `/model` handler in `src/commands.ts`:

```ts
{ label: "claude-opus-4-7      anthropic  · most capable", value: "claude-opus-4-7",   provider: "anthropic" as Provider },
{ label: "gpt-5.5              openai     · latest",        value: "gpt-5.5",           provider: "openai" as Provider },
```

`value` is the exact model ID sent to the API. `provider` determines which client and loop is used — `"anthropic"` uses the Anthropic SDK, `"openai"` uses the OpenAI SDK against `api.openai.com`.

### Ollama (local models)

Install [Ollama](https://ollama.com), pull a model, and start the server:

```bash
ollama pull gemma4:e4b
ollama serve
```

mini-agent queries `localhost:11434/api/tags` when you open `/model` and lists every installed model automatically — no code changes needed. Select one with the arrow keys and it will persist as your active provider.

Ollama exposes an OpenAI-compatible API, so any model that supports chat completions (and optionally tool calls) will work. Models that support tool use will be able to call mini-agent's built-in tools (read files, run approved local development commands, etc.) the same way cloud models do.

### New provider

To wire in a completely new provider (e.g. a different local inference server or a cloud API with an OpenAI-compatible endpoint):

1. Add the provider name to the `Provider` type in `src/types.ts`:
   ```ts
   type Provider = "anthropic" | "openai" | "ollama" | "myprovider";
   ```
2. Create an `OpenAI` client pointed at the new base URL (Ollama's client is a good template) and add it to the `Clients` interface in `src/types.ts`.
3. Add a dispatch branch in `main()` in `index.ts` alongside the existing `anthropic` / `ollama` cases.
4. Add entries to `MODEL_LIST` in the `/model` handler in `src/commands.ts` with `provider: "myprovider"`.

If the API is not OpenAI-compatible you will need a new loop function in `src/loops.ts` modelled on `runAnthropicLoop` or `runOpenAILoop`.

## Project structure

```
index.ts              Entry point — main() loop only
src/
  types.ts            Shared types (Provider, InternalMsg, Config, Clients, …)
  ansi.ts             ANSI colour codes (C) and HR separator
  config.ts           Config load/save, path-safety utilities, constants
  credentials.ts      API key load/save, fetchOllamaModels
  oauth.ts            OpenAI ChatGPT PKCE OAuth flow
  session.ts          Session JSONL append, parseSessionMeta, loadSessionHistory
  tools.ts            Tool implementations, schemas, capToolResult, expandAtRefs
  history.ts          Token estimation, /compact, message converters for each API
  ui.ts               Spinner, arrowPicker, readUserInput, printBanner
  loops.ts            runAnthropicLoop, runOpenAILoop, runOpenAIResponsesLoop
  commands.ts         /slash command handlers (handleSlash)
```

## Development

Run with hot reload:

```bash
bun dev
```

TypeScript is configured in `tsconfig.json`; this project uses Bun's native TypeScript support.
