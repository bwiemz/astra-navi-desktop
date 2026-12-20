import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { BrowserWindow } from "electron";

/**
 * Ephemeral Loopback Secure-Context WebAuthn Ceremony Host (`src/main/webAuthnCeremonyHost.ts`).
 *
 * Packaged Electron builds load Settings/Workbench from `file://`, where Chromium rejects
 * `navigator.credentials.create/get` with `SecurityError` because `file://` is not a W3C Secure
 * Context with a valid RP ID.
 *
 * This module opens a short-lived loopback-only (`127.0.0.1`) HTTP server accessed via
 * `http://localhost:<ephemeral-port>` — which IS a W3C Secure Context (`rpId: "localhost"`) —
 * protected by:
 * - Single-use 256-bit random ceremony token (`?token=...` + `X-Astra-Ceremony-Token`)
 * - Strict nonce-locked Content-Security-Policy (`default-src 'none'; script-src 'nonce-...'; connect-src 'self'`)
 * - Exact `Origin` check (`http://localhost:<port>`) on result submission
 * - Guaranteed server `.close()` and modal `BrowserWindow` destruction on completion, cancel, or timeout.
 */

export interface WebAuthnRegistrationCeremonyPayload {
  readonly mode: "register";
  readonly challengeB64u: string;
  readonly rpId: string;
  readonly rpName: string;
  readonly userIdB64u: string;
  readonly userName: string;
  readonly userDisplayName: string;
  readonly prfSaltB64u: string;
  readonly label: string;
}

export interface WebAuthnAssertionCeremonyPayload {
  readonly mode: "assert";
  readonly challengeB64u: string;
  readonly rpId: string;
  readonly allowCredentialIds: readonly string[];
  readonly prfSaltB64u?: string;
}

export type WebAuthnCeremonyPayload =
  | WebAuthnRegistrationCeremonyPayload
  | WebAuthnAssertionCeremonyPayload;

export interface WebAuthnRegistrationCeremonySubmission {
  readonly ok: true;
  readonly mode: "register";
  readonly clientDataJSONB64u: string;
  readonly authenticatorDataB64u: string;
  readonly attestationObjectB64u: string;
  readonly prfSupported: boolean;
}

export interface WebAuthnAssertionCeremonySubmission {
  readonly ok: true;
  readonly mode: "assert";
  readonly credentialIdB64u: string;
  readonly clientDataJSONB64u: string;
  readonly authenticatorDataB64u: string;
  readonly signatureB64u: string;
  readonly prfOutputFirstB64u?: string;
}

export type WebAuthnCeremonyOutcome =
  | WebAuthnRegistrationCeremonySubmission
  | WebAuthnAssertionCeremonySubmission
  | { readonly ok: false; readonly error: string; readonly cancelled?: boolean };

export interface LoopbackCeremonyServerHandle {
  readonly origin: string;
  readonly rpId: "localhost";
  readonly ceremonyUrl: string;
  readonly token: string;
  readonly waitForOutcome: Promise<WebAuthnCeremonyOutcome>;
  setPayload(payload: WebAuthnCeremonyPayload): void;
  close(): Promise<void>;
}

const MAX_POST_BYTES = 64 * 1024;

function constantTimeEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

