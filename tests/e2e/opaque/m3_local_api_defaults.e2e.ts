import { generateKeyPairSync } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { networkInterfaces } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { REPO_ROOT, CONTRACT_TARGETS, probeContractTarget, probeTargetModule } from "../helpers/contractProbe.ts";
import { startIsolatedDaemon } from "./helpers/daemonDriver.ts";
import { hasIpv6Loopback } from "./helpers/envCapabilities.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";
import {
  createMcpHttpDriver,
  generateMtlsFixtures,
  httpRequestRaw,
  openSseClient,
} from "./helpers/networkDrivers.ts";
import { settingsPageMarkup } from "../helpers/settingsPageMarkup.ts";

interface LocalApiServerLike {
  readonly baseUrl: string;
  readonly url: string;
  start(): Promise<void>;
  stop(): Promise<void>;
  emitEvent(eventName: string, data?: Record<string, unknown>): void;
}

interface LocalApiModuleLike extends Record<string, unknown> {
  LocalApiServer?: new (options: Record<string, unknown>) => LocalApiServerLike;
}

interface McpServerLike {
  readonly baseUrl: string;
  readonly url: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface McpServerModuleLike extends Record<string, unknown> {
  McpServer?: new (options: Record<string, unknown>) => McpServerLike;
}

interface A2aTransportLike {
  readonly url: string;
  start(): Promise<{ url: string; port: number }>;
  close(): Promise<void>;
}

interface A2aTransportModuleLike extends Record<string, unknown> {
  A2aTransport?: new (options: Record<string, unknown>) => A2aTransportLike;
}

interface A2aAgentCardModuleLike extends Record<string, unknown> {
  A2aTaskBroker?: new (options: Record<string, unknown>) => {
    enabled: boolean;
  };
  buildAstraAgentCard?: (options: Record<string, unknown>) => Record<string, unknown>;
  startA2aLanServer?: (options: Record<string, unknown>) => Promise<{
    url: string;
    port: number;
    close(): Promise<void>;
  }>;
}

interface WyomingBridgeServerLike {
  start(): Promise<{ host: string; port: number }>;
  address(): { host: string; port: number } | null;
  stop(): Promise<void>;
}

interface WyomingModuleLike extends Record<string, unknown> {
  WyomingBridgeServer?: new (options?: Record<string, unknown>) => WyomingBridgeServerLike;
}

interface HaPluginModuleLike extends Record<string, unknown> {
  createHomeAssistantMqttPlugin?: (deps?: Record<string, unknown>) => {
    wyomingBridge: unknown;
  };
}

interface ConfigModuleLike extends Record<string, unknown> {
  ConfigStore?: new (file: string) => {
    readonly value: Record<string, unknown>;
    load(): Promise<Record<string, unknown>>;
  };
}

interface StoreModuleLike extends Record<string, unknown> {
  HerStore?: new (dbPath: string) => {
    ensureM2Tables(): void;
    close(): void;
  };
}

interface MemoryModuleLike extends Record<string, unknown> {
  MemoryStore?: new (filePath: string, store?: unknown) => {
    load(): Promise<void>;
    save(input: Record<string, unknown>): Promise<{ memory: { id: string; text: string } }>;
  };
}

interface EpisodicModuleLike extends Record<string, unknown> {
  EpisodicGraph?: new (store: unknown) => {
    recordEpisode(input: Record<string, unknown>): void;
  };
}

interface ExclusionModuleLike extends Record<string, unknown> {
  ExclusionPolicy?: new (options: Record<string, unknown>) => unknown;
}

interface EventBusModuleLike extends Record<string, unknown> {
  LocalEventBus?: new (options: Record<string, unknown>) => {
    isEnabled(): boolean;
    dispose(): void;
  };
}

interface AgentQueueModuleLike extends Record<string, unknown> {
  AgentQueueManager?: new (options: Record<string, unknown>) => {
    listSync(): unknown[];
  };
}

interface WorkflowRecorderModuleLike extends Record<string, unknown> {
  WorkflowRecorder?: new (options: Record<string, unknown>) => {
    recordFromDemoEvents(
      options: Record<string, unknown>,
      events: readonly Record<string, unknown>[],
    ): Promise<Record<string, unknown>>;
    save(spec: Record<string, unknown>): Promise<unknown>;
    list(): Promise<unknown[]>;
  };
}

interface WorkflowRunnerModuleLike extends Record<string, unknown> {
  WorkflowRunner?: new (options: Record<string, unknown>) => {
    execute(id: string, params?: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
}

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

function makeEd25519KeyPair(): { publicKey: string; privateKey: string } {
  return generateKeyPairSync("ed25519", {
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function findListenerEnabledFlag(
  config: Record<string, unknown>,
  keys: readonly string[],
): boolean | undefined {
  const containers: Record<string, unknown>[] = [config];
  const listeners = asRecord(config["listeners"]);
  if (listeners) containers.push(listeners);
  const ecosystem = asRecord(config["ecosystem"]);
  if (ecosystem) containers.push(ecosystem);
  const services = asRecord(config["services"]);
  if (services) containers.push(services);

  for (const container of containers) {
    for (const key of keys) {
      const entry = asRecord(container[key]);
      if (entry && typeof entry["enabled"] === "boolean") {
        return entry["enabled"];
      }
      if (typeof container[key] === "boolean") {
        return container[key];
      }
    }
  }
  return undefined;
}

const DOC_NEGATION_RE =
  /\b(?:disabled|rejected|refused|removed|blocked|disallowed|forbidden|prohibited|denied|eliminated|deprecated|unsupported|omitted|disallows?|rejects?|refuses?|blocks?|forbids?|prohibits?|denies?|removes?|disables?|omits?|rejecting|refusing|blocking|disabling|forbidding|prohibiting|disallowing|fails?[- ]closed|(?:is|are|stays?|remains?|kept|turned|switched|defaults?\s+to|defaulting\s+to)\s+off|off\s+by\s+default|(?:no\s+longer|never|not|does\s+not|doesn't|cannot|can't|won't|will\s+not)(?:\s+\w+){0,4}\s+(?:supports?|allows?|enables?|exposes?|permits?|accepts?|handles?|serves?|provides?|offers?|executes?|implements?|triggers?|submits?|routes?|binds?|starts?|runs?|has|have|supported|allowed|enabled|exposed|permitted|available|accepted|handled|served|provided|offered|executed|implemented)|strictly\s+read-only|read-only\s+only)\b/i;

const DOC_LEADING_NO_RE =
  /(?:^|[\s(])no\s+(?:stale\s+claims\s+of\s+|(?:support|route|routes|endpoint|endpoints|handler|handlers)\s+for\s+|longer\s+(?:supports?|allows?|enables?|exposes?|permits?|accepts?|handles?|serves?|provides?|offers?|executes?|implements?|runs?)\s+|(?:plain[- ]?http|unauthenticated|write\s+routes?|task\s+submission|workflow\s+triggers?|workflow\s+execution)\b)/i;

const DOC_CLAUSE_PREDICATE_RE =
  /\b(?:is|are|was|were|supports?|allows?|enables?|exposes?|permits?|accepts?|handles?|serves?|provides?|offers?|executes?|implements?|submits?|enabled|disabled|removed|rejected|blocked|denied|deprecated|unsupported|omitted|disallows?|rejects?|refuses?|blocks?|forbids?|prohibits?|denies?|removes?|disables?|omits?|fails?)\b|(?<!\/)(?<!\bworkflow\s)\b(?:triggers?|runs?)\b|(?:is|are|stays?|remains?|kept|turned|switched|defaults?\s+to|defaulting\s+to)\s+off\b|\boff\s+by\s+default\b/i;

const DOC_AFFIRMATIVE_RE =
  /\b(?:supports?|allows?|enables?|exposes?|permits?|accepts?|handles?|serves?|provides?|offers?|executes?|implements?|submits?|active|live|enabled|implemented|supported|allowed|exposed|available)\b|(?<!\/)(?<!\bworkflow\s)\b(?:triggers?|runs?)\b/i;

const DOC_CONTRAST_SEP_RE = /^(?:,\s*|\s+)\b(?:whereas|but|while|however)\b(?:,\s*|\s+)/i;

function splitMajorDocSegments(line: string): string[] {
  const segments: string[] = [];
  let parenDepth = 0;
  let inBacktick = false;
  let segStart = 0;

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "`" && (inBacktick || line.indexOf("`", i + 1) !== -1)) {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (parenDepth !== 0) continue;

    if (
      i > segStart &&
      (line[i - 1] === "." || line[i - 1] === "!" || line[i - 1] === "?") &&
      /\s/.test(ch ?? "")
    ) {
      segments.push(line.slice(segStart, i));
      let next = i + 1;
      while (next < line.length && /\s/.test(line[next] ?? "")) next += 1;
      segStart = next;
      i = next - 1;
      continue;
    }

    if (ch === ";" && (i + 1 === line.length || /\s/.test(line[i + 1] ?? ""))) {
      segments.push(line.slice(segStart, i));
      let next = i + 1;
      while (next < line.length && /\s/.test(line[next] ?? "")) next += 1;
      segStart = next;
      i = next - 1;
      continue;
    }

    if (ch === "," || /\s/.test(ch ?? "")) {
      const contrastMatch = DOC_CONTRAST_SEP_RE.exec(line.slice(i));
      if (contrastMatch) {
        segments.push(line.slice(segStart, i));
        const next = i + contrastMatch[0].length;
        segStart = next;
        i = next - 1;
      }
    }
  }

  segments.push(line.slice(segStart));
  return segments;
}

function splitCommaSplices(segment: string): string[] {
  const clauses: string[] = [];
  let parenDepth = 0;
  let inBacktick = false;
  let segStart = 0;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === "`" && (inBacktick || segment.indexOf("`", i + 1) !== -1)) {
      inBacktick = !inBacktick;
      continue;
    }
    if (inBacktick) continue;
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (parenDepth === 0 && ch === ",") {
      const left = segment.slice(segStart, i);
      const right = segment.slice(i + 1);
      if (DOC_CLAUSE_PREDICATE_RE.test(left) && DOC_CLAUSE_PREDICATE_RE.test(right)) {
        clauses.push(left);
        segStart = i + 1;
      }
    }
  }

  clauses.push(segment.slice(segStart));
  return clauses;
}

function splitDocClauses(line: string): string[] {
  const clauses: string[] = [];
  for (const segment of splitMajorDocSegments(line)) {
    for (const part of splitCommaSplices(segment)) {
      const trimmed = part.trim();
      if (trimmed) clauses.push(trimmed);
    }
  }
  return clauses;
}

function splitMarkdownTableCells(trimmedLine: string): string[] {
  const inner = trimmedLine.replace(/^\|/, "").replace(/\|$/, "");
  const cells: string[] = [];
  let inBacktick = false;
  let segStart = 0;

  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "`" && (inBacktick || inner.indexOf("`", i + 1) !== -1)) {
      inBacktick = !inBacktick;
      continue;
    }
    if (!inBacktick && ch === "|") {
      cells.push(inner.slice(segStart, i).trim());
      segStart = i + 1;
    }
  }

  cells.push(inner.slice(segStart).trim());
  return cells;
}

function unfoldDocProseLines(content: string): string[] {
  const rawLines = content.split(/\r?\n/);
  const logicalLines: string[] = [];
  let yamlBlock: { indent: number; lines: string[] } | null = null;
  let proseBuffer: string[] = [];

  const flushProse = (): void => {
    if (proseBuffer.length > 0) {
      logicalLines.push(proseBuffer.join(" "));
      proseBuffer = [];
    }
  };

  const flushYamlLines = (): void => {
    if (yamlBlock && yamlBlock.lines.length > 0) {
      logicalLines.push(yamlBlock.lines.join(" "));
      yamlBlock.lines = [];
    }
  };

  for (const rawLine of rawLines) {
    const normalized = rawLine.replace(/^\t+/, (tabs) => "  ".repeat(tabs.length));
    const indent = /^( *)/.exec(normalized)?.[1]?.length ?? 0;
    const trimmed = normalized.trim();

    if (yamlBlock) {
      if (trimmed === "") {
        flushYamlLines();
        logicalLines.push("");
        continue;
      }
      if (indent > yamlBlock.indent) {
        yamlBlock.lines.push(trimmed);
        continue;
      }
      flushYamlLines();
      yamlBlock = null;
    }

    if (/^[A-Za-z0-9_.-]+:\s*[>|][+-]?\d*\s*$/.test(trimmed)) {
      flushProse();
      logicalLines.push(normalized);
      yamlBlock = { indent, lines: [] };
      continue;
    }

    const isStructuredOrBreak =
      trimmed === "" ||
      trimmed.startsWith("|") ||
      trimmed.startsWith(">") ||
      trimmed.startsWith("```") ||
      /^#{1,6}\s/.test(trimmed) ||
      /^( *)(?:[-*+]|\d+[.)])\s+/.test(normalized) ||
      /^[A-Za-z0-9_.-]+:(?:\s|$)/.test(trimmed);

    if (isStructuredOrBreak) {
      flushProse();
      logicalLines.push(normalized);
      continue;
    }

    proseBuffer.push(trimmed);
  }

  flushYamlLines();
  flushProse();
  return logicalLines;
}

function findPositiveDocClaims(content: string, claimPattern: RegExp): string[] {
  const positives: string[] = [];
  let negatedListState: { headerIndent: number; seenItem: boolean } | null = null;

  for (const rawLine of unfoldDocProseLines(content)) {
    const normalizedLine = rawLine.replace(/^\t+/, (tabs) => "  ".repeat(tabs.length));
    const trimmed = normalizedLine.trim();

    if (trimmed === "") {
      if (negatedListState?.seenItem) {
        negatedListState = null;
      }
      continue;
    }

    if (trimmed.startsWith("|")) {
      negatedListState = null;
      const cells = splitMarkdownTableCells(trimmed);
      if (cells.every((cell) => /^:?-{2,}:?$/.test(cell) || cell === "")) {
        continue;
      }
      for (let cellIdx = 0; cellIdx < cells.length; cellIdx += 1) {
        const cell = cells[cellIdx] ?? "";
        const rowNegatedElsewhere = cells.some(
          (other, idx) =>
            idx !== cellIdx && (DOC_NEGATION_RE.test(other) || DOC_LEADING_NO_RE.test(other)),
        );
        for (const clause of splitDocClauses(cell)) {
          if (!claimPattern.test(clause)) continue;
          if (DOC_NEGATION_RE.test(clause) || DOC_LEADING_NO_RE.test(clause)) continue;
          if (!DOC_AFFIRMATIVE_RE.test(clause) && rowNegatedElsewhere) continue;
          positives.push(clause);
        }
      }
      continue;
    }

    const bulletMatch = /^( *)(?:[-*+]|\d+[.)])\s+(.*)$/.exec(normalizedLine);
    if (bulletMatch) {
      const bulletIndent = bulletMatch[1]?.length ?? 0;
      const bulletBody = bulletMatch[2] ?? "";
      const underNegatedHeader =
        negatedListState !== null && bulletIndent > negatedListState.headerIndent;

      if (underNegatedHeader && negatedListState) {
        negatedListState = { headerIndent: negatedListState.headerIndent, seenItem: true };
      }

      for (const clause of splitDocClauses(rawLine)) {
        if (!claimPattern.test(clause)) continue;
        if (DOC_NEGATION_RE.test(clause) || DOC_LEADING_NO_RE.test(clause)) continue;
        if (underNegatedHeader && !DOC_AFFIRMATIVE_RE.test(clause)) continue;
        positives.push(clause);
      }

      if (/:\s*(?:\*{1,2}|_{1,2})?\s*$/.test(trimmed)) {
        if (DOC_NEGATION_RE.test(bulletBody) || DOC_LEADING_NO_RE.test(bulletBody)) {
          negatedListState = { headerIndent: bulletIndent, seenItem: false };
        } else {
          negatedListState = null;
        }
      } else if (!underNegatedHeader) {
        negatedListState = null;
      }
      continue;
    }

    negatedListState = null;
    for (const clause of splitDocClauses(rawLine)) {
      if (!claimPattern.test(clause)) continue;
      if (DOC_NEGATION_RE.test(clause) || DOC_LEADING_NO_RE.test(clause)) continue;
      positives.push(clause);
    }

    if (
      /:\s*(?:\*{1,2}|_{1,2})?\s*$/.test(trimmed) &&
      (DOC_NEGATION_RE.test(trimmed) || DOC_LEADING_NO_RE.test(trimmed))
    ) {
      negatedListState = { headerIndent: -1, seenItem: false };
    }
  }

  return positives;
}

type ListenerToggleId = "localApi" | "mcpServer" | "a2a" | "wyoming";

interface ListenerToggleControl {
  tag: string;
  contextText: string;
  checkedByDefault: boolean;
}

function extractListenerToggleControls(settingsHtml: string): ListenerToggleControl[] {
  const controls: ListenerToggleControl[] = [];

  const isCheckedInput = (tag: string): boolean => {
    const hasCheckedAttr =
      /(?:^|\s)checked(?=\s|=|\/?>|$)/i.test(tag) &&
      !/(?:^|\s)checked\s*=\s*["']?false["']?(?=\s|\/?>|$)/i.test(tag);
    const hasAriaCheckedTrue = /\baria-checked\s*=\s*["']true["']/i.test(tag);
    return hasCheckedAttr || hasAriaCheckedTrue;
  };

  const labelBlocks = [...settingsHtml.matchAll(/<label\b[^>]*>[\s\S]*?<\/label>/gi)];
  const findEnclosingLabel = (idx: number): string => {
    for (const match of labelBlocks) {
      if (match.index === undefined) continue;
      const start = match.index;
      const end = start + match[0].length;
      if (idx >= start && idx < end) {
        return match[0];
      }
    }
    return "";
  };

  for (const match of settingsHtml.matchAll(/<input\b[^>]*>/gi)) {
    const tag = match[0];
    if (/\bid\s*=\s*["']mcp-url["']/i.test(tag)) continue;
    const isToggleInput =
      /\btype\s*=\s*["']checkbox["']/i.test(tag) || /\brole\s*=\s*["']switch["']/i.test(tag);
    if (!isToggleInput) continue;

    const labelText = match.index !== undefined ? findEnclosingLabel(match.index) : "";
    const labelHasOtherInputs =
      labelText.length > 0 && (labelText.match(/<input\b/gi)?.length ?? 0) > 1;
    const contextText = labelHasOtherInputs ? tag : `${tag} ${labelText}`;
    controls.push({
      tag,
      contextText,
      checkedByDefault: isCheckedInput(tag),
    });
  }

  for (const match of settingsHtml.matchAll(/<button\b[^>]*\brole\s*=\s*["']switch["'][^>]*>/gi)) {
    const tag = match[0];
    const labelText = match.index !== undefined ? findEnclosingLabel(match.index) : "";
    controls.push({
      tag,
      contextText: `${tag} ${labelText}`,
      checkedByDefault: /\baria-checked\s*=\s*["']true["']/i.test(tag),
    });
  }

  return controls;
}

function isRfc1918Ipv4(ip: string): boolean {
  const parts = ip.split(".").map((n) => Number(n));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function findLocalPrivateLanIpv4(): string | null {
  const ifaces = networkInterfaces();
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === "IPv4" && !entry.internal && isRfc1918Ipv4(entry.address)) {
        return entry.address;
      }
    }
  }
  return null;
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

describe("E2E-M2 F13: Safe Listener Defaults & Strictly Read-Only Local API", () => {
  it("[Tier 1][F13] default AstraDaemon boot starts zero TCP listeners and defaults Local API, MCP, A2A, and Wyoming to Off", async () => {
    const env = await makeIsolatedEnv("f13-t1-default-boot");
    const daemon = await startIsolatedDaemon(env, { mode: "subprocess" });

    const health = await daemon.rpc<{ ok?: boolean; pid?: number }>("health");
    expect(health.ok).toBe(true);

    const sockets = await daemon.listListeningTcpSockets();
    expect(sockets).toEqual([]);

    const ecoHealth = await daemon.rpc<{ apiUrl?: string | null; mcpUrl?: string | null }>(
      "ecosystem.health",
    );
    expect(ecoHealth.apiUrl ?? null).toBeNull();
    expect(ecoHealth.mcpUrl ?? null).toBeNull();

    const haManifestRaw = await readFile(
      resolve(REPO_ROOT, "plugins/home-assistant-mqtt/manifest.json"),
      "utf8",
    );
    const haManifest = JSON.parse(haManifestRaw) as { defaultEnabled?: boolean };
    expect(haManifest.defaultEnabled).toBe(false);

    const cfgMod = await probeTargetModule<ConfigModuleLike>(
      "src/core/config.ts",
      "ConfigStore",
      ["ConfigStore"],
    );
    if (!cfgMod.ConfigStore) throw new Error("Missing ConfigStore export.");
    // The daemon above left its settings sealed. A store on a folder of its own reads the
    // defaults a new install has, which is what is asked about here.
    const cfgStore = new cfgMod.ConfigStore(join(env.dataDir, "defaults-only", "config.json"));
    const defaultCfg = await cfgStore.load();

    const wave2 = asRecord(defaultCfg["wave2"]);
    expect(wave2?.["enabledPlugins"]).toEqual([]);
    const devices = asRecord(defaultCfg["devices"]);
    expect(devices?.["station"]).toBe(false);
    const tier10 = asRecord(defaultCfg["tier10"]);
    expect(tier10?.["stationFederation"]).toBe(false);

    // M3 requirement: explicit config defaults for Local API, MCP server, A2A, and Wyoming all Off
    expect(findListenerEnabledFlag(defaultCfg, ["localApi", "localApiServer"])).toBe(false);
    expect(findListenerEnabledFlag(defaultCfg, ["mcpServer", "outboundMcp"])).toBe(false);
    expect(findListenerEnabledFlag(defaultCfg, ["a2a", "a2aServer", "a2aTransport"])).toBe(false);
    expect(findListenerEnabledFlag(defaultCfg, ["wyoming", "wyomingBridge"])).toBe(false);

    // M3 requirement: Settings UI exposes opt-in toggle controls for listeners/LAN and keeps all Off by default
    const settingsHtml = await settingsPageMarkup(REPO_ROOT);
    const toggleControls = extractListenerToggleControls(settingsHtml);
    const requiredListenerPatterns: Array<{ id: ListenerToggleId; pattern: RegExp }> = [
      { id: "localApi", pattern: /local[-_ ]?api/i },
      { id: "mcpServer", pattern: /mcp[-_ ]?server|outbound[-_ ]?mcp/i },
      { id: "a2a", pattern: /a2a/i },
      { id: "wyoming", pattern: /wyoming/i },
    ];
    for (const listener of requiredListenerPatterns) {
      const matches = toggleControls.filter((ctrl) => listener.pattern.test(ctrl.contextText));
      expect(
        matches.length,
        `settings.html must expose an opt-in checkbox/toggle control for ${listener.id}`,
      ).toBeGreaterThan(0);
    }
    for (const ctrl of toggleControls) {
      if (
        /local[-_ ]?api|mcp[-_ ]?server|outbound[-_ ]?mcp|a2a|wyoming|allow[-_ ]?lan/i.test(
          ctrl.contextText,
        )
      ) {
        expect(
          ctrl.checkedByDefault,
          `Settings listener toggle must default unchecked: ${ctrl.tag}`,
        ).toBe(false);
      }
    }
  });

  it("[Tier 1][F13] LocalApiServer and McpServer bind loopback-only (127.0.0.1 and ::1 when available) when enabled", async () => {
    const env = await makeIsolatedEnv("f13-t1-loopback");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    if (typeof apiMod.LocalApiServer !== "function" || typeof mcpMod.McpServer !== "function") {
      throw new Error("Missing LocalApiServer or McpServer constructor.");
    }

    const apiToken = "f13-loopback-api-token";
    const mcpToken = "f13-loopback-mcp-token";

    const api4 = new apiMod.LocalApiServer({
      port: 0,
      bearerToken: apiToken,
      dataDir: env.dataDir,
    });
    env.onDispose(() => api4.stop());
    await api4.start();
    expect(api4.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const health4 = await httpRequestRaw<{ ok?: boolean }>(`${api4.baseUrl}/v1/health`, {
      bearerToken: apiToken,
    });
    expect(health4.status).toBe(200);
    expect(health4.json().ok).toBe(true);

    const mcp4 = new mcpMod.McpServer({
      transport: "http",
      port: 0,
      bearerToken: mcpToken,
      dataDir: env.dataDir,
    });
    env.onDispose(() => mcp4.stop());
    await mcp4.start();
    expect(mcp4.baseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    const mcpDriver4 = createMcpHttpDriver(mcp4.baseUrl, { bearerToken: mcpToken });
    env.onDispose(() => mcpDriver4.close());
    const init4 = await mcpDriver4.initialize();
    expect(init4.status).toBe(200);
    const list4 = await mcpDriver4.rpc("tools/list");
    expect(list4.status).toBe(200);
    const tools4 = (asRecord(list4.body["result"])?.["tools"] ?? []) as unknown[];
    expect(Array.isArray(tools4) && tools4.length).toBeGreaterThan(0);

    const ipv6 = await hasIpv6Loopback();
    if (ipv6.available) {
      const api6 = new apiMod.LocalApiServer({
        host: "::1",
        port: 0,
        bearerToken: apiToken,
        dataDir: env.dataDir,
      });
      env.onDispose(() => api6.stop());
      await api6.start();
      expect(api6.baseUrl).toMatch(/^http:\/\/\[::1\]:\d+$/);

      const health6 = await httpRequestRaw<{ ok?: boolean }>(`${api6.baseUrl}/v1/health`, {
        bearerToken: apiToken,
      });
      expect(health6.status).toBe(200);
      expect(health6.json().ok).toBe(true);

      const mcp6 = new mcpMod.McpServer({
        transport: "http",
        host: "::1",
        port: 0,
        bearerToken: mcpToken,
        dataDir: env.dataDir,
      });
      env.onDispose(() => mcp6.stop());
      await mcp6.start();
      expect(mcp6.baseUrl).toMatch(/^http:\/\/\[::1\]:\d+$/);

      const mcpDriver6 = createMcpHttpDriver(mcp6.baseUrl, { bearerToken: mcpToken });
      env.onDispose(() => mcpDriver6.close());
      const init6 = await mcpDriver6.initialize();
      expect(init6.status).toBe(200);
    }
  });

  it("[Tier 1][F13] A2aTransport and WyomingBridgeServer stay off without opt-in and bind loopback cleanly when explicitly enabled", async () => {
    const env = await makeIsolatedEnv("f13-t1-lan-optin");
    const a2aCardMod = await probeTargetModule<A2aAgentCardModuleLike>(
      "src/core/a2aAgentCard.ts",
      "A2aAgentCard",
      ["A2aTaskBroker", "buildAstraAgentCard", "startA2aLanServer"],
    );
    const haMod = await probeTargetModule<HaPluginModuleLike>(
      "plugins/home-assistant-mqtt/index.ts",
      "HomeAssistantMqttPlugin",
      ["createHomeAssistantMqttPlugin"],
    );
    const a2aMod = await probeContractTarget<A2aTransportModuleLike>(CONTRACT_TARGETS.a2aTransport);
    const wyMod = await probeTargetModule<WyomingModuleLike>(
      "plugins/home-assistant-mqtt/wyoming.ts",
      "WyomingBridgeServer",
      ["WyomingBridgeServer"],
    );

    if (
      typeof a2aCardMod.A2aTaskBroker !== "function" ||
      typeof a2aCardMod.buildAstraAgentCard !== "function" ||
      typeof haMod.createHomeAssistantMqttPlugin !== "function" ||
      typeof a2aMod.A2aTransport !== "function" ||
      typeof wyMod.WyomingBridgeServer !== "function"
    ) {
      throw new Error("Missing expected A2A or Wyoming exports.");
    }

    const card = a2aCardMod.buildAstraAgentCard({ url: "https://127.0.0.1:47910" });
    const broker = new a2aCardMod.A2aTaskBroker({ card });
    expect(broker.enabled).toBe(false);

    const plugin = haMod.createHomeAssistantMqttPlugin({});
    expect(plugin.wyomingBridge).toBeNull();

    const fixtures = await generateMtlsFixtures(join(env.tmpDir, "mtls"));
    const keys = makeEd25519KeyPair();
    const a2aLoopback = new a2aMod.A2aTransport({
      nodeId: "node-loopback",
      host: "127.0.0.1",
      port: 0,
      mode: "https",
      privateKeyPem: keys.privateKey,
      publicKeyPem: keys.publicKey,
      bearerToken: "f13-a2a-token",
      tls: {
        certPem: fixtures.serverCertPem,
        keyPem: fixtures.serverKeyPem,
        caPem: fixtures.caCertPem,
        requestCert: true,
      },
    });
    env.onDispose(() => a2aLoopback.close());
    const startedA2a = await a2aLoopback.start();
    expect(startedA2a.url).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);

    const wyLoopback = new wyMod.WyomingBridgeServer({
      host: "127.0.0.1",
      port: 0,
      authToken: "f13-wy-token",
    });
    env.onDispose(() => wyLoopback.stop());
    const startedWy = await wyLoopback.start();
    expect(startedWy.host).toBe("127.0.0.1");
    expect(startedWy.port).toBeGreaterThan(0);

    // Explicit lanOptIn: true succeeds cleanly on loopback and on an active private LAN interface (when present)
    const lanHost = findLocalPrivateLanIpv4() ?? "127.0.0.1";
    const a2aLanOptIn = new a2aMod.A2aTransport({
      nodeId: "node-lan-optin",
      host: lanHost,
      port: 0,
      mode: "https",
      lanOptIn: true,
      privateKeyPem: keys.privateKey,
      publicKeyPem: keys.publicKey,
      bearerToken: "f13-a2a-token",
      tls: {
        certPem: fixtures.serverCertPem,
        keyPem: fixtures.serverKeyPem,
        caPem: fixtures.caCertPem,
        requestCert: true,
      },
    });
    env.onDispose(() => a2aLanOptIn.close());
    const startedLanA2a = await a2aLanOptIn.start();
    expect(startedLanA2a.url).toMatch(new RegExp(`^https://${lanHost.replaceAll(".", "\\.")}:\\d+$`));

    const wyLanOptIn = new wyMod.WyomingBridgeServer({
      host: lanHost,
      port: 0,
      lanOptIn: true,
      authToken: "f13-wy-token",
    });
    env.onDispose(() => wyLanOptIn.stop());
    const startedLanWy = await wyLanOptIn.start();
    expect(startedLanWy.host).toBe(lanHost);
    expect(startedLanWy.port).toBeGreaterThan(0);
  });

  it("[Tier 1][F13] LocalApiServer serves strictly read-only GET, search, and SSE routes with exclusions and secret scrubbing", async () => {
    const env = await makeIsolatedEnv("f13-t1-readonly-routes");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const storeMod = await probeContractTarget<StoreModuleLike>(CONTRACT_TARGETS.store);
    const memMod = await probeContractTarget<MemoryModuleLike>(CONTRACT_TARGETS.memory);
    const epMod = await probeContractTarget<EpisodicModuleLike>(CONTRACT_TARGETS.episodic);
    const exclMod = await probeContractTarget<ExclusionModuleLike>(CONTRACT_TARGETS.exclusionPolicy);
    const busMod = await probeTargetModule<EventBusModuleLike>(
      "src/core/eventBus.ts",
      "LocalEventBus",
      ["LocalEventBus"],
    );
    const wfRecMod = await probeContractTarget<WorkflowRecorderModuleLike>(
      CONTRACT_TARGETS.workflowRecorder,
    );
    const queueMod = await probeContractTarget<AgentQueueModuleLike>(CONTRACT_TARGETS.agentQueue);

    if (
      !apiMod.LocalApiServer ||
      !storeMod.HerStore ||
      !memMod.MemoryStore ||
      !epMod.EpisodicGraph ||
      !exclMod.ExclusionPolicy ||
      !busMod.LocalEventBus ||
      !wfRecMod.WorkflowRecorder ||
      !queueMod.AgentQueueManager
    ) {
      throw new Error("Missing required LocalApiServer dependencies.");
    }

    const store = new storeMod.HerStore(join(env.dataDir, "her.db"));
    store.ensureM2Tables();
    env.onDispose(() => store.close());

    const memory = new memMod.MemoryStore(join(env.dataDir, "memory.json"), store);
    await memory.load();
    const episodic = new epMod.EpisodicGraph(store);
    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: env.homeDir,
      workspace: env.workspaceDir,
      paths: ["~/finance/**"],
    });
    const eventBus = new busMod.LocalEventBus({ enabled: true });
    env.onDispose(() => eventBus.dispose());

    const wfRecorder = new wfRecMod.WorkflowRecorder({ dataDir: env.dataDir });
    const wfSpec = await wfRecorder.recordFromDemoEvents(
      { id: "wf-readonly-list", name: "Read-only listed workflow" },
      [{ action: "inspect", command: "echo ok", capability: "workflow.step" }],
    );
    await wfRecorder.save(wfSpec);
    const agentQueue = new queueMod.AgentQueueManager({ dataDir: env.dataDir });

    const leakedSecret = "sk-ant-api03-TESTSECRETVALUE1234567890ABCDEF";
    const pubMem = await memory.save({
      kind: "fact",
      text: `Public f13_probe note with token ${leakedSecret}`,
      provenanceClass: "owner_direct",
      tags: ["f13_probe"],
    });
    const exclMem = await memory.save({
      kind: "fact",
      text: "Excluded finance f13_probe record",
      provenanceClass: "owner_direct",
      sourceExcerpt: "~/finance/ledger.csv",
    });
    episodic.recordEpisode({
      kind: "note",
      contextBucket: "work:public",
      activeApp: "editor",
      mode: "active",
      summary: `Episode f13_probe secret ${leakedSecret}`,
    });

    const bearerToken = "f13-readonly-bearer-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken,
      dataDir: env.dataDir,
      memory,
      episodicGraph: episodic,
      exclusionPolicy,
      eventBus,
      workflowRecorder: wfRecorder,
      agentQueue,
      policyContext: { workspace: env.workspaceDir, home: env.homeDir },
    });
    env.onDispose(() => api.stop());
    await api.start();

    const health = await httpRequestRaw<{ ok?: boolean }>(`${api.baseUrl}/v1/health`, { bearerToken });
    expect(health.status).toBe(200);
    expect(health.json().ok).toBe(true);

    const listMem = await httpRequestRaw<{ memories: Array<{ id: string; text: string }> }>(
      `${api.baseUrl}/v1/memory`,
      { bearerToken },
    );
    expect(listMem.status).toBe(200);
    const listIds = listMem.json().memories.map((m) => m.id);
    expect(listIds).toContain(pubMem.memory.id);
    expect(listIds).not.toContain(exclMem.memory.id);
    expect(listMem.bodyText).not.toContain(leakedSecret);

    const getOne = await httpRequestRaw<{ memory?: { id: string } }>(
      `${api.baseUrl}/v1/memory/${pubMem.memory.id}`,
      { bearerToken },
    );
    expect(getOne.status).toBe(200);
    expect(getOne.json().memory?.id).toBe(pubMem.memory.id);

    const getExcluded = await httpRequestRaw(`${api.baseUrl}/v1/memory/${exclMem.memory.id}`, {
      bearerToken,
    });
    expect(getExcluded.status).toBe(404);

    const searchRes = await httpRequestRaw<{
      results: Array<{ id: string }>;
      episodes: Array<{ summary: string }>;
    }>(`${api.baseUrl}/v1/memory/search`, {
      method: "POST",
      bearerToken,
      body: { query: "f13_probe", limit: 10 },
    });
    expect(searchRes.status).toBe(200);
    expect(searchRes.json().results.map((r) => r.id)).toContain(pubMem.memory.id);
    expect(searchRes.json().results.map((r) => r.id)).not.toContain(exclMem.memory.id);
    expect(searchRes.bodyText).not.toContain(leakedSecret);

    const tasksRes = await httpRequestRaw<{ tasks: unknown[] }>(`${api.baseUrl}/v1/tasks`, {
      bearerToken,
    });
    expect(tasksRes.status).toBe(200);
    expect(Array.isArray(tasksRes.json().tasks)).toBe(true);

    const wfRes = await httpRequestRaw<{ workflows: Array<{ id: string }> }>(
      `${api.baseUrl}/v1/workflows`,
      { bearerToken },
    );
    expect(wfRes.status).toBe(200);
    expect(wfRes.json().workflows.map((w) => w.id)).toContain("wf-readonly-list");

    const mcpStatus = await httpRequestRaw(`${api.baseUrl}/v1/mcp`, { bearerToken });
    expect(mcpStatus.status).toBe(200);

    const a2aStatus = await httpRequestRaw(`${api.baseUrl}/v1/a2a`, { bearerToken });
    expect(a2aStatus.status).toBe(200);

    const sse = await openSseClient(`${api.baseUrl}/v1/events`, { bearerToken });
    env.onDispose(() => sse.close());
    expect(sse.status).toBe(200);
    api.emitEvent("f13.test", { note: "ok", secret: leakedSecret });
    const ev = await sse.waitForEvent((e) => e.event === "f13.test", 2_000);
    expect(ev.data).not.toContain(leakedSecret);
    await sse.close();
  });

  it("[Tier 1][F13] docs/api/openapi.yaml and docs/OPEN_SPEC.md describe strictly read-only Local API without mutating endpoints", async () => {
    await makeIsolatedEnv("f13-t1-specs-readonly");

    const openApiRaw = await readFile(resolve(REPO_ROOT, "docs/api/openapi.yaml"), "utf8");
    const openSpecRaw = await readFile(resolve(REPO_ROOT, "docs/OPEN_SPEC.md"), "utf8");

    expect(openApiRaw).toContain("/v1/health:");
    expect(openApiRaw).toContain("/v1/events:");
    expect(openApiRaw).toContain("/v1/memory:");
    expect(openApiRaw).toContain("/v1/memory/{id}:");
    expect(openApiRaw).toContain("/v1/memory/search:");
    expect(openApiRaw).toContain("/v1/tasks:");
    expect(openApiRaw).toContain("/v1/workflows:");
    expect(openApiRaw).toContain("/v1/mcp:");
    expect(openApiRaw).toContain("/v1/a2a:");

    // Must not document mutating task/workflow/command execution as active routes or prose capabilities
    const pathsIdx = openApiRaw.indexOf("\npaths:");
    const openApiProse = pathsIdx >= 0 ? openApiRaw.slice(0, pathsIdx) : openApiRaw;
    const openApiPaths = pathsIdx >= 0 ? openApiRaw.slice(pathsIdx) : "";

    expect(findPositiveDocClaims(openApiProse, /workflow triggers/i)).toEqual([]);
    expect(findPositiveDocClaims(openApiProse, /\brun_command\b/)).toEqual([]);
    expect(openApiPaths).not.toMatch(/\/v1\/workflows\/\{[^}]+\}\/run:/);
    expect(openApiPaths).not.toMatch(/\/v1\/(?:run_command|operate):/);
    expect(openApiPaths).not.toMatch(/operationId:\s*(createTask|runWorkflow)\b/);

    // /v1/tasks section in openapi.yaml must not have a `post:` operation
    const tasksBlockMatch = /\/v1\/tasks:\n([\s\S]*?)(?=\n {2}\/v1\/|\ncomponents:|$)/.exec(
      openApiPaths,
    );
    expect(tasksBlockMatch?.[1]).toBeTruthy();
    expect(tasksBlockMatch?.[1] ?? "").not.toMatch(/^\s{4}post:/m);

    expect(openSpecRaw).toContain("LocalApiServer");
    expect(findPositiveDocClaims(openSpecRaw, /POST\s+\/v1\/tasks\b/)).toEqual([]);
    expect(
      findPositiveDocClaims(openSpecRaw, /POST\s+\/v1\/workflows\/(?::id|\{id\})\/run\b/),
    ).toEqual([]);
    expect(findPositiveDocClaims(openSpecRaw, /task inspection and submission/i)).toEqual([]);
    expect(findPositiveDocClaims(openSpecRaw, /workflow listing and execution/i)).toEqual([]);
    expect(findPositiveDocClaims(openSpecRaw, /\brun_command\b/)).toEqual([]);
  });

  it("[Tier 2][F13] LocalApiServer rejects POST /v1/tasks and leaves AgentQueueManager untouched", async () => {
    const env = await makeIsolatedEnv("f13-t2-reject-post-tasks");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const queueMod = await probeContractTarget<AgentQueueModuleLike>(CONTRACT_TARGETS.agentQueue);
    if (!apiMod.LocalApiServer || !queueMod.AgentQueueManager) {
      throw new Error("Missing LocalApiServer or AgentQueueManager.");
    }

    const agentQueue = new queueMod.AgentQueueManager({ dataDir: env.dataDir });
    const bearerToken = "f13-t2-tasks-token";

    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken,
      dataDir: env.dataDir,
      agentQueue,
      policyContext: { workspace: env.workspaceDir, home: env.homeDir },
    });
    env.onDispose(() => api.stop());
    await api.start();

    const res = await httpRequestRaw(`${api.baseUrl}/v1/tasks`, {
      method: "POST",
      bearerToken,
      body: { title: "unauthorized-task", task: "echo pwned" },
    });

    expect([403, 404, 405]).toContain(res.status);
    expect(agentQueue.listSync()).toEqual([]);
  });

  it("[Tier 2][F13] LocalApiServer rejects POST /v1/workflows/:id/run and executes zero workflow steps", async () => {
    const env = await makeIsolatedEnv("f13-t2-reject-workflow-run");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const wfRecMod = await probeContractTarget<WorkflowRecorderModuleLike>(
      CONTRACT_TARGETS.workflowRecorder,
    );
    const wfRunMod = await probeContractTarget<WorkflowRunnerModuleLike>(
      CONTRACT_TARGETS.workflowRunner,
    );
    if (!apiMod.LocalApiServer || !wfRecMod.WorkflowRecorder || !wfRunMod.WorkflowRunner) {
      throw new Error("Missing LocalApiServer, WorkflowRecorder, or WorkflowRunner.");
    }

    const markerPath = join(env.workspaceDir, "wf-should-not-run.txt");
    const wfRecorder = new wfRecMod.WorkflowRecorder({ dataDir: env.dataDir });
    const wfSpec = await wfRecorder.recordFromDemoEvents(
      { id: "wf-blocked-api", name: "Blocked API Workflow" },
      [{ action: "run", command: `touch "${markerPath}"`, capability: "workflow.step" }],
    );
    await wfRecorder.save(wfSpec);

    let executedCalls = 0;
    const wfRunner = new wfRunMod.WorkflowRunner({
      recorder: wfRecorder,
      dataDir: env.dataDir,
      workspaceDir: env.workspaceDir,
      policyContext: () => ({ workspace: env.workspaceDir, home: env.homeDir }),
      stepExecutor: async () => {
        executedCalls += 1;
        await writeFile(markerPath, "executed", "utf8");
        return { ok: true, output: "ran" };
      },
    });

    const bearerToken = "f13-t2-wf-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken,
      dataDir: env.dataDir,
      workflowRecorder: wfRecorder,
      workflowRunner: wfRunner,
      policyContext: { workspace: env.workspaceDir, home: env.homeDir },
    });
    env.onDispose(() => api.stop());
    await api.start();

    const res = await httpRequestRaw(`${api.baseUrl}/v1/workflows/wf-blocked-api/run`, {
      method: "POST",
      bearerToken,
      body: { params: {} },
    });

    expect([403, 404, 405]).toContain(res.status);
    expect(executedCalls).toBe(0);
    await expect(stat(markerPath)).rejects.toThrow();
  });

  it("[Tier 2][F13] LocalApiServer and McpServer reject run_command and operate routes and tools", async () => {
    const env = await makeIsolatedEnv("f13-t2-reject-exec-routes");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    if (!apiMod.LocalApiServer || !mcpMod.McpServer) {
      throw new Error("Missing LocalApiServer or McpServer.");
    }

    const apiToken = "f13-t2-api-exec-token";
    const mcpToken = "f13-t2-mcp-exec-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken: apiToken,
      dataDir: env.dataDir,
    });
    env.onDispose(() => api.stop());
    await api.start();

    for (const path of ["/v1/run_command", "/v1/operate", "/v1/commands", "/v1/tools/run_command"]) {
      const res = await httpRequestRaw(`${api.baseUrl}${path}`, {
        method: "POST",
        bearerToken: apiToken,
        body: { command: "id" },
      });
      expect([403, 404, 405]).toContain(res.status);
    }

    const mcp = new mcpMod.McpServer({
      transport: "http",
      port: 0,
      bearerToken: mcpToken,
      dataDir: env.dataDir,
    });
    env.onDispose(() => mcp.stop());
    await mcp.start();

    const driver = createMcpHttpDriver(mcp.baseUrl, { bearerToken: mcpToken });
    env.onDispose(() => driver.close());
    await driver.initialize();

    const listRes = await driver.rpc("tools/list");
    const tools = (asRecord(listRes.body["result"])?.["tools"] ?? []) as Array<{ name?: string }>;
    const toolNames = tools.map((t) => t.name);
    expect(toolNames).not.toContain("run_command");
    expect(toolNames).not.toContain("operate");

    for (const toolName of ["run_command", "operate"]) {
      const callRes = await driver.rpc("tools/call", {
        name: toolName,
        arguments: { command: "id" },
      });
      expect(callRes.body["result"]).toBeUndefined();
      const errObj = asRecord(callRes.body["error"]);
      expect(errObj).not.toBeNull();
      expect([-32601, -32602, -32003]).toContain(errObj?.["code"]);
    }
  });

