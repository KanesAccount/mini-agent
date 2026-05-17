import * as http from "http";
import { execSync } from "child_process";
import { createHash, randomBytes } from "crypto";
import { C } from "./ansi.ts";

// Replicates the PKCE flow used by Codex CLI:
//   1. PKCE challenge generated locally
//   2. Browser opened to auth.openai.com/oauth/authorize
//   3. Local HTTP server catches the redirect on port 1455 or 1457
//      (both are registered in OpenAI's redirect URI allowlist for this client_id)
//   4. Auth code exchanged for {id_token, access_token, refresh_token}
//   5. id_token exchanged for an OpenAI API key via token-exchange grant

const OPENAI_CLIENT_ID = "app_EMoamEEZ73f0CkXaXp7hrann";
const OPENAI_AUTH_BASE = "https://auth.openai.com";
const OPENAI_SCOPES =
  "openid profile email offline_access api.connectors.read api.connectors.invoke";
const CALLBACK_PORTS = [1455, 1457];

function base64url(buf: Buffer): string {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

function generatePkce(): { codeVerifier: string; codeChallenge: string } {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash("sha256").update(verifier).digest());
  return { codeVerifier: verifier, codeChallenge: challenge };
}

function startCallbackServer(port: number): Promise<{
  server: http.Server;
  waitForCode: () => Promise<{ code: string; state: string }>;
}> {
  return new Promise((resolveServer, rejectServer) => {
    let resolveCode!: (v: { code: string; state: string }) => void;
    let rejectCode!: (e: Error) => void;
    const codePromise = new Promise<{ code: string; state: string }>((res, rej) => {
      resolveCode = res;
      rejectCode = rej;
    });

    const server = http.createServer((req, res) => {
      const url = new URL(req.url!, `http://localhost:${port}`);
      if (url.pathname !== "/auth/callback") { res.writeHead(404); res.end(); return; }

      const code = url.searchParams.get("code");
      const state = url.searchParams.get("state");
      const error = url.searchParams.get("error");

      if (error) {
        res.writeHead(400, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><style>
          body{font-family:system-ui,sans-serif;background:#0d0d0d;color:#e0e0e0;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
          .card{background:#1a1a1a;border:1px solid #333;border-radius:12px;padding:2rem 2.5rem;max-width:420px;text-align:center}
          h2{color:#e55;margin:0 0 .75rem}p{color:#888;margin:0}
        </style></head><body><div class="card"><h2>Login failed</h2><p>${error}</p><p style="margin-top:.75rem">You can close this tab.</p></div></body></html>`);
        rejectCode(new Error(`OAuth error: ${error}`));
      } else if (code && state) {
        res.writeHead(200, { "Content-Type": "text/html" });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><style>
          body{font-family:system-ui,sans-serif;background:#0d0d0d;color:#e0e0e0;display:flex;align-items:center;justify-content:center;height:100vh;margin:0}
          .card{background:#1a1a1a;border:1px solid #1a3a1a;border-radius:12px;padding:2rem 2.5rem;max-width:420px;text-align:center}
          h2{color:#4c4;margin:0 0 .75rem}p{color:#888;margin:0}.check{font-size:3rem;margin-bottom:1rem}
        </style></head><body><div class="card"><div class="check">✓</div><h2>Signed in successfully</h2><p>You can close this tab and return to mini-agent.</p></div></body></html>`);
        resolveCode({ code, state });
      }
    });

    server.listen(port, "localhost", () => resolveServer({ server, waitForCode: () => codePromise }));
    server.on("error", rejectServer);
  });
}

async function exchangeCodeForTokens(
  code: string,
  redirectUri: string,
  codeVerifier: string,
): Promise<{ idToken: string; accessToken: string; refreshToken: string }> {
  const resp = await fetch(`${OPENAI_AUTH_BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: OPENAI_CLIENT_ID,
      code_verifier: codeVerifier,
    }).toString(),
  });
  if (!resp.ok) throw new Error(`Token exchange failed (${resp.status}): ${await resp.text()}`);
  const d = await resp.json() as { id_token: string; access_token: string; refresh_token: string };
  return { idToken: d.id_token, accessToken: d.access_token, refreshToken: d.refresh_token };
}

async function exchangeIdTokenForApiKey(idToken: string): Promise<string> {
  const resp = await fetch(`${OPENAI_AUTH_BASE}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
      client_id: OPENAI_CLIENT_ID,
      requested_token: "openai-api-key",
      subject_token: idToken,
      subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
    }).toString(),
  });

  if (!resp.ok) {
    throw new Error(`API key exchange failed (${resp.status}): ${await resp.text()}`);
  }

  const d = await resp.json() as { access_token: string };
  return d.access_token;
}

function openBrowser(url: string) {
  try { execSync(`open ${JSON.stringify(url)}`, { stdio: "ignore" }); return; } catch {}
  try { execSync(`xdg-open ${JSON.stringify(url)}`, { stdio: "ignore" }); return; } catch {}
  console.log(`\nOpen this URL in your browser:\n${url}\n`);
}

