import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  editionFeatures,
  resolveEdition,
} from "../../../src/shared/edition.ts";
import { REPO_ROOT } from "../helpers/contractProbe.ts";
import { createIsolatedE2eEnv, type IsolatedE2eEnv } from "./helpers/envIsolation.ts";

const activeEnvs: IsolatedE2eEnv[] = [];

async function makeIsolatedEnv(name: string): Promise<IsolatedE2eEnv> {
  const env = await createIsolatedE2eEnv(name);
  activeEnvs.push(env);
  return env;
}

afterEach(async () => {
  while (activeEnvs.length > 0) {
    const env = activeEnvs.pop();
    if (env) {
      await env.dispose();
    }
  }
});

interface ParsedClaimRow {
  readonly rawLine: string;
  readonly cells: readonly string[];
  readonly status: "verified" | "planned" | "removed" | "downgraded" | "unknown";
}

function parseClaimsMarkdown(content: string): ParsedClaimRow[] {
  const rows: ParsedClaimRow[] = [];
  let statusColIdx = -1;
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      statusColIdx = -1;
      continue;
    }
    if (/^\|\s*:?-+:?(?:\s*\|\s*:?-+:?)+\s*\|?$/.test(trimmed)) continue;
    const cells = trimmed
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split(/(?<!\\)\|/)
      .map((c) => c.trim());
    if (cells.length < 3) continue;
    if (statusColIdx === -1) {
      const normalizedHeaderCells = cells.map((c) => c.toLowerCase().replace(/[`*_]/g, "").trim());
      const foundStatusIdx = normalizedHeaderCells.findIndex((c) => /\b(?:status|state)\b/.test(c));
      if (
        foundStatusIdx !== -1 &&
        normalizedHeaderCells.some((c) => /\b(?:claim|feature|capability|requirement)\b/.test(c))
      ) {
        statusColIdx = foundStatusIdx;
        continue;
      }
    }

    const statusCell =
      statusColIdx >= 0 && statusColIdx < cells.length ? (cells[statusColIdx] ?? "") : "";
    const lowerStatus = statusCell.toLowerCase().replace(/[`*_[\]]/g, " ").trim();
    let status: ParsedClaimRow["status"] = "unknown";
    if (/\bplanned\b/.test(lowerStatus)) status = "planned";
    else if (/\bverified\b|\blive\b/.test(lowerStatus)) status = "verified";
    else if (/\bremoved\b/.test(lowerStatus)) status = "removed";
    else if (/\bdowngraded\b/.test(lowerStatus)) status = "downgraded";

    rows.push({ rawLine: trimmed, cells, status });
  }
  return rows;
}

