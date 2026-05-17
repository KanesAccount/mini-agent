import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import type { InternalMsg, Config, Clients } from "./types.ts";
import { C, HR } from "./ansi.ts";
import { contextPercent } from "./history.ts";
import { TOOL_DEFS } from "./tools.ts";
import type { Session } from "./session.ts";

// ─── Spinner (agents-are-thinking WASM effects) ───────────────────────────────
// Terminal animation effects by Zane Chen — github.com/czl9707/agents-are-thinking

type SpinnerEffect = { step(): string; free(): void };
let _spinnerClasses: Array<new () => SpinnerEffect> = [];

export async function initSpinnerEffects() {
  try {
    const scriptDir = path.dirname(new URL(import.meta.url).pathname);
    const pkgDir = path.join(scriptDir, "../node_modules/@zane-chen/agents-are-thinking/pkg");
    const bgMod = await import(path.join(pkgDir, "agents_are_thinking_js_bg.js")) as Record<string, unknown>;
    const wasmBuf = fs.readFileSync(path.join(pkgDir, "agents_are_thinking_js_bg.wasm"));
    const wasmInst = await WebAssembly.instantiate(wasmBuf, { "./agents_are_thinking_js_bg.js": bgMod as WebAssembly.ModuleImports });
    (bgMod.__wbg_set_wasm as (v: unknown) => void)(wasmInst.instance.exports);
    _spinnerClasses = [
      bgMod.BrailleSpin, bgMod.BrailleSpin2, bgMod.BrailleWave, bgMod.BrailleRipple,
      bgMod.BrailleBounce, bgMod.BrailleBreathe, bgMod.BrailleRain, bgMod.BrailleZigzag,
      bgMod.ShadeWave, bgMod.ShadeFire, bgMod.ShadeRipple, bgMod.ShadeBreathe, bgMod.ShadeSeeSaw,
      bgMod.VBlockWave, bgMod.VBlockTide, bgMod.VBlockBreathe, bgMod.VBlockBounce,
      bgMod.BarBounce, bgMod.BarWave, bgMod.BarSeeSaw,
    ] as Array<new () => SpinnerEffect>;
  } catch {
    // WASM unavailable — spinner is a no-op
  }
}

export function startSpinner(): () => void {
  if (_spinnerClasses.length === 0) return () => {};
  const Cls = _spinnerClasses[Math.floor(Math.random() * _spinnerClasses.length)];
  const effect = new Cls();
  const timer = setInterval(() => {
    process.stdout.write(`\r${C.dim}${effect.step()}${C.reset}`);
  }, 100);
  return () => {
    clearInterval(timer);
    process.stdout.write("\r\x1b[2K");
    try { effect.free(); } catch {}
  };
}

// ─── Banner ───────────────────────────────────────────────────────────────────

export function printBanner(config: Config, clients: Clients, session: Session) {
  const pkg = JSON.parse(
    fs.readFileSync(new URL("../package.json", import.meta.url).pathname, "utf8")
  ) as { version: string };

  const shortcutsBar = [
    `ctrl+c ${C.dim}exit${C.reset}`,
    `/ ${C.dim}commands${C.reset}`,
    `! ${C.dim}shell${C.reset}`,
    `/login ${C.dim}save keys${C.reset}`,
    `/help ${C.dim}more${C.reset}`,
  ].join(`  ${C.dim}·${C.reset}  `);

  const providerLine = (name: string, model: string, active: boolean, hasKey: boolean) => {
    const tick = hasKey ? `${C.green}✓${C.reset}` : `${C.dim}✗${C.reset}`;
    const modelStr = active ? `${C.cyan}${model}${C.reset}` : `${C.dim}${model}${C.reset}`;
    const hint = hasKey ? "" : `  ${C.dim}(/login ${name})${C.reset}`;
    return `  ${tick}  ${name.padEnd(10)}${modelStr}${hint}`;
  };

  const toolNames = TOOL_DEFS.map((t) => `${C.dim}${t.name}${C.reset}`).join("  ");
  const sessionShort = session.filePath.replace(os.homedir(), "~");
  const ollamaRunning = clients.ollamaModels.length > 0;
  const ollamaLabel = ollamaRunning
    ? (config.provider === "ollama" ? config.model : clients.ollamaModels[0])
    : "not running";

  console.log();
  console.log(`${C.bold}${C.cyan}mini-agent${C.reset}  ${C.dim}v${pkg.version}${C.reset}`);
  console.log(shortcutsBar);
  console.log();
  console.log(`${C.dim}Ask me anything. I can read, edit, and search code, then run approved local dev commands.${C.reset}`);
  console.log();
  console.log(`${C.bold}[Provider]${C.reset}`);
  console.log(providerLine("anthropic", config.provider === "anthropic" ? config.model : "claude-opus-4-7", config.provider === "anthropic", !!clients.anthropic));
  console.log(providerLine("openai", config.provider === "openai" ? config.model : "gpt-5.5", config.provider === "openai", !!clients.openai));
  console.log(providerLine("ollama", ollamaLabel, config.provider === "ollama", ollamaRunning));
  console.log();
  console.log(`${C.bold}[Tools]${C.reset}`);
  console.log(`  ${toolNames}`);
  console.log();
  console.log(`${C.bold}[Session]${C.reset}`);
  console.log(`  ${C.dim}${sessionShort}${C.reset}`);
  console.log();
  console.log(`${C.dim}Loading animations by Zane Chen · github.com/czl9707/agents-are-thinking${C.reset}`);
  console.log(HR);
  console.log();
}

