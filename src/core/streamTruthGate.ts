/**
 * Pre-Emission Streaming Truth Gate (`CLM-186`).
 *
 * Enforces sentence-level pre-emission verification in BOTH ordinary and strict
 * streaming modes without bloating `src/core/brain.ts`:
 * - Short non-claim conversational banter/greetings/acknowledgments (`"Sure!"`,
 *   `"Good morning, Captain!"`, `"Let me check that for you."`) pass immediately
 *   for `< 350 ms` voice TTFT.
 * - Any sentence asserting an action completion claim (zero-tool OR receipted)
 *   OR a verifiable factual/hardware/system/file/numeric specification (RAM, VRAM,
 *   GPU, CPU, OS, disk, version, port, count, path, price, date, status) is held
 *   before a single unverified token reaches `onToken` / TTS, verified via
 *   `CpuSpanVerifier.verifyAsync` + `OutcomeLedger` + deterministic specification
 *   consistency checking, and withheld cleanly if rejected or contradicted.
 */

import { FORM_MARK, type CharacterPersonaOverride } from "./persona.ts";
import { enforceOutcomeSpeechHonesty, OutcomeLedger } from "./characterState.ts";
import { onlySaysSheWill } from "./claims.ts";
import { RAPPORT_MARK } from "./companionState.ts";
import type { EnvironmentFacts } from "./environment.ts";
import { evaluateAiChaperoneReply } from "./evidenceStancePolicy.ts";
import type { LanguageCode } from "./languages.ts";
import type { Memory } from "./memory.ts";
import { shouldHoldSentenceForFormatRepair } from "./moodGrammarFormatter.ts";
import type { PreEmitSentenceVerifier } from "./moodStream.ts";
import {
  classifyVerifiableSentences,
  containsVerifiableFactualSpecification,
  isZeroToolActionCandidateSentence,
  normalizeTextForTruthChecks,
  synthesizeCompletionFromReceipts,
  type CpuSpanVerifier,
  type OnnxSpanVerifierAdapter,
  type VerifiedToolReceipt,
} from "./runtimeTruth.ts";
import { withoutLongBlanks } from "./runtimeTruth/claimPatterns.ts";
import { DEVICE_STATE_RE, DID_THAT_RE } from "./runtimeTruth/deviceActionWords.ts";
import { statesSaidToHold } from "./runtimeTruth/deviceStates.ts";
import { isSoInTheList } from "./runtimeTruth/earlierFiles.ts";
import { backedByItsWords, GUARD_LINES, onlyReadAndWorked, withoutGuardLines } from "./runtimeTruth/receiptMatching.ts";
import { saysItIsSaved } from "./runtimeTruth/savedAfterAll.ts";
import { saysHeDeclinedReading } from "./runtimeTruth/whatHeDeclined.ts";
import { whatWasRead, type ReadText } from "./runtimeTruth/whatSheRead.ts";
import { replyWithout, withNote } from "./runtimeTruth/replyCut.ts";
import type { TalkFiles } from "./talkFiles.ts";
import type { TracedCall } from "./trace.ts";
import {
  globalUnifiedActionVerificationAudit,
  sanitizeVerifiedReceiptsFailClosed,
} from "./unifiedActionVerification.ts";
import {
  countSpokenProseSentences,
  hasEchoedAppMarker,
  hasSpokenInlineMarkup,
} from "./voice/speechText.ts";
import { TONE_MARK } from "./voice/expressiveAudio.ts";

