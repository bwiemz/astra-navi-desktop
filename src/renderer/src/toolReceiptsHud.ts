/**
 * Decoupled `VerifiedToolReceipt` Badge Strip (`H1.2` Runtime Truth UI):
 *
 * Renders cryptographically hashed tool execution receipts (`VerifiedToolReceipt`)
 * strictly outside the free-form LLM `#reply` container so users can distinguish
 * verified post-condition tool outcomes from unverified prose. One line says how it went;
 * the receipts themselves unfold under it.
 *
 * Security invariants:
 * - Zero `node:*` imports (strictly browser-safe under `tsconfig.web.json`).
 * - Strictly `document.createElement` + `textContent` ONLY (zero `innerHTML` or HTML sinks).
 * - Clamps untrusted tool names and summary strings to bounded lengths.
 */

export interface RendererPostConditionAssertion {
  check: string;
  passed: boolean;
  detail: string;
}

export interface RendererVerifiedToolReceipt {
  receiptId: string;
  tool: string;
  argsHashSha256: string;
  callOutcome: string;
  postConditionStatus: "verified" | "failed" | "unverified";
  assertions: readonly RendererPostConditionAssertion[];
  stateDiffSummary: string;
  recordedAtIso: string;
  receiptHashSha256: string;
}

export interface ToolReceiptsBrainEvent {
  type: "tool-receipts";
  receipts: readonly RendererVerifiedToolReceipt[];
}

const VALID_RECEIPT_STATUSES: ReadonlySet<string> = new Set([
  "verified",
  "failed",
  "unverified",
]);
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const MAX_VISIBLE_RECEIPTS = 8;

function sanitizeReceipt(raw: unknown): RendererVerifiedToolReceipt | null {
  if (!raw || typeof raw !== "object") return null;
  const rec = raw as Record<string, unknown>;
  const tool = typeof rec["tool"] === "string" ? rec["tool"].trim().slice(0, 64) : "";
  const receiptId = typeof rec["receiptId"] === "string" ? rec["receiptId"].trim().slice(0, 64) : "";
  const hashRaw =
    typeof rec["receiptHashSha256"] === "string" ? rec["receiptHashSha256"].trim() : "";
  const argsHashRaw =
    typeof rec["argsHashSha256"] === "string" ? rec["argsHashSha256"].trim() : "";
  const statusRaw = rec["postConditionStatus"];
  if (!tool || !HEX_SHA256_RE.test(hashRaw)) return null;
  const postConditionStatus: RendererVerifiedToolReceipt["postConditionStatus"] =
    typeof statusRaw === "string" && VALID_RECEIPT_STATUSES.has(statusRaw)
      ? (statusRaw as RendererVerifiedToolReceipt["postConditionStatus"])
      : "unverified";
  const rawAssertions = Array.isArray(rec["assertions"]) ? rec["assertions"] : [];
  const assertions: RendererPostConditionAssertion[] = [];
  for (const item of rawAssertions.slice(0, 12)) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    if (typeof a["check"] !== "string") continue;
    assertions.push({
      check: a["check"].trim().slice(0, 48),
      passed: a["passed"] === true,
      detail: typeof a["detail"] === "string" ? a["detail"].trim().slice(0, 120) : "",
    });
  }
  const summary =
    typeof rec["stateDiffSummary"] === "string"
      ? rec["stateDiffSummary"].replace(/[\r\n\t]+/g, " ").trim().slice(0, 140)
      : "";
  return {
    receiptId: receiptId || hashRaw.slice(0, 12),
    tool,
    argsHashSha256: HEX_SHA256_RE.test(argsHashRaw) ? argsHashRaw.toLowerCase() : "",
    callOutcome:
      typeof rec["callOutcome"] === "string" ? rec["callOutcome"].trim().slice(0, 32) : "done",
    postConditionStatus,
    assertions,
    stateDiffSummary: summary,
    recordedAtIso:
      typeof rec["recordedAtIso"] === "string" ? rec["recordedAtIso"].trim().slice(0, 40) : "",
    receiptHashSha256: hashRaw.toLowerCase(),
  };
}

/**
 * Type guard recognizing `{ type: "tool-receipts", receipts }` on `BrainEvent` streams
 * cleanly both standalone against `origin/main` and once unified in `src/shared/ipc.ts`.
 */
export function isToolReceiptsBrainEvent(event: unknown): event is ToolReceiptsBrainEvent {
  if (!event || typeof event !== "object") return false;
  const rec = event as Record<string, unknown>;
  return rec["type"] === "tool-receipts" && Array.isArray(rec["receipts"]);
}

export interface ToolReceiptsBadgeController {
  setReceipts(rawReceipts: readonly unknown[]): number;
  clear(): void;
  count(): number;
  getReceipts(): readonly RendererVerifiedToolReceipt[];
  rootElement(): HTMLElement;
}