function promptWithCancel(prefix: string): { promise: Promise<string | null>; cancel: () => void } {
  let resolveIt!: (v: string | null) => void;
  const promise = new Promise<string | null>((res) => { resolveIt = res; });
  let done = false;

  process.stdout.write(prefix);

  if (!process.stdin.isTTY || typeof (process.stdin as any).setRawMode !== "function") {
    setTimeout(() => resolveIt(null), 0);
    return { promise, cancel: () => {} };
  }

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");
  let buf = "";

  const cleanup = () => {
    if (done) return;
    done = true;
    process.stdin.removeListener("data", onData);
    process.stdin.setRawMode(false);
    process.stdin.pause();
  };

  const onData = (ch: string) => {
    if (done) return;
    if (ch === "\r" || ch === "\n") {
      cleanup(); process.stdout.write("\r\n"); resolveIt(buf || null);
    } else if (ch === "\x03" || ch === "\x04" || ch === "\x1b") {
      cleanup(); process.stdout.write("\r\n"); resolveIt(null);
    } else if (ch === "\x7f" || ch === "\b") {
      if (buf.length > 0) { buf = buf.slice(0, -1); process.stdout.write("\b \b"); }
    } else if (ch >= " ") {
      buf += ch; process.stdout.write(ch);
    }
  };

  const cancel = () => { cleanup(); process.stdout.write("\r\n"); resolveIt(null); };
  process.stdin.on("data", onData);
  return { promise, cancel };
}

export async function loginOpenAIOAuth(): Promise<{ key: string; isAccessToken: boolean }> {
  const pkce = generatePkce();
  const state = base64url(randomBytes(16));

  let server: http.Server | null = null;
  let waitForCode: (() => Promise<{ code: string; state: string }>) | null = null;
  let actualPort = 0;

  for (const port of CALLBACK_PORTS) {
    try {
      const result = await startCallbackServer(port);
      server = result.server;
      waitForCode = result.waitForCode;
      actualPort = port;
      break;
    } catch { /* port busy, try next */ }
  }
  if (!server || !waitForCode) {
    throw new Error("Could not bind to port 1455 or 1457 for the OAuth callback.");
  }

  const redirectUri = `http://localhost:${actualPort}/auth/callback`;
  const authUrl =
    `${OPENAI_AUTH_BASE}/oauth/authorize?` +
    new URLSearchParams({
      response_type: "code",
      client_id: OPENAI_CLIENT_ID,
      redirect_uri: redirectUri,
      scope: OPENAI_SCOPES,
      code_challenge: pkce.codeChallenge,
      code_challenge_method: "S256",
      id_token_add_organizations: "true",
      codex_cli_simplified_flow: "true",
      originator: "mini-agent",
      state,
    }).toString();

  console.log();
  console.log(`  ${C.yellow}${authUrl}${C.reset}`);
  console.log(`  ${C.dim}Cmd+click to open${C.reset}`);
  console.log();
  console.log(`  ${C.yellow}A browser window should open. Complete login to finish.${C.reset}`);
  console.log();
  console.log(`  ${C.dim}Paste redirect URL below, or complete login in browser:${C.reset}`);

  openBrowser(authUrl);

  const { promise: pasteProm, cancel: cancelPaste } = promptWithCancel(`  ${C.dim}>${C.reset} `);

  // Parse a pasted redirect URL into code + state; return a never-resolving promise for
  // empty input so the HTTP callback can still win the race.
  const pasteCodePromise = pasteProm.then((pasted): Promise<{ code: string; state: string }> => {
    if (!pasted?.trim()) return new Promise(() => {});
    const u = new URL(pasted.trim());
    const oauthError = u.searchParams.get("error");
    if (oauthError) throw new Error(`OAuth error: ${oauthError}`);
    const code = u.searchParams.get("code");
    const st = u.searchParams.get("state");
    if (!code || !st) throw new Error("No code/state found in pasted URL");
    return Promise.resolve({ code, state: st });
  });

  console.log(`  ${C.dim}(escape/ctrl+c to cancel)${C.reset}`);

  const TIMEOUT_MS = 5 * 60 * 1000;
  let result: { code: string; state: string };
  try {
    result = await Promise.race([
      waitForCode().then((r) => { cancelPaste(); return r; }),
      pasteCodePromise,
      new Promise<never>((_, rej) =>
        setTimeout(() => rej(new Error("Login timed out after 5 minutes")), TIMEOUT_MS),
      ),
    ]);
  } finally {
    server.close();
    cancelPaste();
  }

  if (result.state !== state) throw new Error("OAuth state mismatch — possible CSRF.");

  const tokens = await exchangeCodeForTokens(result.code, redirectUri, pkce.codeVerifier);

  // Try to exchange the id_token for a dedicated API key (works for API org accounts).
  // For personal ChatGPT accounts the exchange returns "missing organization_id" — in that
  // case Codex CLI falls back to using the access_token directly as a bearer token, and
  // api.openai.com accepts it for subscribers. We do the same.
  try {
    const apiKey = await exchangeIdTokenForApiKey(tokens.idToken);
    return { key: apiKey, isAccessToken: false };
  } catch {
    return { key: tokens.accessToken, isAccessToken: true };
  }
}
