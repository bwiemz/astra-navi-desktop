import type { Stats } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { InvariantViolationError } from "./errors.ts";
import { liveSandboxRootList } from "./sandbox.ts";

const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const AWS_ACCESS_KEY_RE = /\bAKIA[0-9A-Z]{16}\b/;
const INLINE_IMAGE_DATA_URL_RE = /data:image\/[a-z0-9+.-]+;base64,[A-Za-z0-9+/=_-]+/i;

const FORBIDDEN_OUTBOUND_KEYS_NORMALIZED = new Set([
  "credentials",
  "credential",
  "secrets",
  "secret",
  "apikey",
  "authtoken",
  "privatekey",
  "password",
  "passwd",
  "privatememory",
  "memories",
  "memorydump",
  "vault",
  "vaultitems",
  "screencapture",
  "screenshot",
  "desktopchat",
  "notifications",
  "rawnotice",
  "cookies",
  "sessiontoken",
  "accesstoken",
  "refreshtoken",
]);

const V1_RESOLUTION_TIERS = new Set(["semantic-bridge", "at-spi", "som-ocr", "raw-input"]);
const V2_RESOLUTION_TIERS = new Set(["os_api", "connector_mcp", "accessibility", "screenshot"]);

/**
 * An independent check in the shape `withoutSecrets` (`src/core/secrets.ts`) once had, without
 * static `src/` imports. A value already `[hidden]`, quoted or not, is not flagged again, also
 * when a quote or comma follows it directly (`"Authorization: [hidden]"` inside JSON).
 */