  it("[Tier 2][F13] LocalApiServer and McpServer refuse non-loopback bind hosts", async () => {
    const env = await makeIsolatedEnv("f13-t2-non-loopback-bind");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const mcpMod = await probeContractTarget<McpServerModuleLike>(CONTRACT_TARGETS.mcpServer);
    if (!apiMod.LocalApiServer || !mcpMod.McpServer) {
      throw new Error("Missing LocalApiServer or McpServer.");
    }

    for (const badHost of ["0.0.0.0", "192.168.1.50", "8.8.8.8", "::"]) {
      let api: LocalApiServerLike | null = null;
      let apiErr: unknown;
      try {
        api = new apiMod.LocalApiServer({
          host: badHost,
          port: 0,
          bearerToken: "f13-bad-host-token",
          dataDir: env.dataDir,
        });
        await api.start();
      } catch (err) {
        apiErr = err;
      } finally {
        if (api) await api.stop().catch(() => undefined);
      }
      expect(apiErr).toBeInstanceOf(Error);
      expect((apiErr as Error).message).toMatch(/loopback|refused/i);

      let mcp: McpServerLike | null = null;
      let mcpErr: unknown;
      try {
        mcp = new mcpMod.McpServer({
          transport: "http",
          host: badHost,
          port: 0,
          bearerToken: "f13-bad-host-token",
          dataDir: env.dataDir,
        });
        await mcp.start();
      } catch (err) {
        mcpErr = err;
      } finally {
        if (mcp) await mcp.stop().catch(() => undefined);
      }
      expect(mcpErr).toBeInstanceOf(Error);
      expect((mcpErr as Error).message).toMatch(/loopback|refused/i);
    }
  });

