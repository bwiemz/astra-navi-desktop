import { parentPort, workerData } from "node:worker_threads";

/**
 * Times one call site of the scrubbers on every hostile input, at two sizes, and reports each
 * case as it goes: `{ kind: "start" }` before a case and `{ kind: "done" }` after it, so the
 * test that started this worker can name a case that does not finish and stop the worker.
 * Run as a worker so that a pattern that backtracks without end cannot hang the test itself.
 * A worker loads only its own call site's module, and only when it runs.
 */

/**
 * Inputs built to make a backtracking pattern work hard: long runs of what a pattern can
 * start or continue on, with what would complete it missing.
 */
export const ADVERSARIAL: readonly [string, (n: number) => string][] = [
  ["spaces", (n) => " ".repeat(n)],
  ["one letter", (n) => "a".repeat(n)],
  ["letters and dots", (n) => "a.".repeat(n / 2)],
  ["underscores", (n) => "_".repeat(n)],
  ["names with no value", (n) => "password=".repeat(n / 9)],
  ["names and equals", (n) => "a=".repeat(n / 2)],
  ["an unclosed quoted value", (n) => `"password": "${"x".repeat(n)}`],
  ["unclosed quoted values", (n) => '"password": "'.repeat(n / 14)],
  ["an unclosed JSON name", (n) => `"${"pass".repeat(n / 4)}`],
  ["words joined by dashes", (n) => "auth-".repeat(n / 5)],
  ["schemes", (n) => "http://".repeat(n / 7)],
  ["schemes without an @", (n) => "://a:".repeat(n / 5)],
  ["a URL authority without an @", (n) => `https://u:${"p".repeat(n)}`],
  ["private key headers without an end", (n) => "-----BEGIN RSA PRIVATE KEY-----\n".repeat(n / 32)],
  ["digit groups", (n) => "1 ".repeat(n / 2)],
  ["dashed digits", (n) => "1-".repeat(n / 2)],
  ["dotted digits", (n) => "1.".repeat(n / 2)],
  ["plus signs and digits", (n) => "+1 ".repeat(n / 3)],
  ["digits", (n) => "4".repeat(n)],
  ["at signs", (n) => "a@".repeat(n / 2)],
  ["an address with no @", (n) => `${"a.".repeat(n / 2)}@`],
  ["percent signs", (n) => `a:${"%a".repeat(n / 2)}:`],
  ["home roots", (n) => "/home/".repeat(n / 6)],
  ["tildes", (n) => "~/".repeat(n / 2)],
  ["Bearer words", (n) => "Bearer ".repeat(n / 7)],
  ["mysql with no end of line", (n) => `mysql ${"-p ".repeat(n / 3)}`],
  ["hex", (n) => "a1".repeat(n / 2)],
  ["sk prefixes", (n) => "sk-".repeat(n / 3)],
  ["query parameters", (n) => "?key=".repeat(n / 5)],
  ["camelCase names", (n) => `${"aA".repeat(n / 2)}=x`],
  ["labelled phones", (n) => `phone: ${"1 ".repeat(n / 2)}`],
  ["a label and spaces", (n) => `ssn${" ".repeat(n)}x`],
  ["a phone label and spaces", (n) => `phone${" ".repeat(n)}x`],
  ["a bracket and spaces", (n) => `[${" ".repeat(n)}x`],
  ["a tag and spaces", (n) => `<${" ".repeat(n)}x`],
  ["role tags with no closer", (n) => "<system".repeat(n / 7)],
  ["closing role tags with no closer", (n) => "</user".repeat(n / 6)],
  ["bracket tags with no closer", (n) => "[system".repeat(n / 7)],
  ["instruction brackets with no closer", (n) => "[INST".repeat(n / 5)],
  ["Windows homes", (n) => "C:\\Users\\".repeat(n / 9)],
  ["mysql and -p words", (n) => `mysql ${"-pa ".repeat(n / 4)}`],
  ["unquoted secret values", (n) => `DB_PASSWORD=${"&;".repeat(n / 2)}`],
  ["upper-case _KEY names", (n) => "A_KEY=".repeat(n / 6)],
];

type Scrub = (text: string) => unknown;