// ─── Pickers + prompts ────────────────────────────────────────────────────────

// Arrow-key navigable picker used by /login, /model, etc.
// Uses cursor-up sequences (\x1b[nA) for redraws — robust against terminal
// scroll unlike DEC save/restore (\x1b7/\x1b8) whose absolute position drifts.
// When searchable=true, typing filters the list in real time.
export async function arrowPicker<T>(
  heading: string,
  items: Array<{ label: string; value: T }>,
  initialSel = 0,
  searchable = false,
): Promise<T | null> {
  process.stdout.write(`\r\n${C.bold}${heading}${C.reset}\r\n\r\n`);

  if (!process.stdin.isTTY || typeof (process.stdin as any).setRawMode !== "function") {
    process.stdout.write(`  ${items[0].label}\r\n\r\n`);
    return items[0].value;
  }

  const N = items.length;
  let sel = Math.max(0, Math.min(N - 1, initialSel));
  let query = "";
  // Lines written in the last draw(); used to cursor-up to the top on next draw.
  let drawn = 0;

  function filtered() {
    if (!searchable || !query) return items;
    const q = query.toLowerCase();
    return items.filter((item) => item.label.toLowerCase().includes(q));
  }

  function draw() {
    if (drawn > 0) process.stdout.write(`\x1b[${drawn}A\r`);

    const vis = filtered();
    if (sel >= vis.length) sel = Math.max(0, vis.length - 1);

    if (searchable) {
      process.stdout.write("\r\x1b[2K");
      process.stdout.write(`  ${C.dim}/${C.reset} ${query}${C.dim}▌${C.reset}`);
      process.stdout.write("\r\n");
    }
    for (let i = 0; i < N; i++) {
      process.stdout.write("\r\x1b[2K");
      if (i < vis.length) {
        const arrow = i === sel ? `${C.cyan}→${C.reset}` : " ";
        const label = i === sel ? `${C.cyan}${vis[i].label}${C.reset}` : `${C.dim}${vis[i].label}${C.reset}`;
        process.stdout.write(`  ${arrow} ${label}`);
      }
      if (i < N - 1) process.stdout.write("\r\n");
    }

    drawn = searchable ? N : N - 1;
  }

  draw();

  return new Promise((resolve) => {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");

    const finish = (picked: boolean) => {
      const vis = filtered();
      if (drawn > 0) process.stdout.write(`\x1b[${drawn}A\r`);
      if (searchable) process.stdout.write("\r\x1b[2K\r\n");
      process.stdout.write("\r\x1b[2K");
      if (picked && vis.length > 0) {
        process.stdout.write(`  ${C.cyan}✓ ${vis[sel].label}${C.reset}`);
      }
      process.stdout.write("\x1b[0J"); // erase from cursor to end of screen
      process.stdout.write(picked ? "\r\n\r\n" : "\r\n");
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    };

    const onData = (chunk: string) => {
      if (chunk === "\x1b[A") {
        sel = Math.max(0, sel - 1); draw();
      } else if (chunk === "\x1b[B") {
        sel = Math.min(filtered().length - 1, sel + 1); draw();
      } else if (chunk === "\r" || chunk === "\n") {
        const vis = filtered();
        if (vis.length === 0) return;
        finish(true); resolve(vis[sel].value);
      } else if (chunk === "\x03" || chunk === "\x04" || chunk === "\x1b") {
        finish(false); resolve(null);
      } else if (searchable && (chunk === "\x7f" || chunk === "\b")) {
        if (query.length > 0) { query = query.slice(0, -1); sel = 0; draw(); }
      } else if (searchable && chunk >= " ") {
        query += chunk; sel = 0; draw();
      }
    };

    process.stdin.on("data", onData);
  });
}

