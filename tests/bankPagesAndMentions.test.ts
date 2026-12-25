import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isBankPage } from "../src/core/bankingSites.ts";
import { DataRoutingPolicy } from "../src/core/dataRoutingPolicy.ts";
import { EncryptedStore } from "../src/core/encryptedStore.ts";
import { collectPrivacySignalsFromValue, ExclusionPolicy } from "../src/core/exclusionPolicy.ts";
import { MemoryStore } from "../src/core/memory.ts";
import { CANONICAL_BANKING_DOMAINS, isBankingUrl } from "../src/core/privacyDefaults.ts";
import { HerStore } from "../src/core/store.ts";

/**
 * Two questions that are easily mixed up. Where the browser is: there the long list of banks counts.
 * And a text that mentions a site: a note, a message, a tool's answer. There only the short list and
 * the user's own rules count.
 */

let dir = "";
let policy: ExclusionPolicy;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "astra-bank-mentions-"));
  policy = new ExclusionPolicy({ home: dir, workspace: dir });
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** On the long list alone: the browser is at a bank there, and a text may name them. */
const ONLY_PAGES = ["rabobank.nl", "ing.com", "santander.com", "nordea.fi", "dbs.com", "bcv.ch"];

const MENTIONS = [
  (host: string) => `Captain's work e-mail is jan@${host}`,
  (host: string) => `Captain works at ${host} as a developer`,
  (host: string) => `The build log says: GET https://api.${host}/v1 404`,
  (host: string) => `const hosts = ["www.${host}"];`,
  (host: string) => `See https://www.${host}/newsroom for the news.`,
];

describe("a text that mentions a bank's site", () => {
  const goesToCloud = (text: string): boolean => {
    const signals = {
      urls: new Set<string>(),
      paths: new Set<string>(),
      apps: new Set<string>(),
      titles: new Set<string>(),
      dataKinds: new Set<string>(),
    };
    collectPrivacySignalsFromValue({ results: [{ snippet: text }] }, signals, {
      scanDomainCandidates: true,
      scanAppsInStrings: true,
      exclusionPolicy: policy,
    });
    const routing = new DataRoutingPolicy({ home: dir, workspace: dir });
    return routing.evaluate({
      urls: [...signals.urls],
      paths: [...signals.paths],
      apps: [...signals.apps],
      titles: [...signals.titles],
      provenance: ["owner_direct"],
      dataKinds: ["chat"],
      targetLocality: "remote-internet",
    }).allowed;
  };

  it("is judged by the short list, not by the one for the pages of a browser", () => {
    for (const host of ONLY_PAGES) {
      expect(isBankPage(host), host).toBe(true);
      expect(policy.isExcluded({ browserAt: host }), host).toBe(true);
      expect(isBankingUrl(host), host).toBe(false);
      expect(policy.isExcluded({ url: `https://${host}/a` }), host).toBe(false);
      for (const mention of MENTIONS) {
        const text = mention(host);
        expect(policy.findTextExcludedUrl(text), text).toBeNull();
        expect(policy.isMemoryExcluded({ text }), text).toBe(false);
        expect(goesToCloud(text), text).toBe(true);
      }
    }
    for (const [i, mention] of MENTIONS.entries()) {
      const text = mention("chase.com");
      expect(policy.isMemoryExcluded({ text }), text).toBe(true);
      // An e-mail address (the first of them) is no link: only a note with one is held back.
      expect(policy.findTextExcludedUrl(text) !== null, text).toBe(i > 0);
      expect(goesToCloud(text), text).toBe(i === 0);
    }
    for (const host of CANONICAL_BANKING_DOMAINS) {
      expect([isBankingUrl(host), isBankPage(host)], host).toEqual([true, true]);
    }
  });

  it("is judged by the user's own rules as well, wherever it stands", () => {
    const own = new ExclusionPolicy({ home: join(dir, "own"), workspace: dir });
    own.addRule({ urls: ["nordea.fi"], reason: "mine" });
    expect(own.isMemoryExcluded({ text: "Piet writes from piet@nordea.fi" })).toBe(true);
    expect(own.isExcluded({ browserAt: "https://www.nordea.fi/a" })).toBe(true);
    expect(own.isCustomExcluded({ browserAt: "https://www.nordea.fi/a" })).toBe(true);
    expect(own.isCustomExcluded({ browserAt: "https://www.rabobank.nl/a" })).toBe(false);
  });

  it("keeps a note about one, saves a new one, and refuses the ones it always did", async () => {
    const home = await mkdtemp(join(dir, "notes-"));
    const encryptedStore = new EncryptedStore({ dataDir: home, key: randomBytes(32) });
    const db = await HerStore.open(join(home, "her.db"), { encryptedStore });
    const exclusionPolicy = new ExclusionPolicy({ home, workspace: home, encryptedStore });
    const memory = new MemoryStore(join(home, "m.json"), db, { encryptedStore, exclusionPolicy });
    await memory.load();
    const kept = ONLY_PAGES.map((host, i) => `Friend number ${i} is at person${i}@${host}`);
    for (const text of kept) await memory.save({ kind: "fact", text });
    const known = memory.all().map((note) => note.text);
    for (const text of kept) expect(known).toContain(text);
    const refused = memory.save({ kind: "fact", text: "The mortgage is at chase.com/mortgage" });
    await expect(refused).rejects.toThrow(/ExclusionPolicy/);
    await memory.waitForWrites();
    db.close();
  });

  it("does not take a file for a site", () => {
    for (const file of ["bank.ts", "Bank.cs", "bank.spec.py", "bank.tf", "bank.hs", "bank.cshtml"]) {
      for (const text of [`the test in ${file} fails`, `I fixed ${file}.`, `Is it ${file}?`, file]) {
        expect(policy.findTextExcludedUrl(text), text).toBeNull();
        expect(policy.isMemoryExcluded({ text }), text).toBe(false);
      }
    }
    // Behind an @ it is a site, at the end of a sentence too.
    for (const text of ["I wrote jan@bank.md", "I wrote jan@bank.md.", "Is it jan@bank.rs?"]) {
      expect(policy.isMemoryExcluded({ text }), text).toBe(true);
    }
    // The same endings are real ones as well: with a scheme or a path it is a site.
    for (const site of ["https://bank.md", "bank.rs/login", "https://www.bank.py/a"]) {
      expect(isBankingUrl(site), site).toBe(true);
      expect(isBankPage(site), site).toBe(true);
    }
  });
});
