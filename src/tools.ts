import * as fs from "fs";
import * as path from "path";
import { spawnSync } from "child_process";
import type { Config } from "./types.ts";
import { C } from "./ansi.ts";
import {
  WORKSPACE_ROOT,
  MINI_AGENT_TMP,
  workspaceRoots,
  expandHomePath,
  resolveExistingInside,
  resolveExistingInsideAny,
  resolveNewFileInside,
  ensureWorkspaceParent,
} from "./config.ts";

export const TOOL_RESULT_MAX = 20_000;

export function capToolResult(result: string, toolName: string): string {
  if (result.length <= TOOL_RESULT_MAX) return result;

  fs.mkdirSync(MINI_AGENT_TMP, { recursive: true, mode: 0o700 });
  fs.chmodSync(MINI_AGENT_TMP, 0o700);
  const tmpFile = path.join(MINI_AGENT_TMP, `${toolName}-${Date.now()}.txt`);
  fs.writeFileSync(tmpFile, result, { encoding: "utf8", mode: 0o600 });
  fs.chmodSync(tmpFile, 0o600);

  process.stdout.write(
    `\n${C.yellow}Large result (${result.length.toLocaleString()} chars) — full output saved to:${C.reset}\n` +
    `${C.dim}  ${tmpFile}${C.reset}\n` +
    `${C.dim}  Reference it with @${tmpFile}${C.reset}\n`,
  );

  const truncated = result.slice(0, TOOL_RESULT_MAX);
  return (
    truncated +
    `\n\n[Truncated: ${result.length.toLocaleString()} chars total. ` +
    `Full output saved to ${tmpFile}. ` +
    `Tell the user it was truncated and they can review or reference it with @${tmpFile}]`
  );
}

export function expandAtRefs(input: string): string {
  return input.replace(/@(\S+)/g, (match, filePath) => {
    try {
      const resolved = resolveExistingInsideAny([...workspaceRoots, MINI_AGENT_TMP], filePath);
      const content = fs.readFileSync(resolved, "utf8");
      return `\n[File: ${resolved}]\n${content}\n`;
    } catch {
      return match;
    }
  });
}

function parseCommand(command: string): string[] {
  const args: string[] = [];
  let cur = "";
  let quote: "'" | "\"" | null = null;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (quote === "\"" && ch === "\\" && i + 1 < command.length) {
        cur += command[++i];
      } else {
        cur += ch;
      }
      continue;
    }

    if (ch === "'" || ch === "\"") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        args.push(cur);
        cur = "";
      }
    } else if ("|&;<>`".includes(ch)) {
      throw new Error(`Unsupported shell syntax: ${ch}`);
    } else if (ch === "\\" && i + 1 < command.length) {
      cur += command[++i];
    } else {
      cur += ch;
    }
  }

  if (quote) throw new Error("Unclosed quote in command.");
  if (cur) args.push(cur);
  return args;
}

function argPathInsideWorkspace(arg: string): boolean {
  if (arg.startsWith("-")) return true;
  try {
    if (!arg.startsWith(".") && !arg.startsWith("/") && !arg.startsWith("~")) return true;
    resolveExistingInside(WORKSPACE_ROOT, arg);
    return true;
  } catch {
    return false;
  }
}

function isAllowedDevCommand(cmd: string, args: string[]): boolean {
  const first = args[0] ?? "";
  const second = args[1] ?? "";

  if (["pwd", "ls", "rg", "grep", "cat", "wc", "head", "tail"].includes(cmd)) {
    return args.every(argPathInsideWorkspace);
  }

  if (cmd === "sed") {
    return !args.some((arg) => arg === "-i" || arg.startsWith("-i")) && args.every(argPathInsideWorkspace);
  }

  if (cmd === "find") {
    const mutatingFlags = new Set(["-delete", "-exec", "-execdir", "-ok", "-okdir"]);
    return !args.some((arg) => mutatingFlags.has(arg)) && args.every(argPathInsideWorkspace);
  }

  if (cmd === "git") {
    return ["status", "diff", "log", "show", "blame"].includes(first);
  }

  if (cmd === "bun") {
    return (
      first === "test" ||
      (first === "run" && ["test", "build", "lint", "typecheck"].includes(second))
    );
  }

  if (cmd === "bunx") {
    return first === "tsc" && args.includes("--noEmit");
  }

  if (["npm", "pnpm", "yarn"].includes(cmd)) {
    return first === "run" && ["test", "build", "lint", "typecheck"].includes(second);
  }

  return false;
}