// Reads a line from stdin in raw mode without echoing characters (for API keys).
export function promptSecret(question: string): Promise<string> {
  return new Promise((resolve) => {
    process.stdout.write(question);
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    let buf = "";
    const onData = (ch: string) => {
      if (ch === "\r" || ch === "\n") {
        process.stdin.setRawMode(false);
        process.stdin.removeListener("data", onData);
        process.stdin.pause();
        process.stdout.write("\n");
        resolve(buf.trim());
      } else if (ch === "\x03") {
        process.exit(0);
      } else if (ch === "\x7f" || ch === "\b") {
        if (buf.length > 0) { buf = buf.slice(0, -1); process.stdout.write("\b \b"); }
      } else if (ch >= " ") {
        buf += ch; // intentionally no echo
      }
    };
    process.stdin.on("data", onData);
  });
}

// ─── Main input prompt ────────────────────────────────────────────────────────

export const SLASH_COMMANDS = [
  { name: "help",    desc: "Show this message" },
  { name: "clear",   desc: "Clear conversation history" },
  { name: "compact", desc: "Summarise history to free context" },
  { name: "tools",   desc: "List available tools" },
  { name: "history", desc: "Show conversation history" },
  { name: "resume",    desc: "Resume a previous session" },
  { name: "workspace", desc: "Add a directory to the workspace" },
  { name: "model",     desc: "Switch model  (e.g. /model gpt-5.5)" },
  { name: "login",   desc: "Save API key(s)" },
  { name: "exit",    desc: "Quit" },
];

const PROMPT_VIS = 2; // visible chars in "> " or "! " (both 2 chars)
const CMD_COL = Math.max(...SLASH_COMMANDS.map((c) => c.name.length)) + 2;

export function printInputSeparator(history?: InternalMsg[], model?: string) {
  const cols = process.stdout.columns || 80;
  const pct = history && model ? contextPercent(history, model) : null;
  if (pct !== null && pct >= 10) {
    const color = pct >= 80 ? C.red : pct >= 50 ? C.yellow : C.dim;
    const label = ` ${pct}% context `;
    const line = "─".repeat(Math.max(0, Math.floor((cols - label.length) / 2)));
    process.stdout.write(`\n${C.dim}${line}${C.reset}${color}${label}${C.reset}${C.dim}${line}${C.reset}\n`);
  } else {
    process.stdout.write(`\n${C.dim}${"─".repeat(cols)}${C.reset}\n`);
  }
}

