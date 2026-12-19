import { execFile } from "node:child_process";
import { withoutSecrets } from "./secrets.ts";
import {
  decodeBase64UrlStrict,
  decodeCborItem,
  sha256Bytes,
  type WebAuthnAssertionPayload,
  type WebAuthnRegistrationPayload,
} from "./webAuthnCborCose.ts";

/**
 * Real Linux `libfido2` (`fido2-token`, `fido2-cred`, `fido2-assert`) USB FIDO2 / CTAP2
 * authenticator bridge (`src/core/linuxFido2Token.ts`).
 *
 * Strictly invokes real OS binaries via `execFile` (zero shell interpolation) against
 * validated `/dev/hidraw[0-9]+` paths discovered from `fido2-token -L`.
 */

export interface LinuxFido2CommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code?: string | number | null;
}

export type LinuxFido2CommandRunner = (
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
  stdin?: string,
) => Promise<LinuxFido2CommandResult>;

export interface LinuxFido2ChallengeLike {
  readonly challengeId: string;
  readonly challengeB64u: string;
  readonly rpId: string;
  readonly expectedOrigin: string;
  readonly prfSaltB64u?: string;
}

const LINUX_HIDRAW_RE = /^\/dev\/hidraw[0-9]{1,4}$/;

export function parseFido2TokenListDevicePaths(stdout: string): string[] {
  const paths: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const colonIdx = line.indexOf(":");
    const candidate = (colonIdx > 0 ? line.slice(0, colonIdx) : line).trim();
    if (LINUX_HIDRAW_RE.test(candidate) && !paths.includes(candidate)) {
      paths.push(candidate);
    }
  }
  return paths;
}

export async function runFido2CliCommand(
  cmd: string,
  args: readonly string[],
  timeoutMs: number,
  stdin?: string,
): Promise<LinuxFido2CommandResult> {
  return new Promise<LinuxFido2CommandResult>((resolve) => {
    const child = execFile(
      cmd,
      [...args],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 256 * 1024 },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ ok: true, stdout: String(stdout), stderr: String(stderr), code: 0 });
          return;
        }
        const err = error as NodeJS.ErrnoException & { code?: string | number };
        resolve({
          ok: false,
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? err.message),
          code: err.code ?? null,
        });
      },
    );
    if (stdin !== undefined) {
      child.stdin?.end(stdin, "utf8");
    }
  });
}

function decodeFido2AuthDataLine(b64Line: string): Buffer | null {
  try {
    const raw = Buffer.from(b64Line.trim(), "base64");
    if (raw.length < 37) return null;
    try {
      const decoded = decodeCborItem(raw, 0, 0);
      if (Buffer.isBuffer(decoded.value) && decoded.value.length >= 37) {
        return decoded.value;
      }
    } catch {
      // Raw authData bytes without CBOR wrapper
    }
    return raw;
  } catch {
    return null;
  }
}

export async function runLinuxUsbFido2Registration(input: {
  readonly challenge: LinuxFido2ChallengeLike;
  readonly devicePath: string;
  readonly label?: string;
  readonly runCommand?: LinuxFido2CommandRunner;
}): Promise<
  | { readonly ok: true; readonly submission: WebAuthnRegistrationPayload }
  | {
      readonly ok: false;
      readonly errorCode: "HARDWARE_AUTHENTICATOR_UNAVAILABLE" | "WEBAUTHN_MALFORMED";
      readonly reason: string;
    }
> {
  if (!LINUX_HIDRAW_RE.test(input.devicePath)) {
    return {
      ok: false,
      errorCode: "HARDWARE_AUTHENTICATOR_UNAVAILABLE",
      reason: `Invalid Linux FIDO2 hidraw device path "${input.devicePath}".`,
    };
  }
  const runCommand = input.runCommand ?? runFido2CliCommand;
  const clientDataBuf = Buffer.from(
    JSON.stringify({
      type: "webauthn.create",
      challenge: input.challenge.challengeB64u,
      origin: input.challenge.expectedOrigin,
      crossOrigin: false,
    }),
    "utf8",
  );
  const clientDataHashB64 = sha256Bytes(clientDataBuf).toString("base64");
  const userIdB64 = sha256Bytes(`astra-navi-owner:${input.challenge.rpId}`).toString("base64");
  const stdin = `${clientDataHashB64}\n${input.challenge.rpId}\nastra-owner\n${userIdB64}\n`;
  const res = await runCommand("fido2-cred", ["-M", "-h", "-v", input.devicePath], 30_000, stdin);
  if (!res.ok) {
    return {
      ok: false,
      errorCode: "HARDWARE_AUTHENTICATOR_UNAVAILABLE",
      reason: `fido2-cred failed on ${input.devicePath}: ${withoutSecrets(res.stderr || "device refused registration")}`,
    };
  }
  const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const authDataBuf = lines[3] ? decodeFido2AuthDataLine(lines[3]) : null;
  if (!authDataBuf) {
    return {
      ok: false,
      errorCode: "WEBAUTHN_MALFORMED",
      reason: "fido2-cred output did not contain valid WebAuthn authenticatorData.",
    };
  }
  return {
    ok: true,
    submission: {
      challengeId: input.challenge.challengeId,
      label: input.label?.trim() || `USB FIDO2 Security Key (${input.devicePath})`,
      transport: "usb_fido2",
      clientDataJSONB64u: clientDataBuf.toString("base64url"),
      authenticatorDataB64u: authDataBuf.toString("base64url"),
      prfSupported: true,
    },
  };
}