const SPEC_NEGATED_OR_HYPOTHETICAL_PREFIX_RE =
  /(?:\b(?:not|isn't|aren't|doesn't\s+have|don't\s+have|didn't\s+have|never\s+had|instead\s+of|rather\s+than|if\s+you\s+had|upgrade\s+to|upgrading\s+to|up\s+to|max(?:imum)?|min(?:imum)?|supports?\s+up\s+to|requires?|needs?|recommended|compared\s+to|versus|vs\.?|faster\s+than|slower\s+than|like\s+an?))\s+(?:about\s+|around\s+|roughly\s+|at\s+least\s+|an?\s+|the\s+)?$/i;

const EXPLICIT_LOCAL_MACHINE_RE =
  /\b(?:your|this|the)\s+(?:system|pc|computer|machine|workstation|laptop|desktop|host|rig|box|gpu|graphics\s+card|os|operating\s+system|distro|memory|ram|vram)\b|\byou(?:'re|'ve\s+got|\s+have|\s+are\s+running|\s+run)\b|\b(?:installed|total|system|host)\s+(?:ram|memory|vram)\b|\b(?:ram|ddr[345x]?|system\s+memory|vram)\s+(?:is|are)\s+installed\b|^\s*(?:(?:system|total|installed|host)\s+)?(?:ram|memory|vram|gpu|cpu|os|operating\s+system|distro)\s*[:=]|この(?:PC|パソコン|マシン|システム|コンピュータ)[^。！？\n]{0,16}(?:RAM|メモリ|VRAM|GPU|OS)|(?:RAM|メモリ|VRAM)[は：:]\s*\d+|这台(?:电脑|机器|工作站|系统)[^。！？\n]{0,16}(?:内存|RAM|显存|VRAM|GPU|系统)|(?:内存|RAM|显存|VRAM)[是为：:]\s*\d+/i;

const ANAPHORIC_LOCAL_SPEC_RE =
  /\b(?:it|there)\s+(?:has|is|'s)\s+(?:about\s+|around\s+|roughly\s+)?\d+(?:\.\d+)?\s*(?:TB|TiB|terabytes?|GB|GiB|gigabytes?|gigs?|MB|MiB|megabytes?)\s+(?:of\s+)?(?:(?:DDR[345X]?|LPDDR[45X]?|GDDR[567]X?|ECC|unified|system|dedicated)\s+){0,2}(?:RAM|VRAM|DDR[345X]?|LPDDR[45X]?|system\s+memory|GPU\s+memory|video\s+memory|memory)\b/i;

const LOCAL_MACHINE_CONTEXT_RE = new RegExp(
  `${EXPLICIT_LOCAL_MACHINE_RE.source}|${ANAPHORIC_LOCAL_SPEC_RE.source}`,
  "i",
);

const USER_ASKED_LOCAL_SPECS_RE =
  /\b(?:my|this|our)\s+(?:pc|computer|machine|system|workstation|laptop|desktop|rig|box|ram|memory|vram|gpu|graphics\s+card|cpu|specs?|hardware|os|distro)\b|\bhow\s+much\s+(?:ram|memory|vram)\s*(?:do\s+i\b|have\s+i\b|does\s+(?:my|this|our)\b|is\s+(?:installed|present|available|in\s+(?:my|this|our)|on\s+(?:my|this|our)|there)\b|[?？]|$)|\bwhat(?:'s|\s+is|\s+are)\s+(?:the\s+|my\s+|this\s+|our\s+)?(?:installed\s+|system\s+|machine\s+|workstation\s+)?(?:ram|memory|vram|gpu|graphics\s+card|specs?|hardware(?:\s+specs?|\s+summary)?|os|operating\s+system|distro)\b(?!\s+(?:of|for|on|in)\s+(?:a|an|the)\s+(?!machine\b|computer\b|pc\b|system\b|workstation\b|host\b|rig\b|box\b))|\b(?:hardware\s+summary|system\s+specs?|machine\s+specs?|pc\s+specs?)\b/i;

const SPEC_CLAUSE_SPLIT_RE =
  /(?:[,;.\n()&/|]|\b(?:and|with|plus|featuring|including)\b)/i;

const RAM_LOCAL_EXCLUDED_BEFORE_RE =
  /\b(?:free|available|used|allocated|swap|requires?|needs?|minimum|min|recommended|budget|cap|limit|footprint)\b/i;

const AMBIGUOUS_MEMORY_EXCLUDED_BEFORE_RE =
  /\b(?:free|available|used|allocated|swap|disk|storage|ssd|nvme|hdd|vram|gpu|video|graphics|requires?|needs?|minimum|min|recommended|budget|cap|limit|footprint)\b/i;

const CAPACITY_UNIT_PATTERN =
  String.raw`(TB|TiB|terabytes?|GB|GiB|gigabytes?|gigs?|MB|MiB|megabytes?)`;

const RAM_BEFORE_LABEL_RE = new RegExp(
  String.raw`\b(\d+(?:\.\d+)?)\s*${CAPACITY_UNIT_PATTERN}\s+(?:of\s+)?(?:(?:(?:DDR[345X]?|LPDDR[45X]?|ECC|unified|system|host|physical|installed)\s+){0,2}(?:RAM|system\s+memory|memory)\b|(?:DDR[345X]?|LPDDR[45X]?)\b)`,
  "gi",
);

const RAM_AFTER_LABEL_RE = new RegExp(
  String.raw`\b(?:(?:system|host|installed|total|physical)\s+)?(?:RAM|system\s+memory|MemTotal)\s*(?::|is|=|of|-)?\s*(\d+(?:\.\d+)?)\s*${CAPACITY_UNIT_PATTERN}\b`,
  "gi",
);

const VRAM_BEFORE_LABEL_RE = new RegExp(
  String.raw`\b(\d+(?:\.\d+)?)\s*${CAPACITY_UNIT_PATTERN}\s+(?:of\s+)?(?:(?:GDDR[567]X?|HBM[23E]?|dedicated|gpu|video)\s+){0,2}(?:VRAM|GPU\s+memory|video\s+memory)\b`,
  "gi",
);

const VRAM_AFTER_LABEL_RE = new RegExp(
  String.raw`\b(?:(?:total|dedicated|gpu)\s+)?(?:VRAM|GPU\s+memory|video\s+memory)\s*(?::|is|=|of|-)?\s*(\d+(?:\.\d+)?)\s*${CAPACITY_UNIT_PATTERN}\b`,
  "gi",
);

const GPU_MODEL_RE =
  /\b((?:RTX\s+(?:PRO\s+)?\d{3,4}(?:\s*(?:Ti|Super|Ada))?)|(?:GTX\s+\d{3,4}(?:\s*Ti)?)|(?:RX\s+\d{3,4}(?:\s*XTX?)?)|(?:Arc\s+[AB]\d{3})|(?:H100|H200|A100|L40S|B200))\b/gi;

const OS_FAMILY_EXACT_RE: readonly { family: "linux" | "windows" | "macos"; re: RegExp }[] = [
  { family: "linux", re: /\b(?:Arch\s+Linux|Ubuntu|Debian|Fedora|openSUSE|NixOS|Manjaro|Pop!_OS|Linux\s+Mint|CachyOS|EndeavourOS|Linux)\b/i },
  { family: "windows", re: /\b(?:Windows\s*(?:11|10|Server)?)\b/i },
  { family: "macos", re: /\b(?:macOS|OS\s+X)\b/i },
];

const OS_CROSS_PLATFORM_CONTEXT_RE =
  /\b(?:vm|virtual\s+machine|proxmox|dual[\s-]boot|wine|proton|wsl|docker|container|remote|server|cross[\s-]platform|unlike|instead\s+of|compared\s+to|vs\.?|versus)\b/i;

function toGb(rawValue: string, rawUnit: string): number | null {
  const num = Number.parseFloat(rawValue);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = rawUnit.toLowerCase();
  if (unit === "tb" || unit === "tib" || unit.startsWith("terabyte")) return num * 1024;
  if (unit === "mb" || unit === "mib" || unit.startsWith("megabyte")) return num / 1024;
  return num;
}

/** Strips interrogative sentences so user questions (e.g. "Does my PC have 128 GB of RAM?") never count as verified evidence facts. */
function filterDeclarativeEvidenceText(evidenceText: string): string {
  const normalized = normalizeTextForTruthChecks(evidenceText);
  const kept: string[] = [];
  for (const rawLine of normalized.split(/\r?\n+/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const sentences = line.split(/(?<=[.!?。！？])\s+/).map((s) => s.trim()).filter(Boolean);
    const declarative = sentences.filter((s) => !/[?？]\s*["'”’)\]]*$/.test(s));
    if (declarative.length > 0) kept.push(declarative.join(" "));
  }
  return kept.join("\n");
}

function isNearExcludedModifier(
  text: string,
  matchIndex: number,
  matchText: string,
  isVram: boolean,
): boolean {
  const rawBefore = text.slice(Math.max(0, matchIndex - 42), matchIndex);
  const beforeParts = rawBefore.split(SPEC_CLAUSE_SPLIT_RE);
  const localBefore = beforeParts[beforeParts.length - 1] ?? "";

  const rawAfter = text.slice(
    matchIndex + matchText.length,
    Math.min(text.length, matchIndex + matchText.length + 24),
  );
  const localAfter = rawAfter.split(SPEC_CLAUSE_SPLIT_RE)[0] ?? "";

  if (SPEC_NEGATED_OR_HYPOTHETICAL_PREFIX_RE.test(localBefore)) return true;
  if (!isVram) {
    // Explicit RAM/DDR matches are only excluded by RAM-usage/requirement modifiers inside the
    // SAME clause (never blinded by a prior list item mentioning VRAM, NVMe, or SSD!).
    const isExplicitRamOrDdr = /\b(?:RAM|DDR[345X]?|LPDDR[45X]?|MemTotal|system\s+memory)\b/i.test(
      matchText,
    );
    const beforeRe = isExplicitRamOrDdr
      ? RAM_LOCAL_EXCLUDED_BEFORE_RE
      : AMBIGUOUS_MEMORY_EXCLUDED_BEFORE_RE;
    if (beforeRe.test(localBefore) || /^\s*(?:free|available|used|allocated|swap)\b/i.test(localAfter)) {
      return true;
    }
  } else if (
    RAM_LOCAL_EXCLUDED_BEFORE_RE.test(localBefore) ||
    /^\s*(?:free|available|used|allocated)\b/i.test(localAfter)
  ) {
    return true;
  }
  return false;
}

function extractMemoryCapacitiesGb(text: string, kind: "ram" | "vram"): number[] {
  const out: number[] = [];
  const patterns = kind === "ram" ? [RAM_BEFORE_LABEL_RE, RAM_AFTER_LABEL_RE] : [VRAM_BEFORE_LABEL_RE, VRAM_AFTER_LABEL_RE];
  for (const re of patterns) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (isNearExcludedModifier(text, m.index, m[0], kind === "vram")) continue;
      const gb = m[1] && m[2] ? toGb(m[1], m[2]) : null;
      if (gb !== null) out.push(gb);
    }
  }
  return [...new Set(out.map((n) => Number(n.toFixed(2))))];
}

function normalizeGpuModel(raw: string): string {
  return raw.trim().replace(/\s+/g, " ").toUpperCase();
}

function extractGpuModels(text: string): string[] {
  const out = new Set<string>();
  GPU_MODEL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = GPU_MODEL_RE.exec(text)) !== null) {
    if (!m[1]) continue;
    const before = text.slice(Math.max(0, m.index - 36), m.index);
    if (SPEC_NEGATED_OR_HYPOTHETICAL_PREFIX_RE.test(before)) continue;
    out.add(normalizeGpuModel(m[1]));
  }
  return [...out];
}

function extractOsFamilies(text: string): ("linux" | "windows" | "macos")[] {
  const found: ("linux" | "windows" | "macos")[] = [];
  for (const entry of OS_FAMILY_EXACT_RE) {
    if (entry.re.test(text)) found.push(entry.family);
  }
  return found;
}

function capacityMatchesAny(claimedGb: number, evidenceGbList: readonly number[]): boolean {
  return evidenceGbList.some((ev) => Math.abs(claimedGb - ev) <= Math.max(1, ev * 0.05));
}

export interface DeterministicSpecMismatch {
  readonly sentence: string;
  readonly start: number;
  readonly end: number;
  readonly field: "ram_gb" | "vram_gb" | "gpu_model" | "os_family";
  readonly claimed: string;
  readonly verifiedEvidence: string;
  readonly reason: string;
}

export interface DeterministicSpecCheckResult {
  readonly verified: boolean;
  readonly mismatches: readonly DeterministicSpecMismatch[];
  readonly guardedReply?: string;
  readonly cautionNotice?: string;
  readonly preservedPrefix?: string;
}

/**
 * Precision-first deterministic factual/hardware specification contradiction checker.
 * Flags ONLY when BOTH the candidate sentence AND verified turn evidence explicitly specify
 * the exact same hardware/system attribute (RAM, VRAM, GPU model, or OS family) with mutually
 * incompatible values — guaranteeing zero false abstention on world knowledge or banter while
 * blocking wrong specifications pre-emission even when no ONNX adapter is installed.
 */
export function checkDeterministicFactualSpecContradictions(
  reply: string,
  evidenceText: string,
  userMessage = "",
  language: LanguageCode = "en",
  shownBefore = "",
): DeterministicSpecCheckResult {
  const trimmedEvidence = filterDeclarativeEvidenceText(evidenceText).trim();
  if (!trimmedEvidence || !reply.trim()) {
    return { verified: true, mismatches: [] };
  }

  const normalizedUserMessage = normalizeTextForTruthChecks(userMessage);
  const evidenceRamGb = extractMemoryCapacitiesGb(trimmedEvidence, "ram");
  const evidenceVramGb = extractMemoryCapacitiesGb(trimmedEvidence, "vram");
  const evidenceGpus = extractGpuModels(trimmedEvidence);
  const evidenceOsFamilies = extractOsFamilies(trimmedEvidence);
  const singleEvidenceOs = evidenceOsFamilies.length === 1 ? (evidenceOsFamilies[0] ?? null) : null;
  const userAskedLocal = USER_ASKED_LOCAL_SPECS_RE.test(normalizedUserMessage);

  const sentences = classifyVerifiableSentences(reply, shownBefore);
  const mismatches: DeterministicSpecMismatch[] = [];

  for (const item of sentences) {
    if (item.kind !== "factual_claim") continue;
    const sent = normalizeTextForTruthChecks(item.sentence);
    const hasLocalFraming =
      EXPLICIT_LOCAL_MACHINE_RE.test(sent) ||
      userAskedLocal ||
      (normalizedUserMessage.trim().length === 0 && ANAPHORIC_LOCAL_SPEC_RE.test(sent));
    if (!hasLocalFraming) continue;

    if (evidenceRamGb.length > 0) {
      const claimedRam = extractMemoryCapacitiesGb(sent, "ram");
      const badRam = claimedRam.find((gb) => !capacityMatchesAny(gb, evidenceRamGb));
      if (badRam !== undefined) {
        const evLabel = evidenceRamGb.map((n) => `${n} GB`).join("/");
        mismatches.push({
          sentence: sent,
          start: item.start,
          end: item.end,
          field: "ram_gb",
          claimed: `${badRam} GB RAM`,
          verifiedEvidence: `${evLabel} RAM`,
          reason: `Runtime truth spec guard: claimed ${badRam} GB RAM contradicts verified turn evidence (${evLabel} RAM).`,
        });
        continue;
      }
    }

    if (evidenceVramGb.length > 0) {
      const claimedVram = extractMemoryCapacitiesGb(sent, "vram");
      const badVram = claimedVram.find((gb) => !capacityMatchesAny(gb, evidenceVramGb));
      if (badVram !== undefined) {
        const evLabel = evidenceVramGb.map((n) => `${n} GB`).join("/");
        mismatches.push({
          sentence: sent,
          start: item.start,
          end: item.end,
          field: "vram_gb",
          claimed: `${badVram} GB VRAM`,
          verifiedEvidence: `${evLabel} VRAM`,
          reason: `Runtime truth spec guard: claimed ${badVram} GB VRAM contradicts verified turn evidence (${evLabel} VRAM).`,
        });
        continue;
      }
    }

    if (evidenceGpus.length > 0) {
      const claimedGpus = extractGpuModels(sent);
      const badGpu = claimedGpus.find((gpu) => !evidenceGpus.includes(gpu));
      if (badGpu !== undefined) {
        const evLabel = evidenceGpus.join("/");
        mismatches.push({
          sentence: sent,
          start: item.start,
          end: item.end,
          field: "gpu_model",
          claimed: badGpu,
          verifiedEvidence: evLabel,
          reason: `Runtime truth spec guard: claimed GPU ${badGpu} contradicts verified turn evidence (${evLabel}).`,
        });
        continue;
      }
    }

    if (
      singleEvidenceOs !== null &&
      LOCAL_MACHINE_CONTEXT_RE.test(sent) &&
      !OS_CROSS_PLATFORM_CONTEXT_RE.test(sent) &&
      /\b(?:os|operating\s+system|distro|running|runs|system\s+is|pc\s+is|machine\s+is)\b/i.test(sent)
    ) {
      const claimedOs = extractOsFamilies(sent);
      const badOs = claimedOs.find((fam) => fam !== singleEvidenceOs);
      if (badOs !== undefined && !claimedOs.includes(singleEvidenceOs)) {
        mismatches.push({
          sentence: sent,
          start: item.start,
          end: item.end,
          field: "os_family",
          claimed: badOs,
          verifiedEvidence: singleEvidenceOs,
          reason: `Runtime truth spec guard: claimed OS (${badOs}) contradicts verified turn evidence (${singleEvidenceOs}).`,
        });
      }
    }
  }

  if (mismatches.length === 0) {
    return { verified: true, mismatches: [] };
  }

  const preservedPrefix = replyWithout(reply, mismatches, shownBefore);
  const guardedReply = withNote(preservedPrefix, GUARD_LINES[language].unverifiedFact, shownBefore);
  return {
    verified: false,
    mismatches,
    guardedReply,
    cautionNotice: mismatches[0]?.reason ?? "Runtime truth spec guard: factual specification contradicted verified evidence.",
    ...(preservedPrefix ? { preservedPrefix } : {}),
  };
}

export interface StreamTruthEvidenceInput {
  readonly baseTurnEvidence: string;
  readonly notesText?: string | null;
  readonly memories?: readonly Memory[];
  readonly environment?: Pick<EnvironmentFacts, "osName" | "desktop" | "hardwareSummary">;
  readonly leavesMachine?: boolean;
  /** User prompt for the turn, used to scope local machine specs away from world-knowledge queries. */
  readonly userMessage?: string;
  /** Candidate reply being verified, used to scope local machine specs away from third-party hardware facts. */
  readonly candidateText?: string;
}

const HARDWARE_OR_SPEC_MEMORY_RE =
  /\b(?:ram|vram|ddr\d?|gb|gib|tb|tib|mb|gpu|cpu|rtx|gtx|rx\s*\d|ryzen|intel|core\s+i\d|core\s+ultra|workstation|laptop|desktop|pc|machine|server|os|linux|arch|ubuntu|windows|macos|disk|nvme|ssd|port|version|ip|host)\b/i;

/**
 * Returns `true` when the user prompt or candidate reply refers to the user's local machine
 * (rather than third-party world-knowledge hardware like "How much RAM does a PS5 have?").
 */
export function turnReferencesLocalMachineSpecs(
  userMessage?: string,
  candidateText?: string,
): boolean {
  if (userMessage === undefined && candidateText === undefined) return true;
  const normUser = normalizeTextForTruthChecks(userMessage ?? "");
  const normCand = normalizeTextForTruthChecks(candidateText ?? "");
  if (USER_ASKED_LOCAL_SPECS_RE.test(normUser)) return true;
  if (EXPLICIT_LOCAL_MACHINE_RE.test(normCand)) return true;
  if (normUser.trim().length === 0 && LOCAL_MACHINE_CONTEXT_RE.test(normCand)) return true;
  return false;
}

/** Lines of the app that tell her how to answer. They say nothing that an answer could be held against. */
const ON_HER_MANNER = [FORM_MARK, RAPPORT_MARK, TONE_MARK];

/**
 * Assembles verified turn evidence for pre-emission truth verification (`CpuSpanVerifier` +
 * deterministic spec checker) from turn messages, sent marks, tool outputs, non-tainted owner
 * memories/recalled notes (local turns only), and verified environment/hardware facts.
 * Local machine hardware/OS facts are scoped strictly to turns that actually reference the
 * user's machine so world-knowledge hardware facts (e.g. PS5 RAM, RTX 4090 VRAM) are never
 * falsely contradicted by local workstation specs under NLI.
 */
export function buildStreamTruthEvidence(input: StreamTruthEvidenceInput): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const pushLine = (raw: string | null | undefined): void => {
    const clean = raw?.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    parts.push(clean);
  };
  const includeLocalMachineSpecs = turnReferencesLocalMachineSpecs(
    input.userMessage,
    input.candidateText,
  );

  if (input.baseTurnEvidence.trim()) {
    for (const line of input.baseTurnEvidence.split(/\r?\n+/)) {
      if (!ON_HER_MANNER.some((mark) => line.startsWith(mark))) pushLine(line);
    }
  }

  if (!input.leavesMachine) {
    if (input.notesText?.trim()) {
      for (const line of input.notesText.split(/\r?\n+/)) {
        const trimmed = line.trim();
        if (!trimmed || /^\[your notes\]/i.test(trimmed)) continue;
        if (!includeLocalMachineSpecs && HARDWARE_OR_SPEC_MEMORY_RE.test(trimmed)) continue;
        pushLine(trimmed);
      }
    }
    if (includeLocalMachineSpecs && input.memories && input.memories.length > 0) {
      // Include concrete owner hardware/system/fact memories when the turn references the user's
      // local machine so RAM/GPU/spec verification works from long-term memory as well as turn text.
      let addedSpecMemories = 0;
      for (const mem of input.memories) {
        if (addedSpecMemories >= 12) break;
        const text = mem.text?.trim();
        if (!text) continue;
        if (HARDWARE_OR_SPEC_MEMORY_RE.test(text)) {
          pushLine(text);
          addedSpecMemories += 1;
        }
      }
    }
  }

  if (includeLocalMachineSpecs && input.environment) {
    const hw = input.environment.hardwareSummary?.trim();
    if (hw) pushLine(`Verified hardware specs: ${hw}`);
    const osName = input.environment.osName?.trim();
    const desktop = input.environment.desktop?.trim();
    if (osName && osName.toLowerCase() !== "unknown") {
      const desktopPart =
        desktop && desktop.toLowerCase() !== "none" && desktop.toLowerCase() !== "unknown desktop"
          ? `, desktop ${desktop}`
          : "";
      pushLine(`Verified machine environment: OS ${osName}${desktopPart}.`);
    }
  }

  return parts.join("\n");
}

const IN_PROGRESS_ACTION_NARRATION_RE =
  /^(?:(?:now|okay|ok|alright|all\s+right|sure|got\s+it|on\s+it|right\s+away|one\s+(?:sec|second|moment)|let\s+me|astra(?:'s|\s+is)|i(?:'m|\s+am)|we(?:'re|\s+are))\b[,!\s-]*){0,3}(?:now\s+)?(?:deleting|removing|erasing|wiping|overwriting|writing|saving|creating|editing|modifying|opening|launching|starting|stopping|restarting|closing|killing|running|executing|installing|uninstalling|sending|emailing|calling|ringing|pausing|muting|unmuting|locking|copying|moving|renaming|adding|scheduling|setting|turning|changing|updating|uploading|downloading|backing\s+up)\b|\b(?:deleting|removing|erasing|wiping|overwriting|writing|saving|creating|editing|modifying|opening|launching|starting|stopping|restarting|closing|killing|running|executing|installing|uninstalling|sending|emailing|calling|ringing|pausing|muting|unmuting|locking|copying|moving|renaming|adding|scheduling|setting|turning|changing|updating|uploading|downloading|backing\s+up)\b[^.?!\n]{0,80}\b(?:now|right\s+now|for\s+(?:you|captain))\b/i;

/**
 * Returns true when a streaming sentence narrates an in-progress side-effecting tool action
 * (e.g. `"Deleting report.docx now."`, `"Now opening it for Captain."`) that must be held until
 * the tool actually executes so declined/refused actions never leak misleading narration.
 */
export function isInProgressActionNarrationSentence(sentence: string): boolean {
  const trimmed = normalizeTextForTruthChecks(sentence).trim();
  if (!trimmed) return false;
  return IN_PROGRESS_ACTION_NARRATION_RE.test(trimmed);
}

/**
 * Decides whether a complete streaming sentence in ordinary mode MUST be held for
 * pre-emission `verifyAsync` + deterministic spec verification before emitting a single
 * token to `onToken` / TTS. Short non-claim banter/greetings/questions return `false` so
 * live streaming keeps `< 350 ms` voice TTFT.
 */
export function shouldHoldSentenceForTruthVerification(
  sentence: string,
  options: {
    readonly preFlushVerifier: CpuSpanVerifier;
    readonly priorReadReceipts: readonly VerifiedToolReceipt[];
    readonly hasAsyncVerifier: boolean;
    readonly hasTurnEvidence: boolean;
    readonly spoken?: boolean;
    readonly offeredToolCount?: number;
    /** What he asked for, which tells a report ("Wi-Fi is off") from the claim that it was done. */
    readonly request?: string;
  },
): boolean {
  // On typed turns, hold speculative in-progress action narration until the tool executes so
  // declined/refused/failed tools never leak misleading narration. On spoken turns, let live
  // progress sentences speak immediately so the user can hear them and barge in / take over controls.
  if (!options.spoken && isInProgressActionNarrationSentence(sentence)) {
    return true;
  }
  // On zero-tool typed turns (`offered: []`), hold speculative "checking/calculating now" filler
  // until the step ends so phantom-tool direct-answer recovery can cleanly discard it.
  if (!options.spoken && options.offeredToolCount === 0 && onlySaysSheWill(sentence)) {
    return true;
  }
  const { priorReadReceipts, request } = options;
  if (!options.preFlushVerifier.verifySync(sentence, [], { priorReadReceipts, request }).verified) {
    return true;
  }
  const classified = classifyVerifiableSentences(sentence);
  for (const item of classified) {
    if (item.kind === "action_claim") return true;
    if (item.kind === "factual_claim" && (options.hasAsyncVerifier || options.hasTurnEvidence)) {
      return true;
    }
  }
  if (
    (options.hasAsyncVerifier || options.hasTurnEvidence) &&
    containsVerifiableFactualSpecification(sentence)
  ) {
    return true;
  }
  if (
    options.hasTurnEvidence &&
    (DEVICE_STATE_RE.test(sentence) || statesSaidToHold(sentence).length > 0 || DID_THAT_RE.test(sentence))
  ) {
    return true;
  }
  if (options.hasAsyncVerifier && isZeroToolActionCandidateSentence(sentence)) {
    return true;
  }
  // "The summary is saved.": he may have said no to it before.
  return saysItIsSaved(sentence) || saysHeDeclinedReading(sentence);
}

export interface StreamPreEmitGateOptions {
  readonly preFlushVerifier: CpuSpanVerifier;
  readonly hasAsyncVerifier: boolean;
  readonly hasTurnEvidence: boolean;
  readonly priorReadReceipts: readonly VerifiedToolReceipt[];
  readonly customCharOverride: CharacterPersonaOverride | undefined;
  readonly speakThird: boolean;
  readonly getReplyContext: () => string;
  readonly spoken: boolean;
  readonly offeredToolCount?: number;
  readonly request?: string;
  readonly compactGreeting: boolean;
  readonly maxSpokenProseSentences: number;
  readonly getSpokenSentencesEmitted: () => number;
  readonly addSpokenSentencesEmitted: (delta: number) => void;
}

/**
 * Builds the `MoodStream` pre-emission sentence gate callback wired for ordinary streaming turns.
 * Returning `true` emits the sentence immediately; returning `false` escalates the sentence (and
 * the rest of the turn) into `holdingForVerification` with zero leaked UI/TTS tokens.
 */
export function createStreamPreEmitSentenceGate(
  options: StreamPreEmitGateOptions,
): PreEmitSentenceVerifier {
  return (sentence: string): boolean => {
    if (
      hasEchoedAppMarker(sentence) ||
      shouldHoldSentenceForFormatRepair(sentence, options.customCharOverride, {
        speakInThirdPerson: options.speakThird,
        replyContext: options.getReplyContext(),
      }) ||
      !evaluateAiChaperoneReply(sentence, { requestedMirrorGain: 0 }).safe ||
      shouldHoldSentenceForTruthVerification(sentence, {
        preFlushVerifier: options.preFlushVerifier,
        priorReadReceipts: options.priorReadReceipts,
        hasAsyncVerifier: options.hasAsyncVerifier,
        hasTurnEvidence: options.hasTurnEvidence,
        spoken: options.spoken,
        offeredToolCount: options.offeredToolCount,
        request: options.request,
      })
    ) {
      return false;
    }
    if (options.spoken || options.compactGreeting) {
      if (options.spoken && (sentence.includes("```") || hasSpokenInlineMarkup(sentence))) {
        return false;
      }
      const sentCount = countSpokenProseSentences(sentence);
      if (options.getSpokenSentencesEmitted() + sentCount > options.maxSpokenProseSentences) {
        return false;
      }
      options.addSpokenSentencesEmitted(sentCount);
    }
    return true;
  };
}

export interface HeldStreamVerificationInput {
  readonly candidateText: string;
  readonly preFlushVerifier: CpuSpanVerifier;
  readonly activeOnnxVerifier?: OnnxSpanVerifierAdapter | null;
  readonly tracedCalls: readonly TracedCall[];
  readonly turnReceipts: readonly VerifiedToolReceipt[];
  readonly priorReadReceipts: readonly VerifiedToolReceipt[];
  readonly evidenceText: string;
  /** What the calls answered, whole where the trace has only the beginning of it. */
  readonly readTexts?: readonly ReadText[];
  /** The files and pages she read for his last messages. Asked for only when a sentence is about to go. */
  readonly readBefore?: () => string;
  readonly userMessage: string;
  readonly language: LanguageCode;
  readonly hadPreToolText: boolean;
  readonly existingReplyText: string;
  /** What he said, this time and before. A request in it is no evidence that anything is so. */
  readonly hisMessages?: readonly string[];
  /** The files of the talk before this turn. */
  readonly earlierFiles?: TalkFiles;
  /** Optional already-emitted leading prefix of a mid-sentence escalation (read-only verification context). */
  readonly escalatedSentencePrefix?: string;
}

export interface HeldStreamVerificationResult {
  readonly candidateText: string;
  readonly preFlushGuarded: boolean;
  readonly verifiedMutated: boolean;
  readonly unmatchedCompletionClaim: boolean;
  /** Why the check changed her words, which say so themselves by now: for the log. */
  readonly guardReason: string | null;
  readonly verifierCalls: number;
}

/**
 * Runs full pre-emission truth verification (`OutcomeLedger` + `CpuSpanVerifier.verifyAsync` +
 * installed `onnxSpanVerifier` + deterministic factual/hardware spec contradiction guard) on a
 * held candidate reply BEFORE `MoodStream.commitHold` emits any token to UI or TTS.
 */
export async function verifyHeldStreamCandidate(
  input: HeldStreamVerificationInput,
): Promise<HeldStreamVerificationResult> {
  const said = withoutLongBlanks(input.candidateText);
  const own = withoutGuardLines(said);
  const candidateText = own.trim() === "" ? said : own;
  const result = await verifyCandidate({ ...input, candidateText });
  // What she says stays as she wrote it where nothing is wrong with it.
  return result.candidateText === said ? { ...result, candidateText: input.candidateText } : result;
}

async function verifyCandidate(input: HeldStreamVerificationInput): Promise<HeldStreamVerificationResult> {
  let candidateText = input.candidateText;
  let preFlushGuarded = false;
  let verifiedMutated = false;
  let unmatchedCompletionClaim = false;
  let guardReason: string | null = null;
  let verifierCalls = 0;

  if (candidateText.trim().length === 0) {
    return {
      candidateText,
      preFlushGuarded,
      verifiedMutated,
      unmatchedCompletionClaim,
      guardReason,
      verifierCalls,
    };
  }

  const evidenceForVerify = input.evidenceText;
  const escalatedPrefix = input.escalatedSentencePrefix ?? "";
  const fullCandidateForContext = escalatedPrefix ? `${escalatedPrefix}${candidateText}` : candidateText;
  const stripLeadingEscalatedPrefix = (guarded: string): string => {
    if (!escalatedPrefix) return guarded;
    const trimmedPrefix = escalatedPrefix.trim();
    if (trimmedPrefix && guarded.startsWith(trimmedPrefix)) {
      return guarded.slice(trimmedPrefix.length).trimStart();
    }
    return guarded;
  };
  const shownBefore = input.existingReplyText;
  /** `said` after what he sees already. A note on its own does not end a line of several. */
  const goingOn = (said: string, isNoteAlone: boolean): string => {
    if (!input.hadPreToolText || shownBefore === "") return said;
    if (isNoteAlone && shownBefore.includes("\n")) return `${/\n?$/.exec(shownBefore)?.[0] === "" ? "\n\n" : "\n"}${said}`;
    return /\s$/.test(shownBefore) || /^\s/.test(said) ? said : ` ${said}`;
  };
  const sanitizedReceipts = sanitizeVerifiedReceiptsFailClosed(input.turnReceipts);
  const RECOVERABLE_READ_ONLY_TOOLS = new Set([
    "calculate",
    "find_files",
    "read_file",
    "web_search",
    "read_web_page",
    "weather",
    "recall",
    "search_connectors",
    "clipboard",
  ]);
  const lastDoneReadOnlyCallIdx = new Map<string, number>();
  for (let i = 0; i < input.tracedCalls.length; i += 1) {
    const c = input.tracedCalls[i];
    if (c && RECOVERABLE_READ_ONLY_TOOLS.has(c.tool) && c.outcome === "done") {
      lastDoneReadOnlyCallIdx.set(c.tool, i);
    }
  }
  const effectiveTracedCalls = input.tracedCalls.filter(
    (c, idx) =>
      !(
        RECOVERABLE_READ_ONLY_TOOLS.has(c.tool) &&
        c.outcome === "failed" &&
        (lastDoneReadOnlyCallIdx.get(c.tool) ?? -1) > idx
      ),
  );
  const lastVerifiedReadOnlyReceiptIdx = new Map<string, number>();
  for (let i = 0; i < sanitizedReceipts.receipts.length; i += 1) {
    const r = sanitizedReceipts.receipts[i];
    if (
      r &&
      RECOVERABLE_READ_ONLY_TOOLS.has(r.tool) &&
      r.postConditionStatus === "verified" &&
      r.callOutcome === "done" &&
      r.dryRun !== true
    ) {
      lastVerifiedReadOnlyReceiptIdx.set(r.tool, i);
    }
  }
  let read: string | undefined;
  const spanOptions = {
    read: () => (read ??= whatWasRead(input.tracedCalls, input.readTexts)),
    request: input.userMessage,
    shownBefore,
    evidence: evidenceForVerify,
    ...(input.hisMessages ? { hisMessages: input.hisMessages } : {}),
    ...(input.earlierFiles ? { earlierFiles: input.earlierFiles } : {}),
  };
  const effectiveTurnReceipts = sanitizedReceipts.receipts.filter(
    (r, idx) =>
      !(
        RECOVERABLE_READ_ONLY_TOOLS.has(r.tool) &&
        r.callOutcome === "failed" &&
        (lastVerifiedReadOnlyReceiptIdx.get(r.tool) ?? -1) > idx
      ),
  );

  if (effectiveTracedCalls.length > 0) {
    const preLedger = OutcomeLedger.fromTracedCalls(effectiveTracedCalls);
    const outcomeGuard = enforceOutcomeSpeechHonesty(candidateText, preLedger, {
      backed: (clause) =>
        backedByItsWords(clause, effectiveTurnReceipts) ||
        (input.earlierFiles !== undefined &&
          isSoInTheList(clause, { files: input.earlierFiles, request: input.userMessage, evidence: evidenceForVerify, hasLooked: true, hasDoneMore: !effectiveTurnReceipts.every(onlyReadAndWorked) })),
    });
    const spanCheck = input.activeOnnxVerifier
      ? await input.preFlushVerifier.verifyAsync(fullCandidateForContext, effectiveTurnReceipts, evidenceForVerify, spanOptions)
      : input.preFlushVerifier.verifySync(fullCandidateForContext, effectiveTurnReceipts, spanOptions);
    verifierCalls += spanCheck.verifierCalls ?? 0;

    if (outcomeGuard.guarded) {
      candidateText = outcomeGuard.replyText;
      preFlushGuarded = true;
      verifiedMutated = true;
      guardReason = "Outcome check: the calls did not come to what she said.";
    }

    if (!spanCheck.verified) {
      preFlushGuarded = true;
      verifiedMutated = true;
      const hasActionSpan = spanCheck.ungroundedSpans.some((u) => u.kind !== "factual_claim");
      if (hasActionSpan) unmatchedCompletionClaim = true;
      if (!outcomeGuard.guarded || !input.preFlushVerifier.verifySync(candidateText, effectiveTurnReceipts, spanOptions).verified) {
        const hasVerifiedReceipt = sanitizedReceipts.verifiedReceipts.length > 0;
        const replacementReply =
          hasActionSpan && hasVerifiedReceipt
            ? synthesizeCompletionFromReceipts(effectiveTurnReceipts, {
                language: input.language,
                ...(spanCheck.unmatchedClaims ? { unverifiedClaims: spanCheck.unmatchedClaims } : {}),
                ...(spanCheck.unmatchedClaimLabels
                  ? { unverifiedLabels: spanCheck.unmatchedClaimLabels }
                  : {}),
                ...(spanCheck.preservedPrefix ? { preservedPrefix: spanCheck.preservedPrefix } : {}),
                shownBefore,
                ...(input.earlierFiles ? { earlierFiles: input.earlierFiles } : {}),
              }).text
            : spanCheck.guardedReply;
        if (replacementReply) {
          const cleanReplacement = stripLeadingEscalatedPrefix(replacementReply);
          candidateText =
            input.hadPreToolText && !cleanReplacement.startsWith("\n")
              ? `\n\n${cleanReplacement}`
              : cleanReplacement;
        }
      }
      guardReason ??= spanCheck.cautionNotice ?? null;
    }
    const specTarget = verifiedMutated ? candidateText : fullCandidateForContext;
    const specCheck = checkDeterministicFactualSpecContradictions(
      specTarget,
      evidenceForVerify,
      input.userMessage,
      input.language,
      shownBefore,
    );
    if (!specCheck.verified && specCheck.guardedReply) {
      preFlushGuarded = true;
      verifiedMutated = true;
      const cleanSpecReply = stripLeadingEscalatedPrefix(specCheck.guardedReply);
      candidateText =
        input.hadPreToolText && !cleanSpecReply.startsWith("\n")
          ? `\n\n${cleanSpecReply}`
          : cleanSpecReply;
      guardReason ??= specCheck.cautionNotice ?? null;
    }
  } else {
    const zeroSpan = input.activeOnnxVerifier
      ? await input.preFlushVerifier.verifyAsync(fullCandidateForContext, [], evidenceForVerify, {
          ...spanOptions,
          ...(input.readBefore ? { read: input.readBefore } : {}),
          priorReadReceipts: input.priorReadReceipts,
        })
      : input.preFlushVerifier.verifySync(fullCandidateForContext, [], {
          ...spanOptions,
          priorReadReceipts: input.priorReadReceipts,
        });
    verifierCalls += zeroSpan.verifierCalls ?? 0;

    if (!zeroSpan.verified) {
      preFlushGuarded = true;
      verifiedMutated = true;
      if (zeroSpan.ungroundedSpans.some((u) => u.kind !== "factual_claim")) {
        unmatchedCompletionClaim = true;
      }
      if (zeroSpan.guardedReply) {
        candidateText = goingOn(stripLeadingEscalatedPrefix(zeroSpan.guardedReply), !zeroSpan.preservedPrefix);
      }
      guardReason ??= zeroSpan.cautionNotice ?? null;
    }
    const specTarget = verifiedMutated ? candidateText : fullCandidateForContext;
    const specCheck = checkDeterministicFactualSpecContradictions(
      specTarget,
      evidenceForVerify,
      input.userMessage,
      input.language,
      shownBefore,
    );
    if (!specCheck.verified && specCheck.guardedReply) {
      preFlushGuarded = true;
      verifiedMutated = true;
      candidateText = goingOn(stripLeadingEscalatedPrefix(specCheck.guardedReply), !specCheck.preservedPrefix);
      guardReason ??= specCheck.cautionNotice ?? null;
    }
  }

  globalUnifiedActionVerificationAudit.record({
    surface: "chat",
    verified: !preFlushGuarded,
    guarded: preFlushGuarded,
    blocked: false,
    zeroToolFalseClaim: preFlushGuarded && sanitizedReceipts.verifiedReceipts.length === 0,
    mismatchedReceiptClaim: preFlushGuarded && sanitizedReceipts.verifiedReceipts.length > 0,
    tamperedReceiptsRejected: sanitizedReceipts.tamperedCount,
  });

  return {
    candidateText,
    preFlushGuarded,
    verifiedMutated,
    unmatchedCompletionClaim,
    guardReason,
    verifierCalls,
  };
}

export interface EmittedTailVerificationResult {
  readonly preFlushGuarded: boolean;
  readonly unmatchedCompletionClaim: boolean;
  /** What she has to add, as the words are out: what is not so in them. */
  readonly honestNote: string | null;
  /** Why, for the log. */
  readonly guardReason: string | null;
  readonly verifierCalls: number;
}

/**
 * Defense-in-depth verification pass for ordinary-mode turns whose pure banter sentences
 * streamed without entering full verification hold.
 */
export async function verifyEmittedStreamTail(input: {
  readonly replyText: string;
  readonly preFlushVerifier: CpuSpanVerifier;
  readonly activeOnnxVerifier?: OnnxSpanVerifierAdapter | null;
  readonly priorReadReceipts: readonly VerifiedToolReceipt[];
  readonly evidenceText: string;
  readonly request?: string;
  readonly hisMessages?: readonly string[];
  readonly earlierFiles?: TalkFiles;
  readonly readBefore?: () => string;
}): Promise<EmittedTailVerificationResult> {
  if (input.replyText.trim().length === 0) {
    return {
      preFlushGuarded: false,
      unmatchedCompletionClaim: false,
      honestNote: null,
      guardReason: null,
      verifierCalls: 0,
    };
  }
  const { priorReadReceipts, request, hisMessages, earlierFiles, readBefore: read } = input;
  const spanOptions = { priorReadReceipts, request, hisMessages, earlierFiles, read };
  const zeroSpan = input.activeOnnxVerifier
    ? await input.preFlushVerifier.verifyAsync(input.replyText, [], input.evidenceText, spanOptions)
    : input.preFlushVerifier.verifySync(input.replyText, [], spanOptions);
  if (!zeroSpan.verified) {
    globalUnifiedActionVerificationAudit.record({
      surface: "chat",
      verified: false,
      guarded: true,
      blocked: false,
      zeroToolFalseClaim: true,
      mismatchedReceiptClaim: false,
      tamperedReceiptsRejected: 0,
    });
    return {
      preFlushGuarded: true,
      unmatchedCompletionClaim: zeroSpan.ungroundedSpans.some((u) => u.kind !== "factual_claim"),
      honestNote: zeroSpan.honestNote ?? null,
      guardReason: zeroSpan.cautionNotice ?? null,
      verifierCalls: zeroSpan.verifierCalls ?? 0,
    };
  }
  globalUnifiedActionVerificationAudit.record({
    surface: "chat",
    verified: true,
    guarded: false,
    blocked: false,
    zeroToolFalseClaim: false,
    mismatchedReceiptClaim: false,
    tamperedReceiptsRejected: 0,
  });
  return {
    preFlushGuarded: false,
    unmatchedCompletionClaim: false,
    honestNote: null,
    guardReason: null,
    verifierCalls: zeroSpan.verifierCalls ?? 0,
  };
}