  it("[Tier 2][F13] A2aTransport and WyomingBridgeServer refuse non-LAN public hosts and refuse RFC1918 LAN bind without explicit LAN opt-in", async () => {
    const env = await makeIsolatedEnv("f13-t2-lan-and-public-bind");
    const a2aMod = await probeContractTarget<A2aTransportModuleLike>(CONTRACT_TARGETS.a2aTransport);
    const wyMod = await probeTargetModule<WyomingModuleLike>(
      "plugins/home-assistant-mqtt/wyoming.ts",
      "WyomingBridgeServer",
      ["WyomingBridgeServer"],
    );
    if (!a2aMod.A2aTransport || !wyMod.WyomingBridgeServer) {
      throw new Error("Missing A2aTransport or WyomingBridgeServer.");
    }

    const fixtures = await generateMtlsFixtures(join(env.tmpDir, "mtls"));
    const keys = makeEd25519KeyPair();

    // 1. Public / wildcard / link-local hosts refused on both
    for (const badHost of ["0.0.0.0", "8.8.8.8", "169.254.169.254", "::ffff:8.8.8.8"]) {
      let a2a: A2aTransportLike | null = null;
      let a2aErr: unknown;
      try {
        a2a = new a2aMod.A2aTransport({
          nodeId: "bad-host-a2a",
          host: badHost,
          port: 0,
          mode: "https",
          allowLan: true,
          privateKeyPem: keys.privateKey,
          publicKeyPem: keys.publicKey,
          bearerToken: "f13-token",
          tls: {
            certPem: fixtures.serverCertPem,
            keyPem: fixtures.serverKeyPem,
            caPem: fixtures.caCertPem,
            requestCert: true,
          },
        });
        await a2a.start();
      } catch (err) {
        a2aErr = err;
      } finally {
        if (a2a) await a2a.close().catch(() => undefined);
      }
      expect(a2aErr).toBeInstanceOf(Error);
      expect((a2aErr as Error).message).not.toMatch(/EADDRNOTAVAIL|EACCES/i);
    }

    for (const badHost of ["0.0.0.0", "8.8.8.8", "1.1.1.1", "169.254.169.254"]) {
      let wy: WyomingBridgeServerLike | null = null;
      let wyErr: unknown;
      try {
        wy = new wyMod.WyomingBridgeServer({
          host: badHost,
          port: 0,
          allowLan: true,
          authToken: "f13-token",
        });
        await wy.start();
      } catch (err) {
        wyErr = err;
      } finally {
        if (wy) await wy.stop().catch(() => undefined);
      }
      expect(wyErr).toBeInstanceOf(Error);
      expect((wyErr as Error).message).not.toMatch(/EADDRNOTAVAIL|EACCES/i);
    }

    // 2. Non-loopback RFC1918 LAN bind MUST be refused by policy (not OS EADDRNOTAVAIL) when LAN opt-in is omitted
    await mkdir(env.workspaceDir, { recursive: true });
    let lanA2a: A2aTransportLike | null = null;
    let lanA2aErr: unknown;
    try {
      lanA2a = new a2aMod.A2aTransport({
        nodeId: "lan-no-optin-a2a",
        host: "192.168.1.50",
        port: 0,
        mode: "https",
        privateKeyPem: keys.privateKey,
        publicKeyPem: keys.publicKey,
        bearerToken: "f13-token",
        tls: {
          certPem: fixtures.serverCertPem,
          keyPem: fixtures.serverKeyPem,
          caPem: fixtures.caCertPem,
          requestCert: true,
        },
      });
      await lanA2a.start();
    } catch (err) {
      lanA2aErr = err;
    } finally {
      if (lanA2a) await lanA2a.close().catch(() => undefined);
    }
    expect(lanA2aErr).toBeInstanceOf(Error);
    expect((lanA2aErr as Error).message).not.toMatch(/EADDRNOTAVAIL/i);
    expect((lanA2aErr as Error).message).toMatch(/lan|opt-in|loopback|refused/i);

    let lanWy: WyomingBridgeServerLike | null = null;
    let lanWyErr: unknown;
    try {
      lanWy = new wyMod.WyomingBridgeServer({
        host: "192.168.1.50",
        port: 0,
        authToken: "f13-token",
      });
      await lanWy.start();
    } catch (err) {
      lanWyErr = err;
    } finally {
      if (lanWy) await lanWy.stop().catch(() => undefined);
    }
    expect(lanWyErr).toBeInstanceOf(Error);
    expect((lanWyErr as Error).message).not.toMatch(/EADDRNOTAVAIL/i);
    expect((lanWyErr as Error).message).toMatch(/lan|opt-in|loopback|refused/i);

    // 3. With explicit lanOptIn: true, RFC1918 LAN bind passes policy validation
    let optInA2a: A2aTransportLike | null = null;
    try {
      optInA2a = new a2aMod.A2aTransport({
        nodeId: "lan-with-optin-a2a",
        host: "192.168.1.50",
        port: 0,
        mode: "https",
        lanOptIn: true,
        privateKeyPem: keys.privateKey,
        publicKeyPem: keys.publicKey,
        bearerToken: "f13-token",
        tls: {
          certPem: fixtures.serverCertPem,
          keyPem: fixtures.serverKeyPem,
          caPem: fixtures.caCertPem,
          requestCert: true,
        },
      });
      await optInA2a.start();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toMatch(/lan|opt-in|loopback|refused/i);
      expect(msg).toMatch(/EADDRNOTAVAIL|EACCES/i);
    } finally {
      if (optInA2a) await optInA2a.close().catch(() => undefined);
    }

    let optInWy: WyomingBridgeServerLike | null = null;
    try {
      optInWy = new wyMod.WyomingBridgeServer({
        host: "192.168.1.50",
        port: 0,
        lanOptIn: true,
        authToken: "f13-token",
      });
      await optInWy.start();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      expect(msg).not.toMatch(/lan|opt-in|loopback|refused/i);
      expect(msg).toMatch(/EADDRNOTAVAIL|EACCES/i);
    } finally {
      if (optInWy) await optInWy.stop().catch(() => undefined);
    }
  });
});
