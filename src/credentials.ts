import * as fs from "fs";
import type { Credentials, Provider } from "./types.ts";
import { CREDENTIALS_FILE } from "./config.ts";

export function loadCredentials(): Credentials {
  try {
    if (fs.existsSync(CREDENTIALS_FILE)) {
      return JSON.parse(fs.readFileSync(CREDENTIALS_FILE, "utf8")) as Credentials;
    }
  } catch {}
  return {};
}

export function saveCredential(provider: Provider, key: string) {
  const creds = loadCredentials();
  if (provider === "anthropic") creds.anthropic_api_key = key;
  else creds.openai_api_key = key;
  // mode 0o600: owner read/write only — keeps the key off other users
  fs.writeFileSync(CREDENTIALS_FILE, JSON.stringify(creds, null, 2), { mode: 0o600 });
  fs.chmodSync(CREDENTIALS_FILE, 0o600);
}

export async function fetchOllamaModels(): Promise<string[]> {
  try {
    const resp = await fetch("http://localhost:11434/api/tags", { signal: AbortSignal.timeout(2000) });
    if (!resp.ok) return [];
    const data = await resp.json() as { models: Array<{ name: string }> };
    return data.models.map((m) => m.name);
  } catch {
    return [];
  }
}
