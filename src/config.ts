import * as fs from "fs";
import * as path from "path";
import * as os from "os";
import type { Config, Provider } from "./types.ts";

export const OLLAMA_BASE_URL = "http://localhost:11434/v1";
export const CONFIG_DIR = path.join(os.homedir(), ".mini-agent");
export const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
export const CREDENTIALS_FILE = path.join(CONFIG_DIR, "credentials.json");
export const WORKSPACE_ROOT = process.cwd();
export const MINI_AGENT_TMP = path.join(CONFIG_DIR, "tmp");

// Mutable list of allowed roots — starts with the launch dir, extended by /workspace.
export const workspaceRoots: string[] = [WORKSPACE_ROOT];

const DEFAULTS: Config = {
  model: "claude-opus-4-7",
  provider: "anthropic",
  session_dir: path.join(CONFIG_DIR, "sessions"),
  notes_dir: path.join(CONFIG_DIR, "notes"),
};

export function detectProvider(model: string): Provider {
  if (model.startsWith("claude-")) return "anthropic";
  if (model.startsWith("gpt-") || model.startsWith("o1") || model.startsWith("o3")) return "openai";
  return "anthropic"; // safe fallback; ollama provider is always set explicitly via picker
}

export function loadConfig(): Config {
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      const raw = fs.readFileSync(CONFIG_FILE, "utf8");
      return { ...DEFAULTS, ...JSON.parse(raw) };
    }
  } catch {}
  return { ...DEFAULTS };
}

export function ensureDirs(config: Config) {
  for (const dir of [CONFIG_DIR, config.session_dir, config.notes_dir]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
}

export function isPathInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function expandHomePath(requested: string): string {
  if (requested === "~") return os.homedir();
  if (requested.startsWith("~/")) return path.join(os.homedir(), requested.slice(2));
  return requested;
}

export function resolveExistingInside(root: string, requested: string): string {
  const rootReal = fs.realpathSync(root);
  const requestedPath = path.resolve(rootReal, expandHomePath(requested));
  const targetReal = fs.realpathSync(requestedPath);
  if (!isPathInside(rootReal, targetReal)) {
    throw new Error(`Path outside allowed directory: ${requested}`);
  }
  return targetReal;
}

export function resolveExistingInsideAny(roots: string[], requested: string): string {
  const errors: string[] = [];
  for (const root of roots) {
    try {
      return resolveExistingInside(root, requested);
    } catch (e) {
      errors.push(e instanceof Error ? e.message : String(e));
    }
  }
  throw new Error(errors[0] ?? `Path outside allowed directories: ${requested}`);
}

export function resolveNewFileInside(root: string, requested: string): string {
  const rootReal = fs.realpathSync(root);
  const requestedPath = path.resolve(rootReal, expandHomePath(requested));
  if (!isPathInside(rootReal, requestedPath)) {
    throw new Error(`Path outside allowed directory: ${requested}`);
  }

  let ancestor = path.dirname(requestedPath);
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) throw new Error(`No existing parent directory for: ${requested}`);
    ancestor = parent;
  }

  const ancestorReal = fs.realpathSync(ancestor);
  if (!isPathInside(rootReal, ancestorReal)) {
    throw new Error(`Path outside allowed directory: ${requested}`);
  }
  return requestedPath;
}

export function ensureWorkspaceParent(filePath: string) {
  const parent = path.dirname(filePath);
  fs.mkdirSync(parent, { recursive: true });
  const parentReal = fs.realpathSync(parent);
  const rootReal = fs.realpathSync(WORKSPACE_ROOT);
  if (!isPathInside(rootReal, parentReal)) {
    throw new Error(`Path outside allowed directory: ${filePath}`);
  }
}