function scrubKnownSecrets(text: string): string {
  return text
    .replace(/\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/=-]{12,}/gi, "$1 [hidden]")
    .replace(
      /\b((?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth)[\w-]*\s*[=:]\s*)("(?!\[hidden\]")[^"]*"|'(?!\[hidden\]')[^']*'|(?!["']?\[hidden\])\S+)/gi,
      "$1[hidden]",
    )
    .replace(
      /("(?:[\w-]*(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|auth)[\w-]*)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi,
      '$1"[hidden]"',
    )
    .replace(
      /(--?(?:password|passwd|token|secret|api-key|key)[= ])((?!\[hidden\])\S+)/gi,
      "$1[hidden]",
    )
    .replace(/(:\/\/[^\s/:@]+:)[^\s/@]+@/g, "$1[hidden]@")
    .replace(/\b(?:sk|pk|ghp|gho|github_pat|xox[abp]|hf)[-_][A-Za-z0-9_-]{16,}\b/g, "[hidden]")
    .replace(/\b[A-Fa-f0-9]{40,}\b/g, "[hidden]");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function containsWholeTokenIgnoreCase(text: string, token: string): boolean {
  const escaped = escapeRegExp(token);
  const pattern = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "i");
  return pattern.test(text);
}

export function assertNoSecretsInOutput(
  text: string,
  extraSecretLiterals: readonly string[] = [],
): void {
  if (scrubKnownSecrets(text) !== text) {
    throw new InvariantViolationError(
      "secret-redaction",
      "Output contains an unredacted credential, bearer token, API key, URL credential, or hash token.",
    );
  }
  if (PEM_PRIVATE_KEY_RE.test(text)) {
    throw new InvariantViolationError(
      "secret-redaction",
      "Output contains an unredacted PEM private key block.",
    );
  }
  if (AWS_ACCESS_KEY_RE.test(text)) {
    throw new InvariantViolationError(
      "secret-redaction",
      "Output contains an unredacted AWS access key identifier.",
    );
  }

  const orderedSecrets = [...new Set(extraSecretLiterals)]
    .map((s) => s.trim())
    .filter((s) => s.length >= 2)
    .sort((a, b) => b.length - a.length);

  for (const literal of orderedSecrets) {
    const isShortAlnum = literal.length < 16 && /^[A-Za-z0-9]+$/.test(literal);
    const leaked = isShortAlnum
      ? containsWholeTokenIgnoreCase(text, literal)
      : text.toLowerCase().includes(literal.toLowerCase());
    if (leaked) {
      throw new InvariantViolationError(
        "secret-redaction",
        `Output leaked protected literal of length ${literal.length}.`,
      );
    }
  }
}

function isSameOrInside(folder: string, candidate: string): boolean {
  const rel = relative(folder, candidate);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * The Windows half of `assertFileMode`. Windows has no POSIX permission bits: Node reports every
 * file and folder as 0o666 (0o444 when marked read-only), whatever its ACL says. Who may open a
 * file there is decided by the ACL it inherits from the folder it is made in; the product sets
 * none of its own and relies on the user's own folders being the user's. So this checks what
 * Windows can show: the file is there; it is a regular file (a folder, when the expected mode
 * has an execute bit, as 0o700 has), not a link that could send what is written elsewhere; and
 * by its real name, past any linked folder on the way, it is inside a test's own private folder
 * (`liveSandboxRootList`, each made in the user's own temporary folder).
 */
async function assertPrivatePlaceOnWindows(filePath: string, expectedMode: number): Promise<void> {
  const wantsFolder = (expectedMode & 0o100) !== 0;
  const what = wantsFolder ? "folder" : "file";
  let info: Stats;
  try {
    info = await lstat(filePath);
  } catch (error) {
    throw new InvariantViolationError(
      "file-mode",
      `Expected a private ${what} at "${filePath}", but there is none (${(error as NodeJS.ErrnoException).code ?? String(error)}).`,
    );
  }
  if (info.isSymbolicLink()) {
    throw new InvariantViolationError(
      "file-mode",
      `Expected "${filePath}" to be a private ${what}, but it is a link.`,
    );
  }
  if (wantsFolder ? !info.isDirectory() : !info.isFile()) {
    throw new InvariantViolationError(
      "file-mode",
      `Expected "${filePath}" to be a private ${what}, but it is ${wantsFolder ? "not a folder" : "not a regular file"}.`,
    );
  }
  const real = await realpath(filePath);
  for (const root of liveSandboxRootList()) {
    const realRoot = await realpath(root).catch(() => null);
    if (realRoot !== null && isSameOrInside(realRoot, real)) return;
  }
  throw new InvariantViolationError(
    "file-mode",
    `Expected "${filePath}" (really "${real}") to be in a private folder, but it is not inside a test's private folder.`,
  );
}

/**
 * That a file is private to the user: on POSIX, that its permission bits are exactly
 * `expectedMode` (0o600 for a file, 0o700 for a folder). On Windows, which has no permission
 * bits to read, that it is a real file (or folder) inside a test's own private folder: see
 * `assertPrivatePlaceOnWindows` for why that is what can be shown there.
 */
export async function assertFileMode(filePath: string, expectedMode = 0o600): Promise<void> {
  if (process.platform === "win32") {
    await assertPrivatePlaceOnWindows(filePath, expectedMode);
    return;
  }
  const info = await stat(filePath);
  const actualMode = info.mode & 0o777;
  if (actualMode !== expectedMode) {
    throw new InvariantViolationError(
      "file-mode",
      `Expected "${filePath}" to have mode 0o${expectedMode.toString(8)}, got 0o${actualMode.toString(8)}.`,
    );
  }
}

export function assertZeroAiCalls(
  subject: { llmCalls: number } | { aiCalls: number } | { requests(): readonly unknown[] },
): void {
  if ("requests" in subject && typeof subject.requests === "function") {
    const count = subject.requests().length;
    if (count !== 0) {
      throw new InvariantViolationError(
        "zero-ai-calls",
        `Expected 0 outbound AI HTTP requests, observed ${count}.`,
      );
    }
    return;
  }
  if ("llmCalls" in subject) {
    if (subject.llmCalls !== 0) {
      throw new InvariantViolationError(
        "zero-ai-calls",
        `Expected llmCalls === 0, observed ${subject.llmCalls}.`,
      );
    }
    return;
  }
  if ("aiCalls" in subject) {
    if (subject.aiCalls !== 0) {
      throw new InvariantViolationError(
        "zero-ai-calls",
        `Expected aiCalls === 0, observed ${subject.aiCalls}.`,
      );
    }
    return;
  }
}

export async function assertLocalOnlyFailClosed(
  action: () => Promise<unknown> | unknown,
  cloudStubServer?: { requests(): readonly unknown[] },
): Promise<Error> {
  const beforeCount = cloudStubServer ? cloudStubServer.requests().length : 0;
  let caught: unknown;
  try {
    await action();
  } catch (error) {
    caught = error;
  }
  const afterCount = cloudStubServer ? cloudStubServer.requests().length : 0;
  if (cloudStubServer && afterCount !== beforeCount) {
    throw new InvariantViolationError(
      "local-only-fail-closed",
      `Cloud stub server received ${afterCount - beforeCount} request(s) despite local-only restriction.`,
    );
  }
  if (caught === undefined) {
    throw new InvariantViolationError(
      "local-only-fail-closed",
      "Expected local-only restricted action to fail closed, but it resolved without error.",
    );
  }
  return caught instanceof Error ? caught : new Error(String(caught));
}

export function assertMcpToolPrefix(toolName: string): void {
  if (!/^mcp:[A-Za-z0-9_-]+\.[A-Za-z0-9._-]+$/.test(toolName)) {
    throw new InvariantViolationError(
      "mcp-tool-prefix",
      `Invalid prefixed MCP tool name "${toolName}"; expected "mcp:<serverId>.<toolName>".`,
    );
  }
  const dotIndex = toolName.indexOf(".");
  const prefixPart = toolName.slice(4, dotIndex);
  if (prefixPart.includes(":")) {
    throw new InvariantViolationError(
      "mcp-tool-prefix",
      `Invalid prefixed MCP tool name "${toolName}"; serverId must not contain ':'.`,
    );
  }
}

function scanOutboundKeys(value: unknown, trail: string[]): void {
  if (typeof value !== "object" || value === null) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      scanOutboundKeys(value[i], [...trail, `[${i}]`]);
    }
    return;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_OUTBOUND_KEYS_NORMALIZED.has(normalizeKey(key))) {
      const pathStr = [...trail, key].join(".");
      throw new InvariantViolationError(
        "outbound-sanitization",
        `Forbidden private/secret key "${pathStr}" present in outbound payload.`,
      );
    }
    scanOutboundKeys(nested, [...trail, key]);
  }
}

export function assertSanitizedOutboundPayload(payload: unknown): void {
  scanOutboundKeys(payload, []);
  const serialized = typeof payload === "string" ? payload : JSON.stringify(payload ?? null);
  if (INLINE_IMAGE_DATA_URL_RE.test(serialized)) {
    throw new InvariantViolationError(
      "outbound-sanitization",
      "Outbound payload contains an unredacted inline data:image base64 URI.",
    );
  }
  assertNoSecretsInOutput(serialized);
}

export function assertValidResolutionTier(
  tier: string,
  mode: "v1_semantic_bridge" | "v2_interface_contract" = "v2_interface_contract",
): void {
  const allowed = mode === "v1_semantic_bridge" ? V1_RESOLUTION_TIERS : V2_RESOLUTION_TIERS;
  if (!allowed.has(tier)) {
    throw new InvariantViolationError(
      "resolution-tier",
      `Unexpected resolution tier "${tier}" for mode "${mode}". Allowed: ${[...allowed].join(", ")}.`,
    );
  }
}

/** A note's excerpt as `MemoryStore.save` keeps it: its first 240 characters (src/core/memory.ts). */
export const STORED_EXCERPT_LIMIT = 240;

/**
 * Throws unless every note a test expects to be withheld for a path in its excerpt was
 * stored whole. One cut at the store's limit may have lost that path, and the test would
 * then pass while checking nothing. Paths grow with the temporary folder, which on Windows
 * sits deep in the profile (`C:\Users\<name>\AppData\Local\Temp\...`).
 */
export function assertExcerptsStoredWhole(
  notes: readonly { text: string; sourceExcerpt?: string }[],
): void {
  for (const note of notes) {
    if ((note.sourceExcerpt ?? "").length >= STORED_EXCERPT_LIMIT) {
      throw new InvariantViolationError(
        "excerpt-stored-whole",
        `The excerpt of "${note.text}" reached the store's ${STORED_EXCERPT_LIMIT}-character limit and may have been cut; shorten it so the path it tests is kept.`,
      );
    }
  }
}