function runApprovedCommand(command: string): string {
  const argv = parseCommand(command);
  if (argv.length === 0) return "Error: empty command.";
  const [cmd, ...args] = argv;
  if (!isAllowedDevCommand(cmd, args)) {
    return `Error: command not approved for autonomous execution: ${cmd}${args.length ? " " + args.join(" ") : ""}`;
  }

  const result = spawnSync(cmd, args, {
    cwd: WORKSPACE_ROOT,
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 30_000,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? "",
      FORCE_COLOR: "0",
      NO_COLOR: "1",
    },
  });

  if (result.error) throw result.error;

  const stdout = result.stdout || "";
  const stderr = result.stderr || "";
  const output = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n");
  if (result.status && result.status !== 0) {
    return output ? `${output}\n(exit ${result.status})` : `(exit ${result.status})`;
  }
  return output || "(no output)";
}

function stringArg(args: Record<string, unknown>, key: string): string | null {
  const value = args[key];
  return typeof value === "string" ? value : null;
}

export function runTool(name: string, args: Record<string, unknown>, config: Config): string {
  try {
    switch (name) {
      case "read_file": {
        const filePath = stringArg(args, "path");
        if (!filePath) return "Error: missing required argument 'path'";
        return fs.readFileSync(resolveExistingInsideAny(workspaceRoots, filePath), "utf8");
      }

      case "list_files": {
        const dirPath = resolveExistingInsideAny(workspaceRoots, stringArg(args, "path") ?? ".");
        const entries = fs.readdirSync(dirPath, { withFileTypes: true });
        return entries.map((e) => `${e.isDirectory() ? "d" : "f"}  ${e.name}`).join("\n") || "(empty)";
      }

      case "search_text": {
        const pattern = stringArg(args, "pattern");
        if (!pattern) return "Error: missing required argument 'pattern'";
        const searchPath = resolveExistingInsideAny(workspaceRoots, stringArg(args, "path") ?? ".");
        const result = spawnSync("grep", [
          "-rn",
          "--exclude-dir=node_modules",
          "--exclude-dir=.git",
          "--exclude-dir=dist",
          "--exclude-dir=.angular",
          "--exclude-dir=.next",
          "--",
          pattern,
          searchPath,
        ], {
          cwd: WORKSPACE_ROOT,
          encoding: "utf8",
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15_000,
        });
        if (result.error) throw result.error;
        if (result.status === 1) return "(no matches)";
        if (result.status && result.status !== 0) return result.stderr || `(exit ${result.status})`;
        return result.stdout || "(no matches)";
      }

      case "run_shell": {
        const command = stringArg(args, "command");
        if (!command) return "Error: missing required argument 'command'";
        return runApprovedCommand(command);
      }

      case "write_file": {
        const filePath = stringArg(args, "path");
        const content = stringArg(args, "content");
        if (!filePath) return "Error: missing required argument 'path'";
        if (content === null) return "Error: missing required argument 'content'";
        const candidate = path.resolve(expandHomePath(filePath));
        const resolved = fs.existsSync(candidate)
          ? resolveExistingInsideAny(workspaceRoots, filePath)
          : resolveNewFileInside(WORKSPACE_ROOT, filePath); // new files only in launch dir
        ensureWorkspaceParent(resolved);
        fs.writeFileSync(resolved, content, "utf8");
        return `Wrote ${content.length.toLocaleString()} chars to ${resolved}`;
      }

      case "edit_file": {
        const filePath = stringArg(args, "path");
        const oldText = stringArg(args, "old_text");
        const newText = stringArg(args, "new_text");
        const replaceAll = args.replace_all === true;
        if (!filePath) return "Error: missing required argument 'path'";
        if (oldText === null) return "Error: missing required argument 'old_text'";
        if (newText === null) return "Error: missing required argument 'new_text'";
        if (oldText.length === 0) return "Error: 'old_text' must not be empty";

        const resolved = resolveExistingInsideAny(workspaceRoots, filePath);
        const before = fs.readFileSync(resolved, "utf8");
        const matches = before.split(oldText).length - 1;
        if (matches === 0) return "Error: old_text not found.";
        if (!replaceAll && matches > 1) {
          return `Error: old_text matched ${matches} times. Set replace_all to true or provide a more specific old_text.`;
        }

        const after = replaceAll ? before.split(oldText).join(newText) : before.replace(oldText, newText);
        fs.writeFileSync(resolved, after, "utf8");
        return `Edited ${resolved}: replaced ${replaceAll ? matches : 1} occurrence${(replaceAll ? matches : 1) === 1 ? "" : "s"}.`;
      }

      case "save_note": {
        const filename = stringArg(args, "filename");
        const content = stringArg(args, "content");
        if (!filename) return "Error: missing required argument 'filename'";
        if (content === null) return "Error: missing required argument 'content'";
        const notePath = resolveNewFileInside(config.notes_dir, filename);
        fs.mkdirSync(path.dirname(notePath), { recursive: true, mode: 0o700 });
        fs.writeFileSync(notePath, content, { encoding: "utf8", mode: 0o600 });
        fs.chmodSync(notePath, 0o600);
        return `Saved to ${notePath}`;
      }

      default:
        return `Unknown tool: ${name}`;
    }
  } catch (e: unknown) {
    const msg = e instanceof Error ? (e.message || "unknown error") : String(e);
    return `Error: ${msg}`;
  }
}

