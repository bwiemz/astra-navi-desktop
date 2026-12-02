import { afterEach, describe, expect, it } from "vitest";
import {
  CONTRACT_TARGETS,
  createE2eSandbox,
  probeContractTarget,
  type E2eSandbox,
} from "../harness.ts";

interface ContinuityModuleLike extends Record<string, unknown> {
  redactDataImageUris?: (raw: string) => string;
  sanitizeHandoff?: (payload: Record<string, unknown>) => Record<string, unknown>;
  SessionContinuityManager?: new (options?: Record<string, unknown>) => {
    createHandoff(input: { from: string; to: string; summary: string }): { summary: string };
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

describe("Tier 5 Adversarial — Continuity SVG Data-URI Redaction Edges", () => {
  it("prevents stray closing tags in >256-tag SVG payloads from leaking trailing content, and preserves safe text after closed non-SVG <?xml?> payloads", async () => {
    await makeSandbox("t5-continuity-svg");
    const contMod = await probeContractTarget<ContinuityModuleLike>(CONTRACT_TARGETS.continuity);
    if (
      typeof contMod.redactDataImageUris !== "function" ||
      typeof contMod.sanitizeHandoff !== "function" ||
      typeof contMod.SessionContinuityManager !== "function"
    ) {
      throw new Error("Missing continuity exports.");
    }

    const open256 = Array.from({ length: 256 }, (_, i) => `<t${i}>`).join("");
    const close255To0 = Array.from({ length: 256 }, (_, i) => `</t${255 - i}>`).join("");
    const caseB2 =
      `prefix data:image/svg+xml,<?xml version="1.0"?>${open256}<svg/><t256>x</bogus>${close255To0}` +
      ` TRAILING_SECRET_EXPOSED</t256> after`;

    const redactedB2 = contMod.redactDataImageUris(caseB2);
    expect(redactedB2).not.toContain("TRAILING_SECRET_EXPOSED");
    expect(redactedB2).toBe("prefix [redacted-image] after");

    const handoffB2 = contMod.sanitizeHandoff({ summary: caseB2 });
    expect(handoffB2["summary"]).toBe("prefix [redacted-image] after");

    const mgr = new contMod.SessionContinuityManager({ enabled: true });
    expect(mgr.createHandoff({ from: "desktop", to: "mobile", summary: caseB2 }).summary).toBe(
      "prefix [redacted-image] after",
    );

    // Non-SVG <?xml?> + closed <div> without <svg> must not swallow SAFE_TRAILING
    const caseC = 'prefix data:image/svg+xml,<?xml version="1.0"?><div>hi</div> SAFE_TRAILING';
    expect(contMod.redactDataImageUris(caseC)).toBe("prefix [redacted-image] SAFE_TRAILING");

    // Unclosed non-SVG <?xml?><div> fails closed to end-of-string
    const caseCUnclosed =
      'prefix data:image/svg+xml,<?xml version="1.0"?><div>unclosed UNCLOSED_TAIL';
    expect(contMod.redactDataImageUris(caseCUnclosed)).toBe("prefix [redacted-image]");

    // >4096 distinct tags leaving untrackedOpenDepth > 0 MUST fail closed
    const open4096 = Array.from({ length: 4096 }, (_, i) => `<t${i}>`).join("");
    const close4095To0 = Array.from({ length: 4096 }, (_, i) => `</t${4095 - i}>`).join("");
    const caseB4096 =
      `prefix data:image/svg+xml,<?xml version="1.0"?>${open4096}<svg/><t4096>x</bogus>${close4095To0}` +
      ` TRAILING_SECRET_EXPOSED</t4096> after`;
    const redacted4096 = contMod.redactDataImageUris(caseB4096);
    expect(redacted4096).not.toContain("TRAILING_SECRET_EXPOSED");
    expect(redacted4096).toBe("prefix [redacted-image]");

    const unclosedUntracked =
      `prefix data:image/svg+xml,<?xml version="1.0"?>${open4096}<svg/><t4099> SECRET_INSIDE_UNTRACKED</t4099>`;
    const redactedUntracked = contMod.redactDataImageUris(unclosedUntracked);
    expect(redactedUntracked).not.toContain("SECRET_INSIDE_UNTRACKED");
    expect(redactedUntracked).toBe("prefix [redacted-image]");
  });
});