/** The call sites, each as the text it is handed reaches its scrubbing, loaded when used. */
export const CALL_SITES: Readonly<Record<string, () => Promise<Scrub>>> = {
  "the cloud scrubber (scrubTextForCloud)": async () => {
    const { scrubTextForCloud } = await import("../../src/core/hybridPipeline.ts");
    return (text) => scrubTextForCloud(text, new Map(), "/home/scrub-test-owner");
  },
  "the secrets scrubber (withoutSecrets)": async () =>
    (await import("../../src/core/secrets.ts")).withoutSecrets,
  "a support bundle being built": async () => {
    const { buildRedactedSupportBundle } = await import("../../src/core/supportBundle.ts");
    return (text) =>
      buildRedactedSupportBundle({
        appVersion: "0.0.0",
        edition: "community",
        platform: "linux",
        arch: "x64",
        nodeVersion: "24.0.0",
        recentErrors: [text],
      });
  },
  "support text, cost-audit rows and AI reports (redactSupportText)": async () => {
    const { redactSupportText } = await import("../../src/core/supportBundle.ts");
    return (text) => redactSupportText(text, ["nas"], ["k-998877"], ["hunter2"]);
  },
  "credential tokens (scrubCredentialTokens)": async () =>
    (await import("../../src/core/supportBundle.ts")).scrubCredentialTokens,
  "a peer sync payload (scrubSecretsForSync)": async () =>
    (await import("../../src/core/peerSync.ts")).scrubSecretsForSync,
  "cross-device text (sanitizeOutboundPayload)": async () => {
    const { sanitizeOutboundPayload } = await import("../../src/core/crossDevice.ts");
    return (text) => sanitizeOutboundPayload({ text });
  },
  "a connector fragment (sanitizeConnectorFragment)": async () => {
    const { sanitizeConnectorFragment } =
      await import("../../src/core/memoryConnectors/quarantine.ts");
    return (text) => sanitizeConnectorFragment(text, Number.MAX_SAFE_INTEGER);
  },
  "a skill fragment (sanitizeSkillFragment)": async () => {
    const { sanitizeSkillFragment } = await import("../../src/core/skillMdLoader.ts");
    return (text) => sanitizeSkillFragment(text, Number.MAX_SAFE_INTEGER);
  },
  "the memory poisoning check (detectMemoryPoisoning)": async () => {
    const { detectMemoryPoisoning } = await import("../../src/core/memory.ts");
    return (text) => detectMemoryPoisoning(text);
  },
};

export interface TimingRequest {
  /** Set by the test that starts this file as a worker; anything else importing it runs nothing. */
  scrubberTiming: true;
  site: string;
  sizes: readonly [number, number];
}

/**
 * Four times the input in at most ten times the time (linear is four; quadratic, sixteen), the
 * slack `tests/helpers/growth.ts` allows, with a floor below which timings are too small to
 * compare. Eight was too tight on a busy machine: a Windows PC's full run measured a linear
 * case (some 4 times on a quiet one) at 8.1 times, after five measurements.
 */
export function withinBound(smallMs: number, largeMs: number): boolean {
  return largeMs < Math.max(150, smallMs * 10);
}

export type TimingMessage =
  | { kind: "start"; input: string }
  | { kind: "done"; input: string; smallMs: number; largeMs: number }
  | { kind: "end" };

const request = workerData as Partial<TimingRequest> | null;
if (parentPort && request?.scrubberTiming === true && request.site && request.sizes) {
  const port = parentPort;
  const { site, sizes } = request;
  const load = CALL_SITES[site];
  if (!load) throw new Error(`no call site named ${site}`);
  const scrub = await load();
  const time = (text: string): number => {
    const started = performance.now();
    scrub(text);
    return performance.now() - started;
  };
  for (const [input, make] of ADVERSARIAL) {
    port.postMessage({ kind: "start", input } satisfies TimingMessage);
    const small = make(sizes[0]);
    const large = make(sizes[1]);
    // Once to warm up (the first run compiles), then measured; while it looks slow, both sizes
    // are measured again in turn (at most four more times) and the fastest of each counts. A
    // pause on a busy machine is not the pattern's (a full run once took 212 ms where 27 ms is
    // usual, twice over), and a cost that grows with the square stays one however often it
    // is measured.
    time(small);
    let smallMs = time(small);
    let largeMs = time(large);
    for (let again = 0; again < 4 && !withinBound(smallMs, largeMs); again += 1) {
      smallMs = Math.min(smallMs, time(small));
      largeMs = Math.min(largeMs, time(large));
    }
    port.postMessage({ kind: "done", input, smallMs, largeMs } satisfies TimingMessage);
  }
  port.postMessage({ kind: "end" } satisfies TimingMessage);
}