export const TOOL_DEFS: Array<{ name: string; description: string; parameters: Record<string, unknown> }> = [
  {
    name: "read_file",
    description: "Read the contents of a file at the given path.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "File path" } },
      required: ["path"],
    },
  },
  {
    name: "list_files",
    description: "List files and directories at a path.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory to list (default: current directory)" },
      },
      required: [],
    },
  },
  {
    name: "search_text",
    description: "Search for a pattern in files using grep.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string", description: "Search pattern (regex)" },
        path: { type: "string", description: "Directory or file to search (default: .)" },
      },
      required: ["pattern"],
    },
  },
  {
    name: "run_shell",
    description: "Run an approved local development command for inspection, testing, typechecking, linting, or building. Commands run without a shell in the launch directory.",
    parameters: {
      type: "object",
      properties: { command: { type: "string", description: "Approved command to run" } },
      required: ["command"],
    },
  },
  {
    name: "write_file",
    description: "Create or overwrite a UTF-8 text file inside the launch directory.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path" },
        content: { type: "string", description: "Full file content to write" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "edit_file",
    description: "Edit an existing UTF-8 text file inside the launch directory by replacing exact text.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative file path" },
        old_text: { type: "string", description: "Exact text to replace" },
        new_text: { type: "string", description: "Replacement text" },
        replace_all: { type: "boolean", description: "Replace every occurrence instead of requiring one exact match" },
      },
      required: ["path", "old_text", "new_text"],
    },
  },
  {
    name: "save_note",
    description: "Save text to a named file in ~/.mini-agent/notes/.",
    parameters: {
      type: "object",
      properties: {
        filename: { type: "string", description: "Filename for the note" },
        content: { type: "string", description: "Text content to save" },
      },
      required: ["filename", "content"],
    },
  },
];