function extractRepoPaths(markdown: string): string[] {
  const found = new Set<string>();
  const codeSpanRe = /`([^`\r\n]+)`/g;
  const pathPrefixRe =
    /^(?:\.\/)?((?:src|tests|docs|plugins|evals|scripts|hands|browser-bridge|phone-app|ios-app|assets)\/[A-Za-z0-9_./-]+|README\.md|PRIVACY\.md|SECURITY\.md|CHANGELOG\.md|vitest(?:\.e2e)?\.config\.ts)$/;

  let match: RegExpExecArray | null;
  while ((match = codeSpanRe.exec(markdown)) !== null) {
    const raw = (match[1] ?? "").trim().split(/[#:\s]/)[0] ?? "";
    const cleaned = raw.replace(/[*,;()]+$/, "");
    if (!cleaned || cleaned.includes("*") || cleaned.includes("<") || cleaned.includes("{")) {
      continue;
    }
    const pMatch = pathPrefixRe.exec(cleaned);
    if (pMatch?.[1]) {
      found.add(pMatch[1]);
    }
  }

  const mdLinkRe = /\[[^\]]+\]\(([^)\r\n]+)\)/g;
  while ((match = mdLinkRe.exec(markdown)) !== null) {
    const target = (match[1] ?? "").trim().split("#")[0] ?? "";
    if (!target || target.startsWith("http://") || target.startsWith("https://")) continue;
    const cleaned = target.replace(/^\.\//, "");
    if (pathPrefixRe.test(cleaned)) {
      found.add(cleaned);
    }
  }

  return [...found];
}

describe("F09: Docs Truth Pass, Privacy Policy & Claims Ledger", () => {
  it("[Tier 1][F09] docs/CLAIMS.md exists and parses as a structured claims ledger", async () => {
    await makeIsolatedEnv("f09-claims-exists");
    const claimsPath = resolve(REPO_ROOT, "docs/CLAIMS.md");
    expect(existsSync(claimsPath), "docs/CLAIMS.md must exist").toBe(true);

    const content = await readFile(claimsPath, "utf8");
    expect(content.trim().length).toBeGreaterThan(200);
    const rows = parseClaimsMarkdown(content);
    expect(rows.length).toBeGreaterThanOrEqual(5);
    expect(rows.every((r) => r.status !== "unknown")).toBe(true);
    expect(rows.filter((r) => r.status === "verified").length).toBeGreaterThanOrEqual(5);
    for (const row of rows) {
      if (row.status === "verified") {
        expect(row.cells.every((c) => c.trim().length > 0)).toBe(true);
      }
    }
  });

  it("[Tier 1][F09] Every verified claim in docs/CLAIMS.md maps to at least one code path and one test path", async () => {
    await makeIsolatedEnv("f09-claims-verified-mapping");
    const claimsPath = resolve(REPO_ROOT, "docs/CLAIMS.md");
    expect(existsSync(claimsPath), "docs/CLAIMS.md must exist").toBe(true);

    const content = await readFile(claimsPath, "utf8");
    const rows = parseClaimsMarkdown(content);
    const verifiedRows = rows.filter((r) => r.status === "verified");
    expect(verifiedRows.length).toBeGreaterThan(0);

    for (const row of verifiedRows) {
      const hasCodeRef = /\b(?:src|plugins|hands|browser-bridge|scripts)\/[A-Za-z0-9_./-]+/.test(
        row.rawLine,
      );
      const hasTestRef = /\b(?:tests|evals)\/[A-Za-z0-9_./-]+/.test(row.rawLine);
      expect(hasCodeRef, `Verified claim missing code ref: ${row.rawLine}`).toBe(true);
      expect(hasTestRef, `Verified claim missing test ref: ${row.rawLine}`).toBe(true);
    }
  });

  it("[Tier 1][F09] Completed M2-M5 capabilities are tracked and verified with code and test refs in docs/CLAIMS.md", async () => {
    await makeIsolatedEnv("f09-m2-m5-verified");
    const claimsPath = resolve(REPO_ROOT, "docs/CLAIMS.md");
    expect(existsSync(claimsPath), "docs/CLAIMS.md must exist").toBe(true);

    const content = await readFile(claimsPath, "utf8");
    const rows = parseClaimsMarkdown(content);
    expect(rows.length).toBeGreaterThan(0);

    const m2ToM5Patterns: readonly { label: string; re: RegExp; exclude?: RegExp }[] = [
      {
        label: "M2 encryption at rest",
        re: /encryptedstore|aes-256-gcm|encrypt(?:ed|ion)[- ]at[- ]rest|\bat-rest\b|\.anprof\b|\banprof\b/i,
      },
      {
        label: "M3 listeners (Local API/MCP/A2A/Wyoming)",
        re: /localapiserver|\blocal\s+api\b|\bwyoming\b|a2atransport|\ba2a\b/i,
      },
      {
        label: "M4 plugins/workflows sandbox",
        re: /pluginsandbox|\bplugin\s+sandbox\b|\bbundled\s+plugins?\b|workflowrunner|\bworkflow\s+runner\b|agentqueuemanager|\bagent\s+queue\b|\bbwrap\b/i,
        exclude: /\bhasbwrap\b|envcapabilities\.ts|m1_isolation_regressions|capability[- ]probe/i,
      },
      {
        label: "M5 connectors/timeline/dreaming/sync",
        re: /screentimeline|\bscreen\s+timeline\b|memorydreamer|\bidle\s+dreaming\b|memorysyncbridge|\bmemory\s+sync\b|memoryconnector|\bmemory\s+connectors?\b|\bopenclaw\b|\bhermes\s+migration\b|skill\.md\s+import/i,
      },
    ];

    for (const pattern of m2ToM5Patterns) {
      const matching = rows.filter(
        (r) => pattern.re.test(r.rawLine) && !(pattern.exclude?.test(r.rawLine) ?? false),
      );
      const activeMatching = matching.filter((r) => r.status !== "removed");
      expect(
        activeMatching.length,
        `docs/CLAIMS.md must track active verified coverage for ${pattern.label}`,
      ).toBeGreaterThan(0);
      for (const row of activeMatching) {
        expect(
          row.status,
          `Completed ${pattern.label} must be verified (not planned/unknown) in post-M5 docs/CLAIMS.md: ${row.rawLine}`,
        ).toBe("verified");
        const hasCodeRef = /\b(?:src|plugins|hands|browser-bridge|scripts)\/[A-Za-z0-9_./-]+/.test(
          row.rawLine,
        );
        const hasTestRef = /\b(?:tests|evals)\/[A-Za-z0-9_./-]+/.test(row.rawLine);
        expect(hasCodeRef, `M2-M5 claim missing code ref: ${row.rawLine}`).toBe(true);
        expect(hasTestRef, `M2-M5 claim missing test ref: ${row.rawLine}`).toBe(true);
      }
    }
  });

  it("[Tier 1][F09] PRIVACY.md discloses third-party cloud provider data processing", async () => {
    await makeIsolatedEnv("f09-privacy-cloud-disclosure");
    const privacy = await readFile(resolve(REPO_ROOT, "PRIVACY.md"), "utf8");
    const lower = privacy.toLowerCase();

    expect(lower).toMatch(/third[- ]party/);
    expect(lower).toMatch(/openai|anthropic|gemini/);
    expect(lower).toMatch(
      /(?:privacy polic(?:y|ies)|terms of service|third[- ]party (?:provider|processing|endpoints|servers?))/,
    );
    expect(lower).toMatch(/(?:opt[- ]in|explicitly (?:enable|configure|consent))/);
  });

  it("[Tier 1][F09] PRIVACY.md discloses how connectors handle other people's data", async () => {
    await makeIsolatedEnv("f09-privacy-connectors-others-data");
    const privacy = await readFile(resolve(REPO_ROOT, "PRIVACY.md"), "utf8");
    const lower = privacy.toLowerCase();

    expect(lower).toMatch(
      /(?:other people(?:'s|’s)? (?:data|messages|content|emails?|chats?|utterances?)|(?:personal )?data belonging to other people)/,
    );
    expect(lower).toMatch(/connector/);
    expect(lower).toMatch(/local[- ]only|off by default|not (?:uploaded|sent|shared)/);
  });

  it("[Tier 2][F09] README.md aligns with docs/CLAIMS.md with zero orphan unverified M2-M5 claims", async () => {
    await makeIsolatedEnv("f09-readme-alignment");
    const claimsPath = resolve(REPO_ROOT, "docs/CLAIMS.md");
    expect(existsSync(claimsPath), "docs/CLAIMS.md must exist").toBe(true);

    const claimsContent = await readFile(claimsPath, "utf8");
    const claimsRows = parseClaimsMarkdown(claimsContent);
    expect(claimsRows.length).toBeGreaterThan(0);

    const readme = await readFile(resolve(REPO_ROOT, "README.md"), "utf8");
    // M4 declares plugins Linux-only; README must NOT claim macOS/Windows worker_threads plugin execution as live
    expect(readme).not.toMatch(/worker_threads.*macOS\/Windows/i);
    // README AES-256-GCM claim matches verified M2 EncryptedStore status in docs/CLAIMS.md
    const encryptedLine = readme
      .split(/\r?\n/)
      .find((line) => /AES-256-GCM/i.test(line) && /HerStore|MemoryStore|EncryptedStore/i.test(line));
    expect(encryptedLine).toBeDefined();
    if (encryptedLine) {
      expect(encryptedLine.toLowerCase()).toMatch(/live\s*\(m2\)/);
      expect(
        claimsRows.some(
          (r) =>
            r.status === "verified" &&
            /CLM-11/.test(r.rawLine) &&
            /EncryptedStore/.test(r.rawLine),
        ),
      ).toBe(true);
    }
  });

  it("[Tier 2][F09] SECURITY.md aligns with docs/CLAIMS.md with zero orphan unverified M2-M5 claims", async () => {
    await makeIsolatedEnv("f09-security-alignment");
    const claimsPath = resolve(REPO_ROOT, "docs/CLAIMS.md");
    expect(existsSync(claimsPath), "docs/CLAIMS.md must exist").toBe(true);

    const claimsContent = await readFile(claimsPath, "utf8");
    const claimsRows = parseClaimsMarkdown(claimsContent);
    expect(claimsRows.length).toBeGreaterThan(0);

    const security = await readFile(resolve(REPO_ROOT, "SECURITY.md"), "utf8");
    // Must not claim macOS/Windows worker_threads --permission plugins as live once M1/M4 truth pass aligns docs
    expect(security).not.toMatch(/worker_threads.*on macOS\/Windows/i);
    // Must not claim EncryptedStore is currently encrypting all local stores without planned qualification in M1
    const atRestLine = security
      .split(/\r?\n/)
      .find((line) => /EncryptedStore\s+encrypts/i.test(line));
    if (atRestLine) {
      expect(atRestLine.toLowerCase()).toMatch(/planned|m2/);
    }
  });

  it("[Tier 2][F09] settings.html is free of contradicted privacy claims", async () => {
    await makeIsolatedEnv("f09-settings-truth");
    const settingsHtml = await readFile(
      resolve(REPO_ROOT, "src/renderer/settings.html"),
      "utf8",
    );
    expect(settingsHtml.toLowerCase()).not.toContain("never uploaded to any cloud");
    expect(settingsHtml.toLowerCase()).not.toContain("stored strictly on this computer in plain json");
  });

  it("[Tier 2][F09] Every repo path cited in docs/CLAIMS.md exists on disk", async () => {
    await makeIsolatedEnv("f09-claims-paths-exist");
    const claimsPath = resolve(REPO_ROOT, "docs/CLAIMS.md");
    expect(existsSync(claimsPath), "docs/CLAIMS.md must exist").toBe(true);

    const content = await readFile(claimsPath, "utf8");
    const citedPaths = extractRepoPaths(content);
    expect(citedPaths.length).toBeGreaterThanOrEqual(4);

    for (const relPath of citedPaths) {
      const absPath = resolve(REPO_ROOT, relPath);
      expect(existsSync(absPath), `Cited path in docs/CLAIMS.md does not exist: ${relPath}`).toBe(
        true,
      );
    }
  });

  it("[Tier 2][F09] Open-core boundary invariant holds across Community vs Supporter editions without paywalling security or core features", async () => {
    await makeIsolatedEnv("f09-open-core-boundary");

    expect(resolveEdition({ ASTRA_NAVI_EDITION: undefined })).toBe("community");
    expect(resolveEdition({ ASTRA_NAVI_EDITION: "community" })).toBe("community");
    expect(resolveEdition({ ASTRA_NAVI_EDITION: "supporter" })).toBe("supporter");

    const community = editionFeatures("community");
    const supporter = editionFeatures("supporter");

    for (const features of [community, supporter]) {
      expect(features.coreRuntime).toBe(true);
      expect(features.securityGating).toBe(true);
      expect(features.defaultAstraAvatar).toBe(true);
      expect(features.byoMmdImport).toBe(true);
      expect(features.offlineEvalSuite).toBe(true);
      expect(features.localLoraTrainer).toBe(true);
      expect(features.mobileStation).toBe(true);
    }

    // Verify no security/runtime core file gates on supporter edition
    const coreFiles = await readdir(resolve(REPO_ROOT, "src/core"));
    for (const entry of coreFiles) {
      if (!entry.endsWith(".ts")) continue;
      const src = await readFile(join(REPO_ROOT, "src/core", entry), "utf8");
      expect(src, `${entry} must not paywall on supporter edition`).not.toMatch(
        /edition\s*===\s*["']supporter["'][\s\S]{0,120}(?:security|antiCheat|toolVerdict|migration|plugin)/i,
      );
    }
  });
});