export async function runLinuxUsbFido2Assertion(input: {
  readonly challenge: LinuxFido2ChallengeLike;
  readonly credentialIdB64u: string;
  readonly devicePath: string;
  readonly runCommand?: LinuxFido2CommandRunner;
}): Promise<
  | { readonly ok: true; readonly submission: WebAuthnAssertionPayload }
  | {
      readonly ok: false;
      readonly errorCode: "HARDWARE_AUTHENTICATOR_UNAVAILABLE" | "WEBAUTHN_MALFORMED";
      readonly reason: string;
    }
> {
  if (!LINUX_HIDRAW_RE.test(input.devicePath)) {
    return {
      ok: false,
      errorCode: "HARDWARE_AUTHENTICATOR_UNAVAILABLE",
      reason: `Invalid Linux FIDO2 hidraw device path "${input.devicePath}".`,
    };
  }
  const credBuf = decodeBase64UrlStrict(input.credentialIdB64u);
  if (!credBuf) {
    return {
      ok: false,
      errorCode: "WEBAUTHN_MALFORMED",
      reason: "Malformed credentialIdB64u for USB FIDO2 assertion.",
    };
  }
  const runCommand = input.runCommand ?? runFido2CliCommand;
  const clientDataBuf = Buffer.from(
    JSON.stringify({
      type: "webauthn.get",
      challenge: input.challenge.challengeB64u,
      origin: input.challenge.expectedOrigin,
      crossOrigin: false,
    }),
    "utf8",
  );
  const clientDataHashB64 = sha256Bytes(clientDataBuf).toString("base64");
  const credIdB64 = credBuf.toString("base64");
  const prfSaltBuf = input.challenge.prfSaltB64u
    ? decodeBase64UrlStrict(input.challenge.prfSaltB64u)
    : null;
  const stdinLines = [clientDataHashB64, input.challenge.rpId, credIdB64];
  const args = ["-G", "-v"];
  if (prfSaltBuf && prfSaltBuf.length === 32) {
    args.push("-h");
    stdinLines.push(prfSaltBuf.toString("base64"));
  }
  args.push(input.devicePath);
  const res = await runCommand("fido2-assert", args, 30_000, `${stdinLines.join("\n")}\n`);
  if (!res.ok) {
    return {
      ok: false,
      errorCode: "HARDWARE_AUTHENTICATOR_UNAVAILABLE",
      reason: `fido2-assert failed on ${input.devicePath}: ${withoutSecrets(res.stderr || "device refused assertion")}`,
    };
  }
  const lines = res.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const authDataBuf = lines[2] ? decodeFido2AuthDataLine(lines[2]) : null;
  const sigBuf = lines[3] ? Buffer.from(lines[3], "base64") : null;
  if (!authDataBuf || !sigBuf || sigBuf.length === 0) {
    return {
      ok: false,
      errorCode: "WEBAUTHN_MALFORMED",
      reason: "fido2-assert output did not contain valid authenticatorData and signature.",
    };
  }
  const hmacRaw = lines[4] ? Buffer.from(lines[4], "base64") : null;
  const prfOutputFirstB64u =
    hmacRaw && hmacRaw.length === 32 ? hmacRaw.toString("base64url") : undefined;
  hmacRaw?.fill(0);
  return {
    ok: true,
    submission: {
      challengeId: input.challenge.challengeId,
      credentialIdB64u: input.credentialIdB64u,
      clientDataJSONB64u: clientDataBuf.toString("base64url"),
      authenticatorDataB64u: authDataBuf.toString("base64url"),
      signatureB64u: sigBuf.toString("base64url"),
      ...(prfOutputFirstB64u ? { prfOutputFirstB64u } : {}),
    },
  };
}