function statusMeta(status: RendererVerifiedToolReceipt["postConditionStatus"]): {
  glyph: string;
  label: string;
} {
  switch (status) {
    case "verified":
      return { glyph: "✓", label: "Done" };
    case "failed":
      return { glyph: "✗", label: "Did not work" };
    case "unverified":
    default:
      return { glyph: "○", label: "Not checked" };
  }
}

/** The one line: whether what she did was looked at afterwards, and found done. */
function outcomeOf(receipts: readonly RendererVerifiedToolReceipt[]): string {
  const failed = receipts.filter((one) => one.postConditionStatus === "failed").length;
  const done = receipts.filter((one) => one.postConditionStatus === "verified").length;
  if (failed > 0) {
    return receipts.length === 1 ? "Checked: it did not work" : `Checked: ${failed} of ${receipts.length} did not work`;
  }
  if (done === receipts.length) {
    return receipts.length === 1 ? "Checked: it is done" : `Checked: all ${done} are done`;
  }
  return done === 0 ? "Not checked afterwards" : `Checked: ${done} of ${receipts.length} are done`;
}

/**
 * Mounts and manages the decoupled `#tool-receipts` badge strip inside the renderer DOM.
 * Guaranteed strictly outside `#reply` so LLM prose cannot spoof or alter receipt chips.
 */
export function createToolReceiptsBadgeController(
  container: HTMLElement,
): ToolReceiptsBadgeController {
  const doc = container.ownerDocument ?? document;
  let receipts: RendererVerifiedToolReceipt[] = [];

  container.classList.add("tool-receipts");
  container.setAttribute("role", "region");
  container.setAttribute("aria-label", "What she did, checked afterwards");
  container.hidden = true;

  const render = (): void => {
    container.replaceChildren();
    if (receipts.length === 0) {
      container.hidden = true;
      return;
    }
    container.hidden = false;
    const box = doc.createElement("details");
    box.className = "fold";
    box.dataset["failed"] = String(receipts.some((one) => one.postConditionStatus === "failed"));
    const line = doc.createElement("summary");
    line.textContent = outcomeOf(receipts);
    box.append(line);
    container.append(box);
    for (const receipt of receipts) {
      const badge = doc.createElement("div");
      badge.className = "tool-receipt-badge";
      badge.dataset["status"] = receipt.postConditionStatus;
      badge.dataset["tool"] = receipt.tool;
      badge.dataset["receiptId"] = receipt.receiptId;
      badge.dataset["receiptHash"] = receipt.receiptHashSha256;

      const meta = statusMeta(receipt.postConditionStatus);
      const statusSpan = doc.createElement("span");
      statusSpan.className = "tool-receipt-status";
      statusSpan.textContent = `${meta.glyph} ${meta.label}`;

      const toolSpan = doc.createElement("span");
      toolSpan.className = "tool-receipt-tool";
      toolSpan.textContent = receipt.tool;

      const hashSpan = doc.createElement("code");
      hashSpan.className = "tool-receipt-hash";
      hashSpan.textContent = receipt.receiptHashSha256.slice(0, 12);
      hashSpan.title = `SHA-256 receipt: ${receipt.receiptHashSha256}`;

      badge.append(statusSpan, toolSpan, hashSpan);

      if (receipt.assertions.length > 0) {
        const passed = receipt.assertions.filter((a) => a.passed).length;
        const checksSpan = doc.createElement("span");
        checksSpan.className = "tool-receipt-checks";
        checksSpan.textContent = `${passed}/${receipt.assertions.length} checks`;
        badge.append(checksSpan);
      }

      if (receipt.stateDiffSummary) {
        const summarySpan = doc.createElement("span");
        summarySpan.className = "tool-receipt-summary";
        summarySpan.textContent = receipt.stateDiffSummary;
        badge.append(summarySpan);
      }

      const tooltipParts = [
        `${meta.label}: ${receipt.tool}`,
        `Receipt SHA-256: ${receipt.receiptHashSha256}`,
      ];
      if (receipt.stateDiffSummary) tooltipParts.push(receipt.stateDiffSummary);
      badge.title = tooltipParts.join("\n");

      box.append(badge);
    }
  };

  return {
    setReceipts(rawReceipts: readonly unknown[]): number {
      const clean: RendererVerifiedToolReceipt[] = [];
      for (const item of rawReceipts) {
        if (clean.length >= MAX_VISIBLE_RECEIPTS) break;
        const parsed = sanitizeReceipt(item);
        if (parsed) clean.push(parsed);
      }
      receipts = clean;
      render();
      return receipts.length;
    },
    clear(): void {
      if (receipts.length === 0 && container.hidden) return;
      receipts = [];
      render();
    },
    count: () => receipts.length,
    getReceipts: () => receipts.map((r) => ({ ...r, assertions: [...r.assertions] })),
    rootElement: () => container,
  };
}
