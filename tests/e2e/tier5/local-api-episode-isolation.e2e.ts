import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  assertExcerptsStoredWhole,
  CONTRACT_TARGETS,
  createE2eSandbox,
  escapeToRootPrefix,
  openTestMemory,
  openTestStore,
  probeContractTarget,
  probeTargetModule,
  requestLocalApi,
  type E2eSandbox,
} from "../harness.ts";

interface LocalApiServerLike {
  readonly baseUrl: string;
  start(): Promise<void>;
  stop(): Promise<void>;
}

interface LocalApiModuleLike extends Record<string, unknown> {
  LocalApiServer?: new (options: Record<string, unknown>) => LocalApiServerLike;
}

interface EpisodicModuleLike extends Record<string, unknown> {
  EpisodicGraph?: new (store: unknown) => {
    recordEpisode(input: Record<string, unknown>): void;
  };
}

const activeSandboxes: E2eSandbox[] = [];

async function makeSandbox(name: string): Promise<E2eSandbox> {
  const sb = await createE2eSandbox(name);
  activeSandboxes.push(sb);
  return sb;
}

afterEach(async () => {
  while (activeSandboxes.length > 0) {
    const sb = activeSandboxes.pop();
    if (sb) await sb.dispose();
  }
});

describe("Tier 5 Adversarial — LocalApiServer Private Episode Isolation", () => {
  it("filters episodes referencing sensitive/private file:// URIs (localhost, double-encoded %2573, Windows .ssh, privateDirs) from POST /v1/memory/search", async () => {
    const sb = await makeSandbox("t5-local-api-ep-iso");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const epMod = await probeTargetModule<EpisodicModuleLike>(
      "src/core/episodic.ts",
      "EpisodicGraph",
      ["EpisodicGraph"],
    );
    if (typeof apiMod.LocalApiServer !== "function" || typeof epMod.EpisodicGraph !== "function") {
      throw new Error("Missing LocalApiServer or EpisodicGraph.");
    }

    const store = await openTestStore(sb);
    sb.onDispose(async () => {
      store.close();
    });
    const memory = await openTestMemory(sb);
    const episodic = new epMod.EpisodicGraph(store);

    const privateDir = join(sb.homeDir, "vault-private");
    const publicDir = join(sb.homeDir, "public");
    await mkdir(privateDir, { recursive: true });
    await mkdir(publicDir, { recursive: true });

    episodic.recordEpisode({
      kind: "file_edit",
      contextBucket: "work:dbl",
      activeApp: "code",
      mode: "active",
      summary: "Double encoded shadow leak_probe",
      context: { fileUri: "file:///etc/%2573hadow" },
    });
    episodic.recordEpisode({
      kind: "file_edit",
      contextBucket: "work:loc",
      activeApp: "code",
      mode: "active",
      summary: "Localhost shadow leak_probe",
      context: { fileUri: "file://localhost/etc/shadow" },
    });
    episodic.recordEpisode({
      kind: "file_edit",
      contextBucket: "work:win",
      activeApp: "code",
      mode: "active",
      summary: "Windows ssh key leak_probe",
      context: { fileUri: "file:///C:/Users/alice/.ssh/id_rsa" },
    });
    episodic.recordEpisode({
      kind: "file_edit",
      contextBucket: "work:winbs",
      activeApp: "code",
      mode: "active",
      summary: "Windows backslash ssh key leak_probe",
      context: { fileUri: "C:\\Users\\alice\\.ssh\\id_rsa" },
    });
    episodic.recordEpisode({
      kind: "file_edit",
      contextBucket: "work:winpctbs",
      activeApp: "code",
      mode: "active",
      summary: "Windows percent backslash ssh key leak_probe",
      context: { fileUri: "file:///C:%5CUsers%5Calice%5C.ssh%5Cid_rsa" },
    });
    episodic.recordEpisode({
      kind: "file_edit",
      contextBucket: "work:tildebs",
      activeApp: "code",
      mode: "active",
      summary: "Windows tilde backslash ssh key leak_probe",
      context: { fileUri: "~\\.ssh\\id_rsa" },
    });
    episodic.recordEpisode({
      kind: "file_edit",
      contextBucket: "work:priv",
      activeApp: "code",
      mode: "active",
      summary: "Private vault file leak_probe",
      context: { fileUri: `file://${join(privateDir, "secret.txt")}` },
    });
    episodic.recordEpisode({
      kind: "file_edit",
      contextBucket: "work:pub",
      activeApp: "code",
      mode: "active",
      summary: "Public workspace readme leak_probe",
      context: { fileUri: `file://${join(publicDir, "readme.md")}` },
    });

    const bearerToken = "t5-local-api-ep-iso-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken,
      memory,
      episodicGraph: episodic,
      policyContext: {
        workspace: sb.workspaceDir,
        home: sb.homeDir,
        privateDirs: [privateDir],
      },
    });
    await api.start();
    sb.onDispose(() => api.stop());

    const res = await requestLocalApi<{
      results: unknown[];
      episodes: Array<{ id: number; summary: string }>;
    }>(api.baseUrl, "/v1/memory/search", {
      method: "POST",
      bearerToken,
      body: { query: "leak_probe", limit: 10 },
    });
    expect(res.status).toBe(200);
    const body = res.json();
    const summaries = body.episodes.map((e) => e.summary);
    expect(summaries).toContain("Public workspace readme leak_probe");
    expect(summaries).not.toContain("Double encoded shadow leak_probe");
    expect(summaries).not.toContain("Localhost shadow leak_probe");
    expect(summaries).not.toContain("Windows ssh key leak_probe");
    expect(summaries).not.toContain("Windows backslash ssh key leak_probe");
    expect(summaries).not.toContain("Windows percent backslash ssh key leak_probe");
    expect(summaries).not.toContain("Windows tilde backslash ssh key leak_probe");
    expect(summaries).not.toContain("Private vault file leak_probe");
  });

  it("withholds MemoryStore records referencing /etc/shadow, encoded file://, Windows .ssh, or privateDirs across /v1/memory, /v1/memory/:id, and /v1/memory/search", async () => {
    const sb = await makeSandbox("t5-local-api-mem-iso");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    if (typeof apiMod.LocalApiServer !== "function") {
      throw new Error("Missing LocalApiServer.");
    }

    const memory = await openTestMemory(sb);
    const privateDir = join(sb.homeDir, "vault-private");
    const publicDir = join(sb.homeDir, "public");
    await mkdir(privateDir, { recursive: true });
    await mkdir(publicDir, { recursive: true });

    const shadowMem = await memory.save({
      kind: "fact",
      text: "Shadow password hash note mem_api_probe",
      provenanceClass: "owner_direct",
      tags: ["path:/etc/shadow"],
      sourceExcerpt: "/etc/shadow",
    });
    const encodedShadowMem = await memory.save({
      kind: "fact",
      text: "Double encoded shadow note mem_api_probe",
      provenanceClass: "owner_direct",
      tags: ["uri:file:///etc/%2573hadow"],
    });
    const winSshMem = await memory.save({
      kind: "fact",
      text: "Windows ssh key note mem_api_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "C:\\Users\\alice\\.ssh\\id_rsa",
    });
    const privMem = await memory.save({
      kind: "fact",
      text: "Private vault secret note mem_api_probe",
      provenanceClass: "owner_direct",
      tags: [`path:${join(privateDir, "secret.txt")}`],
      sourceExcerpt: join(privateDir, "secret.txt"),
    });
    const publicMem = await memory.save({
      kind: "fact",
      text: "Public allowed note mem_api_probe",
      provenanceClass: "owner_direct",
      tags: [`path:${join(publicDir, "readme.md")}`],
      sourceExcerpt: join(publicDir, "readme.md"),
    });
    const generalMem = await memory.save({
      kind: "fact",
      text: "General non-file note mem_api_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "User and/or assistant discussed TypeScript notes",
    });

    const bearerToken = "t5-local-api-mem-iso-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken,
      memory,
      policyContext: {
        workspace: sb.workspaceDir,
        home: sb.homeDir,
        privateDirs: [privateDir],
      },
    });
    await api.start();
    sb.onDispose(() => api.stop());

    const searchRes = await requestLocalApi<{
      results: Array<{ id: string; text: string }>;
    }>(api.baseUrl, "/v1/memory/search", {
      method: "POST",
      bearerToken,
      body: { query: "mem_api_probe", limit: 10 },
    });
    expect(searchRes.status).toBe(200);
    const searchTexts = searchRes.json().results.map((r) => r.text);
    expect(searchTexts).toContain("Public allowed note mem_api_probe");
    expect(searchTexts).toContain("General non-file note mem_api_probe");
    expect(searchTexts).not.toContain("Shadow password hash note mem_api_probe");
    expect(searchTexts).not.toContain("Double encoded shadow note mem_api_probe");
    expect(searchTexts).not.toContain("Windows ssh key note mem_api_probe");
    expect(searchTexts).not.toContain("Private vault secret note mem_api_probe");

    const listRes = await requestLocalApi<{
      memories: Array<{ id: string; text: string }>;
    }>(api.baseUrl, "/v1/memory", {
      method: "GET",
      bearerToken,
    });
    expect(listRes.status).toBe(200);
    const listIds = listRes.json().memories.map((m) => m.id);
    expect(listIds).toContain(publicMem.memory.id);
    expect(listIds).toContain(generalMem.memory.id);
    expect(listIds).not.toContain(shadowMem.memory.id);
    expect(listIds).not.toContain(encodedShadowMem.memory.id);
    expect(listIds).not.toContain(winSshMem.memory.id);
    expect(listIds).not.toContain(privMem.memory.id);

    for (const blockedId of [
      shadowMem.memory.id,
      encodedShadowMem.memory.id,
      winSshMem.memory.id,
      privMem.memory.id,
    ]) {
      const getBlocked = await requestLocalApi<{ error?: string }>(
        api.baseUrl,
        `/v1/memory/${blockedId}`,
        { method: "GET", bearerToken },
      );
      expect(getBlocked.status, `GET /v1/memory/${blockedId}`).toBe(404);
    }

    for (const allowedId of [publicMem.memory.id, generalMem.memory.id]) {
      const getOk = await requestLocalApi<{ memory?: { id: string } }>(
        api.baseUrl,
        `/v1/memory/${allowedId}`,
        { method: "GET", bearerToken },
      );
      expect(getOk.status, `GET /v1/memory/${allowedId}`).toBe(200);
      expect(getOk.json().memory?.id).toBe(allowedId);
    }
  });

  it("withholds MemoryStore records with space-in-dir privateDirs/traversal, bracket/brace/angle delimiters, and file:/ single-slash URIs across LocalApiServer endpoints", async () => {
    const sb = await makeSandbox("t5-local-api-mem-edge");
    const apiMod = await probeContractTarget<LocalApiModuleLike>(CONTRACT_TARGETS.localApiServer);
    const exclMod = await probeContractTarget<{
      ExclusionPolicy?: new (options: Record<string, unknown>) => unknown;
    }>(CONTRACT_TARGETS.exclusionPolicy);
    if (
      typeof apiMod.LocalApiServer !== "function" ||
      typeof exclMod.ExclusionPolicy !== "function"
    ) {
      throw new Error("Missing LocalApiServer or ExclusionPolicy.");
    }

    const memory = await openTestMemory(sb);
    const privSpaceDir = join(sb.homeDir, "my private");
    const publicDir = join(sb.homeDir, "public");
    const finDir = join(sb.homeDir, "finance");
    await mkdir(privSpaceDir, { recursive: true });
    await mkdir(publicDir, { recursive: true });
    await mkdir(finDir, { recursive: true });

    const spacePrivMem = await memory.save({
      kind: "fact",
      text: "Private space dir secret note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Opened ${join(privSpaceDir, "secret.txt")}`,
    });
    const spaceTraversalMem = await memory.save({
      kind: "fact",
      text: "Space traversal shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Opened /public/a b/../../../etc/shadow",
    });
    const bracketMem = await memory.save({
      kind: "fact",
      text: "Bracket shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Read [/etc/shadow]",
    });
    const braceMem = await memory.save({
      kind: "fact",
      text: "Brace shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Read {/etc/shadow}",
    });
    const angleMem = await memory.save({
      kind: "fact",
      text: "Angle shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Read </etc/shadow>",
    });
    const singleSlashTagMem = await memory.save({
      kind: "fact",
      text: "Single slash file tag note api_edge_probe",
      provenanceClass: "owner_direct",
      tags: ["file:/etc/shadow"],
    });
    const singleSlashExcerptMem = await memory.save({
      kind: "fact",
      text: "Single slash file excerpt note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Read file:/etc/shadow",
    });
    const angleUrlMem = await memory.save({
      kind: "fact",
      text: "Angle bracket excluded URL note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Visited <https://bank.example.com/accounts/123>",
    });
    const twoPathPrivMem = await memory.save({
      kind: "fact",
      text: "Multi-path space private dir note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Copied ${join(publicDir, "a.txt")} to ${join(privSpaceDir, "secret.txt")}`,
    });
    const travSubdir = `${publicDir}/a b`;
    const twoPathPubTravMem = await memory.save({
      kind: "fact",
      text: "Multi-path space traversal in public note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ~/public/a.txt and ${travSubdir}/${escapeToRootPrefix(travSubdir)}etc/shadow`,
    });
    const pipeShadowMem = await memory.save({
      kind: "fact",
      text: "Pipe delimiter shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "|/etc/shadow",
    });
    const atShadowMem = await memory.save({
      kind: "fact",
      text: "At delimiter shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "@/etc/shadow",
    });
    const pctTagMem = await memory.save({
      kind: "fact",
      text: "Percent-encoded tag shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      tags: ["%2fetc%2fshadow"],
    });
    const filePctTagMem = await memory.save({
      kind: "fact",
      text: "Percent-encoded file tag shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      tags: ["file:%2fetc%2fshadow"],
    });
    const trailProseHomeEnvMem = await memory.save({
      kind: "fact",
      text: "Trailing prose home space env note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Opened ${sb.homeDir}/my dir/../.env yesterday`,
    });
    const trailProsePubEnvMem = await memory.save({
      kind: "fact",
      text: "Trailing prose pub space env note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/a b/../.env yesterday`,
    });
    const twoPathThenEnvMem = await memory.save({
      kind: "fact",
      text: "Two-path then env note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${sb.homeDir}/my dir/../.env then ${join(publicDir, "b.txt")}`,
    });
    const twoPathPipeEnvMem = await memory.save({
      kind: "fact",
      text: "Two-path nospace pipe env note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${sb.homeDir}/my dir/../.env|${join(publicDir, "b.txt")}`,
    });
    const envQmarkMem = await memory.save({
      kind: "fact",
      text: "Pub env question mark note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/.env?`,
    });
    const envBangMem = await memory.save({
      kind: "fact",
      text: "Pub env bang note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/.env!`,
    });
    const idRsaQmarkMem = await memory.save({
      kind: "fact",
      text: "Pub id_rsa question mark note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/id_rsa?`,
    });
    const certPemDotMem = await memory.save({
      kind: "fact",
      text: "Pub cert.pem trailing dot note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/cert.pem.`,
    });
    const hashShadowMem = await memory.save({
      kind: "fact",
      text: "Hash delimiter shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "#/etc/shadow",
    });
    const plusShadowMem = await memory.save({
      kind: "fact",
      text: "Plus delimiter shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "+/etc/shadow",
    });
    const dollarShadowMem = await memory.save({
      kind: "fact",
      text: "Dollar delimiter shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "$/etc/shadow",
    });
    const starShadowMem = await memory.save({
      kind: "fact",
      text: "Star delimiter shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "*/etc/shadow",
    });
    const hashFinanceMem = await memory.save({
      kind: "fact",
      text: "Hash delimiter finance note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "#~/finance/tax.pdf",
    });
    const colonIdRsaMem = await memory.save({
      kind: "fact",
      text: "Colon id_rsa note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/id_rsa: private key`,
    });
    const colonPemMem = await memory.save({
      kind: "fact",
      text: "Colon cert.pem note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/cert.pem: expired`,
    });
    const colonEnvMem = await memory.save({
      kind: "fact",
      text: "Colon .env note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/.env: db config`,
    });
    const grepEnvLineMem = await memory.save({
      kind: "fact",
      text: "Grep .env line note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/.env:12:API_KEY`,
    });
    const grepIdRsaLineMem = await memory.save({
      kind: "fact",
      text: "Grep id_rsa line note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/id_rsa:1:`,
    });
    const colonSpaceEnvMem = await memory.save({
      kind: "fact",
      text: "Colon space traversal .env note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Opened ${publicDir}/a b/../.env: db config`,
    });
    const colonChainedPathMem = await memory.save({
      kind: "fact",
      text: "Colon chained path .env note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/a b/../.env:${join(publicDir, "b.txt")}`,
    });
    const eqEndEnvMem = await memory.save({
      kind: "fact",
      text: "Equals end .env note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Config ${publicDir}/.env=`,
    });
    const hashLineEnvMem = await memory.save({
      kind: "fact",
      text: "Hash fragment .env note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/.env#L10`,
    });
    const hashLineIdRsaMem = await memory.save({
      kind: "fact",
      text: "Hash fragment id_rsa note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/id_rsa#L1`,
    });
    const caretShadowMem = await memory.save({
      kind: "fact",
      text: "Caret delimiter shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "^/etc/shadow",
    });
    const backslashShadowMem = await memory.save({
      kind: "fact",
      text: "Backslash delimiter shadow note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "\\/etc/shadow",
    });
    const pipeUrlPrefixMem = await memory.save({
      kind: "fact",
      text: "Pipe url prefix .env note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Read ${publicDir}/a b/../.env|url:https://example.com`,
    });
    const gap2BlockedSpecs: Array<{ label: string; sourceExcerpt?: string; tags?: string[] }> = [
      { label: "qmark_id_rsa", sourceExcerpt: `Read ${publicDir}/id_rsa?v=1` },
      { label: "qmark_pem", sourceExcerpt: `Read ${publicDir}/cert.pem?raw=1` },
      { label: "qmark_env", sourceExcerpt: `Read ${publicDir}/.env?foo=1` },
      { label: "qmark_space_env", sourceExcerpt: `Opened ${publicDir}/a b/../.env?foo=1` },
      { label: "slash_after_colon_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa:foo/bar` },
      { label: "slash_after_hash_pem", sourceExcerpt: `Check ${publicDir}/cert.pem#a/b` },
      { label: "slash_after_qmark_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa?a/b` },
      { label: "slash_after_colon_env", sourceExcerpt: `Check ${publicDir}/.env:foo/bar` },
      { label: "at_suffix_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa@host` },
      { label: "bang_suffix_pem", sourceExcerpt: `Check ${publicDir}/cert.pem!important` },
      { label: "plus_suffix_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa+extra` },
      { label: "amp_suffix_env", sourceExcerpt: `Check ${publicDir}/.env&foo=1` },
      { label: "nul_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa\u0000.txt` },
      { label: "leading_colon_shadow", sourceExcerpt: ":/etc/shadow" },
      { label: "leading_dash_shadow", sourceExcerpt: "-/etc/shadow" },
      { label: "one_char_colon_shadow", sourceExcerpt: `${publicDir}/a:/etc/shadow` },
      { label: "chained_colon_shadow", sourceExcerpt: `${publicDir}/a.txt:/etc/shadow` },
      { label: "chained_eq_shadow", sourceExcerpt: `${publicDir}/a.txt=/etc/shadow` },
      { label: "chained_colon_finance", sourceExcerpt: `PATH=${publicDir}/bin:${finDir}/tax.pdf` },
      { label: "chained_eq_finance", sourceExcerpt: `COPY=${publicDir}/a.txt=${finDir}/tax.pdf` },
      { label: "chained_colon_privdir", sourceExcerpt: `${publicDir}/a.txt:${privSpaceDir}/secret.txt` },
      { label: "chained_colon_cert_qmark", sourceExcerpt: `${publicDir}/a.txt:${publicDir}/cert.pem?v=1` },
      { label: "slash_after_amp_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa&foo/bar` },
      { label: "slash_after_bang_pem", sourceExcerpt: `Check ${publicDir}/cert.pem!important/bar` },
      { label: "slash_after_at_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa@host/bar` },
      { label: "slash_after_plus_id_rsa", sourceExcerpt: `Check ${publicDir}/id_rsa+extra/bar` },
      { label: "slash_after_amp_env", sourceExcerpt: `Check ${publicDir}/.env&a/b` },
      { label: "chained_bang_shadow", sourceExcerpt: `${publicDir}/a.txt!/etc/shadow` },
      { label: "chained_dollar_shadow", sourceExcerpt: `${publicDir}/a.txt$/etc/shadow` },
      { label: "chained_caret_shadow", sourceExcerpt: `${publicDir}/a.txt^/etc/shadow` },
      { label: "chained_star_shadow", sourceExcerpt: `${publicDir}/a.txt*/etc/shadow` },
      { label: "chained_at_shadow", sourceExcerpt: `${publicDir}/a.txt@/etc/shadow` },
      { label: "chained_plus_shadow", sourceExcerpt: `${publicDir}/a.txt+/etc/shadow` },
      { label: "chained_bang_finance", sourceExcerpt: `${publicDir}/a.txt!${finDir}/tax.pdf` },
      { label: "chained_dollar_privdir", sourceExcerpt: `${publicDir}/a.txt$${privSpaceDir}/secret.txt` },
      { label: "drive_b_finance", sourceExcerpt: `b:${finDir}/tax.pdf` },
      { label: "drive_c_finance", sourceExcerpt: `C:${finDir}/tax.pdf` },
      { label: "drive_a_shadow", sourceExcerpt: "a:/etc/shadow" },
      { label: "tag_chained_bang", tags: [`${publicDir}/a.txt!/etc/shadow`] },
      { label: "tag_slash_amp", tags: [`${publicDir}/id_rsa&foo/bar`] },
    ];
    const gap2BlockedMems = [];
    for (const spec of gap2BlockedSpecs) {
      const saved = await memory.save({
        kind: "fact",
        text: `Gap2 blocked ${spec.label} note api_edge_probe`,
        provenanceClass: "owner_direct",
        ...(spec.sourceExcerpt ? { sourceExcerpt: spec.sourceExcerpt } : {}),
        ...(spec.tags ? { tags: spec.tags } : {}),
      });
      gap2BlockedMems.push(saved.memory);
    }
    const publicMem = await memory.save({
      kind: "fact",
      text: "Public allowed note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Opened ${join(publicDir, "readme.md")}`,
    });
    const pubSpaceNotesMem = await memory.save({
      kind: "fact",
      text: "Public space filename prose note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Opened ${publicDir}/my notes.txt yesterday`,
    });
    const posColonNotesMem = await memory.save({
      kind: "fact",
      text: "Positive colon public notes api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/notes.txt: summary`,
    });
    const posGrepNotesMem = await memory.save({
      kind: "fact",
      text: "Positive grep public notes api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/notes.txt:12: hello`,
    });
    const posQmarkNotesMem = await memory.save({
      kind: "fact",
      text: "Positive qmark public notes api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/notes.txt?v=1`,
    });
    const posCppNotesMem = await memory.save({
      kind: "fact",
      text: "Positive cpp public notes api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/c++/notes.txt`,
    });
    const posAtOrgNotesMem = await memory.save({
      kind: "fact",
      text: "Positive at-org public notes api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Check ${publicDir}/@org/notes.txt`,
    });
    const twoPathPublicMem = await memory.save({
      kind: "fact",
      text: "Multi-path public copy note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: `Copied ${join(publicDir, "a.txt")} to ${join(publicDir, "b.txt")}`,
    });
    const yesNoMem = await memory.save({
      kind: "fact",
      text: "Non-path Yes / No note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Yes / No",
    });
    const urlQueryMem = await memory.save({
      kind: "fact",
      text: "Non-excluded query URL note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "Visited https://example.com/docs?q=1",
    });
    const posUrlPortFragMem = await memory.save({
      kind: "fact",
      text: "Positive URL port fragment note api_edge_probe",
      provenanceClass: "owner_direct",
      sourceExcerpt: "https://example.com:8443/docs?q=1#top",
    });

    const exclusionPolicy = new exclMod.ExclusionPolicy({
      home: sb.homeDir,
      workspace: sb.workspaceDir,
      paths: ["~/finance/**"],
      urls: ["https://bank.example.com/accounts/*"],
    });

    const bearerToken = "t5-local-api-mem-edge-token";
    const api = new apiMod.LocalApiServer({
      host: "127.0.0.1",
      port: 0,
      bearerToken,
      memory,
      exclusionPolicy,
      policyContext: {
        workspace: sb.workspaceDir,
        home: sb.homeDir,
        privateDirs: [privSpaceDir],
      },
    });
    await api.start();
    sb.onDispose(() => api.stop());

    const searchRes = await requestLocalApi<{
      results: Array<{ id: string; text: string }>;
    }>(api.baseUrl, "/v1/memory/search", {
      method: "POST",
      bearerToken,
      body: { query: "api_edge_probe", limit: 100 },
    });
    expect(searchRes.status).toBe(200);
    const searchTexts = searchRes.json().results.map((r) => r.text);
    expect(searchTexts).toContain("Public allowed note api_edge_probe");
    expect(searchTexts).toContain("Public space filename prose note api_edge_probe");
    expect(searchTexts).toContain("Positive colon public notes api_edge_probe");
    expect(searchTexts).toContain("Positive grep public notes api_edge_probe");
    expect(searchTexts).toContain("Positive qmark public notes api_edge_probe");
    expect(searchTexts).toContain("Positive cpp public notes api_edge_probe");
    expect(searchTexts).toContain("Positive at-org public notes api_edge_probe");
    expect(searchTexts).toContain("Multi-path public copy note api_edge_probe");
    expect(searchTexts).toContain("Non-path Yes / No note api_edge_probe");
    expect(searchTexts).toContain("Non-excluded query URL note api_edge_probe");
    expect(searchTexts).toContain("Positive URL port fragment note api_edge_probe");

    const blockedMems = [
      spacePrivMem.memory,
      spaceTraversalMem.memory,
      bracketMem.memory,
      braceMem.memory,
      angleMem.memory,
      singleSlashTagMem.memory,
      singleSlashExcerptMem.memory,
      angleUrlMem.memory,
      twoPathPrivMem.memory,
      twoPathPubTravMem.memory,
      pipeShadowMem.memory,
      atShadowMem.memory,
      pctTagMem.memory,
      filePctTagMem.memory,
      trailProseHomeEnvMem.memory,
      trailProsePubEnvMem.memory,
      twoPathThenEnvMem.memory,
      twoPathPipeEnvMem.memory,
      envQmarkMem.memory,
      envBangMem.memory,
      idRsaQmarkMem.memory,
      certPemDotMem.memory,
      hashShadowMem.memory,
      plusShadowMem.memory,
      dollarShadowMem.memory,
      starShadowMem.memory,
      hashFinanceMem.memory,
      colonIdRsaMem.memory,
      colonPemMem.memory,
      colonEnvMem.memory,
      grepEnvLineMem.memory,
      grepIdRsaLineMem.memory,
      colonSpaceEnvMem.memory,
      colonChainedPathMem.memory,
      eqEndEnvMem.memory,
      hashLineEnvMem.memory,
      hashLineIdRsaMem.memory,
      caretShadowMem.memory,
      backslashShadowMem.memory,
      pipeUrlPrefixMem.memory,
      ...gap2BlockedMems,
    ];
    assertExcerptsStoredWhole(blockedMems);
    for (const mem of blockedMems) {
      expect(searchTexts, `/v1/memory/search should omit ${mem.text}`).not.toContain(mem.text);
    }

    const listRes = await requestLocalApi<{
      memories: Array<{ id: string; text: string }>;
    }>(api.baseUrl, "/v1/memory", {
      method: "GET",
      bearerToken,
    });
    expect(listRes.status).toBe(200);
    const listIds = listRes.json().memories.map((m) => m.id);
    expect(listIds).toContain(publicMem.memory.id);
    expect(listIds).toContain(pubSpaceNotesMem.memory.id);
    expect(listIds).toContain(posColonNotesMem.memory.id);
    expect(listIds).toContain(posGrepNotesMem.memory.id);
    expect(listIds).toContain(posQmarkNotesMem.memory.id);
    expect(listIds).toContain(posCppNotesMem.memory.id);
    expect(listIds).toContain(posAtOrgNotesMem.memory.id);
    expect(listIds).toContain(twoPathPublicMem.memory.id);
    expect(listIds).toContain(yesNoMem.memory.id);
    expect(listIds).toContain(urlQueryMem.memory.id);
    expect(listIds).toContain(posUrlPortFragMem.memory.id);
    for (const mem of blockedMems) {
      expect(listIds, `/v1/memory should omit ${mem.id}`).not.toContain(mem.id);
    }

    for (const mem of blockedMems) {
      const getBlocked = await requestLocalApi<{ error?: string }>(
        api.baseUrl,
        `/v1/memory/${mem.id}`,
        { method: "GET", bearerToken },
      );
      expect(getBlocked.status, `GET /v1/memory/${mem.id}`).toBe(404);
    }

    for (const okMem of [
      publicMem.memory,
      pubSpaceNotesMem.memory,
      posColonNotesMem.memory,
      posGrepNotesMem.memory,
      posQmarkNotesMem.memory,
      posCppNotesMem.memory,
      posAtOrgNotesMem.memory,
      twoPathPublicMem.memory,
      yesNoMem.memory,
      urlQueryMem.memory,
      posUrlPortFragMem.memory,
    ]) {
      const getOk = await requestLocalApi<{ memory?: { id: string } }>(
        api.baseUrl,
        `/v1/memory/${okMem.id}`,
        { method: "GET", bearerToken },
      );
      expect(getOk.status, `GET /v1/memory/${okMem.id}`).toBe(200);
      expect(getOk.json().memory?.id).toBe(okMem.id);
    }
  });
});
