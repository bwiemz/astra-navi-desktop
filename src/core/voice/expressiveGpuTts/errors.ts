import type { IncomingMessage } from "node:http";
import type { ExpressiveGpuTtsFallbackReason } from "../../../shared/nativeVoiceIpc.ts";
import { withoutSecrets } from "../../secrets.ts";

export const SAFE_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
// eslint-disable-next-line no-control-regex
export const UNSAFE_PATH_CHARS_RE = /[\u0000-\u0020\u007f\\@]/;
export const MAX_ERROR_BODY_BYTES = 8 * 1024;
export const MAX_WAV_HEADER_SCAN_BYTES = 16 * 1024;

export function scrubExpressiveText(text: string, extraSecret?: string): string {
  const withoutExplicit =
    extraSecret && extraSecret.length > 0 ? text.split(extraSecret).join("[hidden]") : text;
  return withoutSecrets(withoutExplicit);
}

export class ExpressiveGpuTtsError extends Error {
  readonly reason: ExpressiveGpuTtsFallbackReason;

  constructor(reason: ExpressiveGpuTtsFallbackReason, message: string) {
    super(withoutSecrets(message));
    this.name = "ExpressiveGpuTtsError";
    this.reason = reason;
  }
}

export function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

export function classifyNetworkError(err: unknown): ExpressiveGpuTtsError {
  if (err instanceof ExpressiveGpuTtsError) return err;
  const rawMessage = err instanceof Error ? err.message : String(err);
  const code =
    err && typeof err === "object" && "code" in err && typeof err.code === "string" ? err.code : "";
  if (code === "ETIMEDOUT" || /timed?\s*out|abort/i.test(rawMessage)) {
    return new ExpressiveGpuTtsError("timeout", rawMessage);
  }
  if (/pin|fingerprint|certificate/i.test(rawMessage)) {
    return new ExpressiveGpuTtsError("pin-mismatch", rawMessage);
  }
  return new ExpressiveGpuTtsError("offline-or-unreachable", rawMessage);
}

export function readBoundedErrorBody(res: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    res.on("data", (chunk: Buffer) => {
      if (total >= MAX_ERROR_BODY_BYTES) return;
      const take = chunk.subarray(0, MAX_ERROR_BODY_BYTES - total);
      chunks.push(take);
      total += take.length;
    });
    res.on("end", () => resolve(withoutSecrets(Buffer.concat(chunks).toString("utf8").trim())));
    res.on("error", () => resolve(""));
  });
}