function renderCeremonyHtml(params: {
  readonly scriptNonce: string;
  readonly token: string;
  readonly payloadJson: string;
}): string {
  const safePayload = params.payloadJson
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026");
  const safeToken = JSON.stringify(params.token);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>Astra Navi — Hardware Passkey Verification</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; background: #10141f; color: #eef2ff; margin: 0; padding: 28px; display: flex; align-items: center; justify-content: center; min-height: 100vh; box-sizing: border-box; }
    .card { max-width: 440px; width: 100%; background: #182033; border: 1px solid #2b3857; border-radius: 14px; padding: 22px; }
    h1 { font-size: 18px; margin: 0 0 8px; }
    p { font-size: 13px; color: #b8c4e0; line-height: 1.5; margin: 0 0 14px; }
    button { background: #3b82f6; color: #fff; border: 0; border-radius: 8px; padding: 10px 14px; font-weight: 600; cursor: pointer; margin-right: 8px; }
    button.secondary { background: #2b3857; color: #dce4f7; }
    #status { font-size: 12px; color: #93c5fd; margin-top: 12px; white-space: pre-wrap; }
  </style>
</head>
<body>
  <div class="card">
    <h1>Hardware Passkey Verification</h1>
    <p>Confirm your platform authenticator (Windows Hello, Touch ID, or FIDO2 security key) to continue.</p>
    <div>
      <button id="start-btn" type="button">Continue with Passkey</button>
      <button id="cancel-btn" type="button" class="secondary">Cancel</button>
    </div>
    <div id="status">Waiting for authenticator…</div>
  </div>
  <script nonce="${params.scriptNonce}">
    (function () {
      const TOKEN = ${safeToken};
      const PAYLOAD = ${safePayload};
      const statusEl = document.getElementById("status");
      const startBtn = document.getElementById("start-btn");
      const cancelBtn = document.getElementById("cancel-btn");
      let settled = false;

      function b64uToBytes(s) {
        const padded = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
        const bin = atob(padded);
        const out = new Uint8Array(new ArrayBuffer(bin.length));
        for (let i = 0; i < bin.length; i += 1) out[i] = bin.charCodeAt(i);
        return out;
      }
      function bytesToB64u(buf) {
        const arr = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
        let bin = "";
        for (let i = 0; i < arr.length; i += 1) bin += String.fromCharCode(arr[i]);
        let b64 = btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_");
        while (b64.endsWith("=")) b64 = b64.slice(0, -1);
        return b64;
      }
      async function submit(body) {
        if (settled) return;
        settled = true;
        await fetch("/submit", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Astra-Ceremony-Token": TOKEN },
          body: JSON.stringify(body),
        });
      }
      async function runCeremony() {
        startBtn.disabled = true;
        statusEl.textContent = "Prompting OS authenticator…";
        try {
          if (!navigator.credentials) {
            throw new Error("WebAuthn navigator.credentials is unavailable.");
          }
          if (PAYLOAD.mode === "register") {
            const cred = await navigator.credentials.create({
              publicKey: {
                challenge: b64uToBytes(PAYLOAD.challengeB64u),
                rp: { id: PAYLOAD.rpId, name: PAYLOAD.rpName || "Astra Navi" },
                user: {
                  id: b64uToBytes(PAYLOAD.userIdB64u),
                  name: PAYLOAD.userName || "astra-owner",
                  displayName: PAYLOAD.userDisplayName || "Astra Navi Owner",
                },
                pubKeyCredParams: [
                  { type: "public-key", alg: -7 },
                  { type: "public-key", alg: -8 },
                  { type: "public-key", alg: -257 },
                ],
                authenticatorSelection: { userVerification: "required" },
                extensions: { prf: { eval: { first: b64uToBytes(PAYLOAD.prfSaltB64u) } } },
              },
            });
            if (!cred || !(cred.response instanceof AuthenticatorAttestationResponse)) {
              throw new Error("Authenticator returned no attestation response.");
            }
            const ext = cred.getClientExtensionResults ? cred.getClientExtensionResults() : {};
            const authData = typeof cred.response.getAuthenticatorData === "function"
              ? bytesToB64u(cred.response.getAuthenticatorData())
              : "";
            await submit({
              ok: true,
              mode: "register",
              clientDataJSONB64u: bytesToB64u(cred.response.clientDataJSON),
              authenticatorDataB64u: authData,
              attestationObjectB64u: bytesToB64u(cred.response.attestationObject),
              prfSupported: Boolean(ext && ext.prf && ext.prf.enabled === true),
            });
            statusEl.textContent = "Passkey enrolled. Closing…";
            return;
          }
          const assertion = await navigator.credentials.get({
            publicKey: {
              challenge: b64uToBytes(PAYLOAD.challengeB64u),
              rpId: PAYLOAD.rpId,
              allowCredentials: (PAYLOAD.allowCredentialIds || []).map((id) => ({
                type: "public-key",
                id: b64uToBytes(id),
              })),
              userVerification: "required",
              ...(PAYLOAD.prfSaltB64u
                ? { extensions: { prf: { eval: { first: b64uToBytes(PAYLOAD.prfSaltB64u) } } } }
                : {}),
            },
          });
          if (!assertion || !(assertion.response instanceof AuthenticatorAssertionResponse)) {
            throw new Error("Authenticator returned no assertion response.");
          }
          const ext = assertion.getClientExtensionResults ? assertion.getClientExtensionResults() : {};
          const prfFirst = ext && ext.prf && ext.prf.results && ext.prf.results.first;
          await submit({
            ok: true,
            mode: "assert",
            credentialIdB64u: bytesToB64u(assertion.rawId),
            clientDataJSONB64u: bytesToB64u(assertion.response.clientDataJSON),
            authenticatorDataB64u: bytesToB64u(assertion.response.authenticatorData),
            signatureB64u: bytesToB64u(assertion.response.signature),
            ...(prfFirst ? { prfOutputFirstB64u: bytesToB64u(prfFirst) } : {}),
          });
          statusEl.textContent = "Passkey verified. Closing…";
        } catch (err) {
          const msg = err && err.message ? String(err.message) : String(err);
          statusEl.textContent = "Passkey ceremony failed: " + msg;
          await submit({ ok: false, error: msg });
        }
      }
      startBtn.addEventListener("click", () => { void runCeremony(); });
      cancelBtn.addEventListener("click", () => {
        void submit({ ok: false, error: "Passkey ceremony cancelled by user.", cancelled: true });
      });
      void runCeremony();
    })();
  </script>
</body>
</html>`;
}

function readBoundedJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_POST_BYTES) {
        reject(new Error("Ceremony submission exceeded size limit."));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new Error("Ceremony submission must be a JSON object."));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
    req.on("error", reject);
  });
}

function parseCeremonyOutcome(raw: Record<string, unknown>): WebAuthnCeremonyOutcome {
  if (raw["ok"] !== true) {
    return {
      ok: false,
      error: typeof raw["error"] === "string" && raw["error"] ? raw["error"] : "Passkey ceremony failed.",
      ...(raw["cancelled"] === true ? { cancelled: true } : {}),
    };
  }
  if (raw["mode"] === "register") {
    const clientDataJSONB64u = typeof raw["clientDataJSONB64u"] === "string" ? raw["clientDataJSONB64u"] : "";
    const authenticatorDataB64u =
      typeof raw["authenticatorDataB64u"] === "string" ? raw["authenticatorDataB64u"] : "";
    const attestationObjectB64u =
      typeof raw["attestationObjectB64u"] === "string" ? raw["attestationObjectB64u"] : "";
    if (!clientDataJSONB64u || !attestationObjectB64u) {
      return { ok: false, error: "Incomplete WebAuthn registration response." };
    }
    return {
      ok: true,
      mode: "register",
      clientDataJSONB64u,
      authenticatorDataB64u,
      attestationObjectB64u,
      prfSupported: raw["prfSupported"] === true,
    };
  }
  if (raw["mode"] === "assert") {
    const credentialIdB64u = typeof raw["credentialIdB64u"] === "string" ? raw["credentialIdB64u"] : "";
    const clientDataJSONB64u = typeof raw["clientDataJSONB64u"] === "string" ? raw["clientDataJSONB64u"] : "";
    const authenticatorDataB64u =
      typeof raw["authenticatorDataB64u"] === "string" ? raw["authenticatorDataB64u"] : "";
    const signatureB64u = typeof raw["signatureB64u"] === "string" ? raw["signatureB64u"] : "";
    const prfOutputFirstB64u =
      typeof raw["prfOutputFirstB64u"] === "string" && raw["prfOutputFirstB64u"]
        ? raw["prfOutputFirstB64u"]
        : undefined;
    if (!credentialIdB64u || !clientDataJSONB64u || !authenticatorDataB64u || !signatureB64u) {
      return { ok: false, error: "Incomplete WebAuthn assertion response." };
    }
    return {
      ok: true,
      mode: "assert",
      credentialIdB64u,
      clientDataJSONB64u,
      authenticatorDataB64u,
      signatureB64u,
      ...(prfOutputFirstB64u ? { prfOutputFirstB64u } : {}),
    };
  }
  return { ok: false, error: "Unknown WebAuthn ceremony mode." };
}

/**
 * Starts an ephemeral loopback-only (`127.0.0.1` -> `http://localhost:<port>`) WebAuthn Secure
 * Context ceremony server protected by a single-use 256-bit token and strict CSP.
 */
export async function createLoopbackWebAuthnCeremonyServer(options?: {
  readonly timeoutMs?: number;
}): Promise<LoopbackCeremonyServerHandle> {
  const token = randomBytes(32).toString("base64url");
  const scriptNonce = randomBytes(16).toString("base64url");
  let payload: WebAuthnCeremonyPayload | null = null;
  let settled = false;
  let resolveOutcome!: (outcome: WebAuthnCeremonyOutcome) => void;
  const waitForOutcome = new Promise<WebAuthnCeremonyOutcome>((resolve) => {
    resolveOutcome = resolve;
  });

  const settle = (outcome: WebAuthnCeremonyOutcome): void => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolveOutcome(outcome);
  };

  let origin = "";
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", origin || "http://localhost");
    if (req.method === "GET" && url.pathname === "/ceremony") {
      const provided = url.searchParams.get("token") ?? "";
      if (!constantTimeEquals(provided, token) || !payload) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden");
        return;
      }
      const html = renderCeremonyHtml({
        scriptNonce,
        token,
        payloadJson: JSON.stringify(payload),
      });
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${scriptNonce}'; connect-src 'self'; frame-ancestors 'none'`,
      });
      res.end(html);
      return;
    }

    if (req.method === "POST" && url.pathname === "/submit") {
      const headerToken =
        typeof req.headers["x-astra-ceremony-token"] === "string"
          ? req.headers["x-astra-ceremony-token"]
          : "";
      const reqOrigin = typeof req.headers.origin === "string" ? req.headers.origin : "";
      if (
        !constantTimeEquals(headerToken, token) ||
        (reqOrigin && reqOrigin !== origin) ||
        settled
      ) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "Forbidden ceremony submission." }));
        return;
      }
      void readBoundedJsonBody(req)
        .then((body) => {
          const parsed = parseCeremonyOutcome(body);
          res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify({ ok: true }));
          settle(parsed);
        })
        .catch((err: unknown) => {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }));
        });
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Not Found");
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const addr = server.address() as AddressInfo;
  origin = `http://localhost:${addr.port}`;
  const timeoutMs = Math.max(5_000, Math.min(180_000, options?.timeoutMs ?? 90_000));
  const timer = setTimeout(() => {
    settle({ ok: false, error: "Hardware passkey ceremony timed out.", cancelled: true });
  }, timeoutMs);
  timer.unref();

  const close = async (): Promise<void> => {
    clearTimeout(timer);
    settle({ ok: false, error: "Hardware passkey ceremony closed.", cancelled: true });
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };

  return {
    origin,
    rpId: "localhost",
    ceremonyUrl: `${origin}/ceremony?token=${encodeURIComponent(token)}`,
    token,
    waitForOutcome,
    setPayload: (next) => {
      payload = next;
    },
    close,
  };
}