export async function readUserInput(history?: InternalMsg[], model?: string): Promise<string> {
  printInputSeparator(history, model);
  process.stdout.write(`${C.green}>${C.reset} `);

  // When stdin is not a TTY (piped / scripted), setRawMode is unavailable —
  // read one line directly from the stream and exit on EOF.
  if (!process.stdin.isTTY || typeof (process.stdin as any).setRawMode !== "function") {
    return new Promise((resolve) => {
      process.stdin.resume();
      process.stdin.setEncoding("utf8");
      let buf = "";
      const onData = (chunk: string) => {
        buf += chunk;
        const nl = buf.indexOf("\n");
        if (nl !== -1) {
          process.stdin.removeListener("data", onData);
          process.stdin.removeListener("end", onEnd);
          process.stdin.pause();
          resolve(buf.slice(0, nl).trim());
        }
      };
      const onEnd = () => {
        process.stdin.removeListener("data", onData);
        if (buf.trim()) { resolve(buf.trim()); return; }
        console.log(`\n${C.dim}Goodbye.${C.reset}\n`);
        process.exit(0);
      };
      process.stdin.on("data", onData);
      process.stdin.once("end", onEnd);
    });
  }

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  let buf = "";
  let shellMode = false;
  let pickerLines = 0;
  let pickerSel = 0;
  let pickerNavigated = false;
  const userMsgs = history
    ? history.filter((m): m is { role: "user"; text: string } => m.role === "user").map((m) => m.text)
    : [];
  let historyIdx = -1;
  let savedBuf = "";

  function getMatches() {
    if (!buf.startsWith("/")) return [];
    const q = buf.slice(1).toLowerCase();
    return SLASH_COMMANDS.filter((c) => c.name.startsWith(q));
  }

  function clearPicker() {
    if (pickerLines === 0) return;
    for (let i = 0; i < pickerLines; i++) {
      process.stdout.write("\x1b[1B\r\x1b[2K");
    }
    process.stdout.write(`\x1b[${pickerLines}A`);
    process.stdout.write(`\r\x1b[${PROMPT_VIS + buf.length}C`);
    pickerLines = 0;
  }

  function drawPicker() {
    const matches = getMatches();
    pickerLines = matches.length;
    if (matches.length === 0) return;
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const sel = i === pickerSel;
      process.stdout.write("\n\r\x1b[2K");
      const arrow = sel ? `${C.cyan}→${C.reset}` : " ";
      const name  = sel ? `${C.cyan}/${m.name}${C.reset}` : `${C.dim}/${m.name}${C.reset}`;
      const pad   = " ".repeat(Math.max(0, CMD_COL - m.name.length - 1));
      process.stdout.write(`  ${arrow}  ${name}${pad}  ${C.dim}${m.desc}${C.reset}`);
    }
    process.stdout.write(`\x1b[${matches.length}A`);
    process.stdout.write(`\r\x1b[${PROMPT_VIS + buf.length}C`);
  }

  function redrawInput() {
    const prompt = shellMode ? `${C.yellow}!${C.reset}` : `${C.green}>${C.reset}`;
    process.stdout.write(`\r\x1b[2K${prompt} ${buf}`);
  }

  return new Promise((resolve) => {
    const cleanup = () => {
      process.stdin.removeListener("data", onData);
      process.stdin.setRawMode(false);
      process.stdin.pause();
    };

    function onData(chunk: string) {
      let i = 0;
      while (i < chunk.length) {
        if (chunk[i] === "\x1b" && chunk[i + 1] === "[") {
          const arrow = chunk[i + 2];
          i += 3;
          if (buf.startsWith("/")) {
            const matches = getMatches();
            if (matches.length === 0) continue;
            clearPicker();
            if (arrow === "A") pickerSel = Math.max(0, pickerSel - 1);
            if (arrow === "B") pickerSel = Math.min(matches.length - 1, pickerSel + 1);
            pickerNavigated = true;
            drawPicker();
          } else if (userMsgs.length > 0 && (arrow === "A" || arrow === "B")) {
            if (arrow === "A") {
              // Up: go to older message
              if (historyIdx === -1) savedBuf = buf;
              historyIdx = Math.min(historyIdx + 1, userMsgs.length - 1);
              buf = userMsgs[userMsgs.length - 1 - historyIdx];
            } else {
              // Down: go to newer message or restore saved buf
              if (historyIdx <= 0) {
                historyIdx = -1;
                buf = savedBuf;
              } else {
                historyIdx--;
                buf = userMsgs[userMsgs.length - 1 - historyIdx];
              }
            }
            redrawInput();
          }
          continue;
        }

        const ch = chunk[i++];

        if (ch === "\r" || ch === "\n") {
          const matches = getMatches();
          if (buf.startsWith("/") && matches.length > 0) {
            if (pickerNavigated || matches.length === 1) {
              buf = `/${matches[pickerSel].name}`;
            }
          }
          clearPicker();
          process.stdout.write("\n");
          cleanup();
          resolve(shellMode ? "!" + buf : buf);
          return;
        }

        if (ch === "\x03" || ch === "\x04") { // Ctrl+C / Ctrl+D
          clearPicker();
          process.stdout.write("\n");
          cleanup();
          process.exit(0);
        }

        if (ch === "\x7f" || ch === "\b") {
          if (buf.length > 0) {
            clearPicker();
            buf = buf.slice(0, -1);
            process.stdout.write("\b \b");
            pickerSel = 0; pickerNavigated = false;
            historyIdx = -1; savedBuf = "";
            drawPicker();
          } else if (shellMode) {
            shellMode = false;
            process.stdout.write(`\r\x1b[2K${C.green}>${C.reset} `);
          }
          continue;
        }

        if (ch === "\t") {
          const matches = getMatches();
          if (buf.startsWith("/") && matches.length > 0) {
            clearPicker();
            const completed = `/${matches[pickerSel].name}`;
            process.stdout.write("\b \b".repeat(buf.length));
            buf = completed;
            process.stdout.write(buf);
            pickerSel = 0; pickerNavigated = false;
            drawPicker();
          }
          continue;
        }

        if (ch === "!" && buf.length === 0 && !shellMode) {
          shellMode = true;
          process.stdout.write(`\r\x1b[2K${C.yellow}!${C.reset} `);
        } else if (ch >= " ") {
          clearPicker();
          buf += ch;
          process.stdout.write(ch);
          pickerSel = 0; pickerNavigated = false;
          historyIdx = -1; savedBuf = "";
          drawPicker();
        }
      }
    }

    process.stdin.on("data", onData);
  });
}