/**
 * Runs a real Electron `BrowserWindow` WebAuthn ceremony on `http://localhost:<port>` so packaged
 * `file://` apps execute genuine OS platform authenticators (Windows Hello / Touch ID / FIDO2).
 */
export async function runElectronPackagedWebAuthnCeremony(options: {
  readonly buildPayload: (ctx: { readonly origin: string; readonly rpId: "localhost" }) => Promise<WebAuthnCeremonyPayload | null>;
  readonly parentWindow?: BrowserWindow | null;
  readonly timeoutMs?: number;
}): Promise<WebAuthnCeremonyOutcome> {
  const handle = await createLoopbackWebAuthnCeremonyServer({ timeoutMs: options.timeoutMs });
  let win: BrowserWindow | null = null;
  try {
    const payload = await options.buildPayload({ origin: handle.origin, rpId: handle.rpId });
    if (!payload) {
      return { ok: false, error: "Failed to create WebAuthn challenge for packaged ceremony." };
    }
    handle.setPayload(payload);
    win = new BrowserWindow({
      width: 500,
      height: 360,
      resizable: false,
      minimizable: false,
      maximizable: false,
      modal: Boolean(options.parentWindow && !options.parentWindow.isDestroyed()),
      parent: options.parentWindow && !options.parentWindow.isDestroyed() ? options.parentWindow : undefined,
      show: true,
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });
    const closedPromise = new Promise<WebAuthnCeremonyOutcome>((resolve) => {
      win?.once("closed", () => {
        resolve({ ok: false, error: "Passkey verification window closed.", cancelled: true });
      });
    });
    await win.loadURL(handle.ceremonyUrl);
    return await Promise.race([handle.waitForOutcome, closedPromise]);
  } finally {
    if (win && !win.isDestroyed()) {
      win.close();
    }
    await handle.close();
  }
}
