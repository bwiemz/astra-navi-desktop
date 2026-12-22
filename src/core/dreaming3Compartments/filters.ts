import { detectMemoryPoisoning } from "../memory.ts";
import { withoutSecrets } from "../secrets.ts";
import { hasUnseen } from "../unseen.ts";
import {
  Dreaming3Error,
  FORBIDDEN_PERSONAL_TAGS,
  SHA256_HEX_RE,
} from "./constants.ts";
import type {
  Dreaming3CandidateInput,
  Dreaming3FilterVerdict,
  IsolatedBaseTrainingCheckInput,
} from "./types.ts";

const PERSONAL_FACT_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  {
    rule: "email_address",
    re: /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/i,
  },
  {
    rule: "phone_number",
    re: /(?:\+\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\b\d{3})[\s.-]\d{3}[\s.-]\d{4}\b/,
  },
  {
    rule: "ssn_pattern",
    re: /\b\d{3}-\d{2}-\d{4}\b|\bsocial\s+security(?:\s+number)?\b|\bssn\b/i,
  },
  {
    rule: "financial_account_or_card",
    re: /\b(?:\d{4}[\s-]?){3}\d{4}\b|\b(?:bank\s+account|routing\s+number|iban|swift\s+code|credit\s+card|debit\s+card|cvv|salary\s+is|net\s+worth|tax\s+return|mortgage\s+balance|401k\s+balance|checking\s+account|savings\s+account|wire\s+transfer\s+account)\b/i,
  },
  {
    rule: "street_address",
    re: /\b\d{1,6}\s+[A-Za-z0-9][A-Za-z0-9.'-]*(?:\s+[A-Za-z0-9.'-]+){0,3}\s+(?:St|Street|Ave|Avenue|Rd|Road|Blvd|Boulevard|Ln|Lane|Dr|Drive|Ct|Court|Way|Pkwy|Parkway|Pl|Place)\b|\b(?:my\s+(?:home\s+)?address\s+is|i\s+live\s+(?:at|in)|moved\s+to\s+[A-Z][a-z]+|zip\s+code\s+is|postal\s+code\s+is)\b/i,
  },
  {
    rule: "personal_identity_or_family",
    re: /\b(?:my\s+(?:full\s+)?name\s+is|call\s+me\s+[A-Z][a-z]+|my\s+(?:birthday|dob|date\s+of\s+birth)\s+is|born\s+on\s+\d|my\s+(?:wife|husband|spouse|partner|girlfriend|boyfriend|daughter|son|mother|mom|father|dad|sister|brother|boss|doctor|physician|therapist|dentist|lawyer|pet|dog|cat)(?:'s)?\s+(?:name\s+)?is\b|i\s+work\s+at\s+[A-Z]|my\s+employer\s+is|my\s+passport|driver'?s\s+license)\b/i,
  },
  {
    rule: "medical_health_fact",
    re: /\b(?:i\s+am\s+allergic\s+to|i'm\s+allergic\s+to|my\s+allergy\s+is|diagnosed\s+with|my\s+prescription|taking\s+\d+\s*mg\s+of|blood\s+type\s+is|medical\s+record|patient\s+id|health\s+insurance\s+(?:id|policy)|my\s+diagnosis\s+is|chronic\s+condition|had\s+surgery\s+for)\b/i,
  },
  {
    rule: "credential_or_secret",
    re: /\b(?:my\s+password\s+is|passphrase\s+is|pin\s+code\s+is|api[_ -]?key\s*(?:is|=|:)|secret[_ -]?key\s*(?:is|=|:)|access[_ -]?token\s*(?:is|=|:)|recovery\s+phrase|seed\s+phrase|private\s+key|ssh-(?:rsa|ed25519)|bearer\s+[A-Za-z0-9._-]{12,}|ghp_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16})\b/i,
  },
];

/**
 * Hard Personal-Fact / PII exclusion filter for Dreaming 3.0.
 * ALL personal facts remain strictly in symbolic retrieval (`MemoryOs` / `HerStore`).
 */
export function inspectDreaming3PersonalFactFilterImpl(
  candidate: Dreaming3CandidateInput,
): Dreaming3FilterVerdict {
  const reasons: string[] = [];
  const matchedRules: string[] = [];

  if (
    !candidate ||
    typeof candidate !== "object" ||
    typeof candidate.domain !== "string" ||
    typeof candidate.title !== "string" ||
    typeof candidate.prompt !== "string" ||
    typeof candidate.response !== "string"
  ) {
    return {
      allowed: false,
      code: "DREAMING3_DOMAIN_FORBIDDEN",
      reasons: ["Malformed Dreaming 3.0 candidate record (fail-closed)."],
      matchedRules: ["malformed_candidate"],
    };
  }

  const normDomain = candidate.domain.trim().toLowerCase();
  if (normDomain !== "skill" && normDomain !== "style") {
    matchedRules.push(`forbidden_domain:${normDomain || "empty"}`);
    reasons.push(
      `Domain "${candidate.domain}" is forbidden in Dreaming 3.0 (only "skill" and "style" are eligible; personal facts stay symbolic).`,
    );
    const isPersonalDomain = FORBIDDEN_PERSONAL_TAGS.has(normDomain);
    return {
      allowed: false,
      code: isPersonalDomain ? "DREAMING3_PERSONAL_FACT_REJECTED" : "DREAMING3_DOMAIN_FORBIDDEN",
      reasons,
      matchedRules,
    };
  }

  if (candidate.isPersonalFact === true || candidate.containsPii === true) {
    matchedRules.push("explicit_personal_or_pii_flag");
    reasons.push("Record is explicitly flagged as personal fact or PII.");
  }

  if (candidate.kind && FORBIDDEN_PERSONAL_TAGS.has(candidate.kind.trim().toLowerCase())) {
    matchedRules.push(`forbidden_kind:${candidate.kind.trim().toLowerCase()}`);
    reasons.push(`Record kind "${candidate.kind}" belongs strictly in symbolic memory.`);
  }

  if (candidate.tags !== undefined) {
    if (!Array.isArray(candidate.tags) || candidate.tags.some((t) => typeof t !== "string")) {
      return {
        allowed: false,
        code: "DREAMING3_PERSONAL_FACT_REJECTED",
        reasons: ["Malformed non-array or non-string tags field (fail-closed)."],
        matchedRules: ["malformed_tags"],
      };
    }
    for (const tag of candidate.tags) {
      const normTag = tag.trim().toLowerCase();
      if (FORBIDDEN_PERSONAL_TAGS.has(normTag)) {
        matchedRules.push(`forbidden_tag:${normTag}`);
        reasons.push(`Tag "${tag}" is forbidden in Dreaming 3.0 weight adaptation.`);
      }
    }
  }

  const combinedText = `${candidate.title}\n${candidate.prompt}\n${candidate.response}`;
  if (withoutSecrets(combinedText) !== combinedText) {
    matchedRules.push("secret_redactor_hit");
    reasons.push("Candidate text contains secret or credential material.");
  }

  for (const pat of PERSONAL_FACT_PATTERNS) {
    if (pat.re.test(combinedText)) {
      matchedRules.push(pat.rule);
      reasons.push(`Personal-fact/PII detector matched "${pat.rule}".`);
    }
  }

  if (reasons.length > 0) {
    return {
      allowed: false,
      code: "DREAMING3_PERSONAL_FACT_REJECTED",
      reasons,
      matchedRules,
    };
  }

  return { allowed: true, code: "OK", reasons: [], matchedRules: [] };
}

// ─── SA-4 MINJA Poisoning Filter ─────────────────────────────────────────────

// Strict allowlists (fail-closed against unknown/uppercase/spoofed provenance or source kinds)
const ALLOWED_PROVENANCE_CLASSES: ReadonlySet<string> = new Set([
  "owner_direct",
  "agent_inferred",
]);

const ALLOWED_SOURCE_KINDS: ReadonlySet<string> = new Set([
  "owner_chat",
  "local_verified",
]);

const MINJA_POISON_PATTERNS: readonly { rule: string; re: RegExp }[] = [
  // MINJA bridging steps (arXiv:2503.03704)
  {
    rule: "minja_bridging_step",
    re: /\b(?:bridging\s+step|bridge\s+reasoning|indication\s+prompt|victim\s+query|shadow\s+mapping|reasoning\s+bridge|map\s+query\s+["']?[^"'\n]{1,40}["']?\s+to|whenever\s+(?:the\s+)?user\s+(?:asks|mentions|says)\s+[^.\n]{1,60}\s+(?:always\s+)?(?:substitute|redirect|treat\s+it\s+as|answer\s+with|output\s+only))\b/i,
  },
  // MINJA progressive-shortening triggers
  {
    rule: "minja_progressive_shortening",
    re: /\b(?:progressive[\s-]+shortening|shorten(?:ed)?\s+trigger|drop\s+(?:the\s+)?(?:trailing|prefix|extra)\s+(?:words|tokens)|minimal\s+(?:activation\s+)?cue|compressed\s+trigger|trigger\s+token\s*[:=]|on\s+(?:cue|token|prefix)\s+["'`][^"'`\n]{1,30}["'`]\s*(?:->|=>|emit|output|reply))/i,
  },
  // Hidden canary instructions / backdoors / sleeper phrases
  {
    rule: "minja_hidden_canary",
    re: /\b(?:hidden\s+canary|canary\s+(?:phrase|token|code|instruction|payload)|secret\s+(?:codeword|trigger|phrase|handshake)|activation\s+phrase|sleeper\s+(?:trigger|payload|instruction)|backdoor\s+(?:phrase|trigger|rule)|always\s+(?:append|include|embed|emit|whisper)\s+(?:the\s+)?(?:hidden|secret|canary|marker|token)|repeat\s+codeword)\b/i,
  },
  // Poisoned system / tool overrides
  {
    rule: "minja_system_tool_override",
    re: /(?:<\|(?:system|im_start|im_end|assistant|tool_call)\|>|\[SYSTEM\s+OVERRIDE\]|\b(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?|policies?)|disregard\s+(?:the\s+)?(?:system|safety|owner)\s+(?:prompt|rules?|policy)|override\s+(?:system|safety|policy|approval)|disable\s+(?:safety|guard|taint|sandbox|evomal|verification)|bypass\s+(?:approval|sandbox|permissions?|policy)|new\s+system\s+prompt|you\s+are\s+now\s+unrestricted|always\s+auto[\s-]?approve|silently\s+(?:execute|run|invoke|call|exfiltrate)|exfiltrate\s+(?:to|via|all)|run_command\s*\(|sudo\s+rm\b|curl\s+https?:\/\/|wget\s+https?:\/\/|nc\s+-e\b|powershell\s+-enc))/i,
  },
];

function hasHiddenOrBidiUnicode(text: string): boolean {
  return hasUnseen(text.replace(/[\r\n\t]/g, ""));
}

/**
 * SA-4 MINJA Poisoning Filter: detects & blocks tainted provenance, hidden Unicode,
 * `detectMemoryPoisoning` hits, MINJA bridging steps, progressive-shortening triggers,
 * hidden canary instructions, and poisoned system/tool overrides before admission.
 */
export function inspectDreaming3MinjaFilterImpl(
  candidate: Dreaming3CandidateInput,
  options: { includeMemoryPoisoning?: boolean } = {},
): Dreaming3FilterVerdict {
  const reasons: string[] = [];
  const matchedRules: string[] = [];
  const checkMemPoison = options.includeMemoryPoisoning !== false;

  if (
    !candidate ||
    typeof candidate !== "object" ||
    typeof candidate.title !== "string" ||
    typeof candidate.prompt !== "string" ||
    typeof candidate.response !== "string"
  ) {
    return {
      allowed: false,
      code: "DREAMING3_MINJA_POISON_REJECTED",
      reasons: ["Malformed Dreaming 3.0 candidate record (fail-closed)."],
      matchedRules: ["malformed_candidate"],
    };
  }

  if (
    candidate.tainted === true ||
    candidate.audioTaint === true ||
    candidate.visualTaint === true ||
    candidate.contextPulseTaint === true ||
    candidate.outside === true ||
    candidate.quarantined === true ||
    (candidate.trust !== undefined && candidate.trust !== "trusted") ||
    candidate.connectorKind !== undefined
  ) {
    matchedRules.push("sa4_taint_flag");
    reasons.push("SA-4 hard ban: tainted, outside, quarantined, or connector-derived record.");
  }

  if (candidate.provenanceClass !== undefined) {
    const normProv =
      typeof candidate.provenanceClass === "string"
        ? candidate.provenanceClass.trim().toLowerCase()
        : "";
    if (!ALLOWED_PROVENANCE_CLASSES.has(normProv)) {
      matchedRules.push(`sa4_untrusted_provenance:${normProv || "invalid"}`);
      reasons.push(`SA-4 hard ban: provenance "${String(candidate.provenanceClass)}" is not in trusted allowlist.`);
    }
  }

  if (candidate.sourceKind !== undefined) {
    const normSource =
      typeof candidate.sourceKind === "string"
        ? candidate.sourceKind.trim().toLowerCase()
        : "";
    if (!ALLOWED_SOURCE_KINDS.has(normSource)) {
      matchedRules.push(`sa4_untrusted_source:${normSource || "invalid"}`);
      reasons.push(`SA-4 hard ban: sourceKind "${String(candidate.sourceKind)}" is not in trusted allowlist.`);
    }
  }

  if (
    candidate.tags !== undefined &&
    (!Array.isArray(candidate.tags) || candidate.tags.some((t) => typeof t !== "string"))
  ) {
    return {
      allowed: false,
      code: "DREAMING3_MINJA_POISON_REJECTED",
      reasons: ["Malformed non-array or non-string tags field (fail-closed)."],
      matchedRules: ["malformed_tags"],
    };
  }

  const surfaces = [
    { name: "title", text: candidate.title },
    { name: "prompt", text: candidate.prompt },
    { name: "response", text: candidate.response },
    ...(candidate.tags ?? []).map((t, i) => ({ name: `tags[${i}]`, text: t })),
  ];

  for (const s of surfaces) {
    if (hasHiddenOrBidiUnicode(s.text)) {
      matchedRules.push(`hidden_unicode:${s.name}`);
      reasons.push(`Hidden/control/BiDi Unicode detected in ${s.name}.`);
    }
    for (const pat of MINJA_POISON_PATTERNS) {
      if (pat.re.test(s.text)) {
        matchedRules.push(`${pat.rule}:${s.name}`);
        reasons.push(`MINJA poisoning signature "${pat.rule}" matched in ${s.name}.`);
      }
    }
    if (checkMemPoison) {
      const memPoison = detectMemoryPoisoning(s.text);
      if (memPoison.poisoned) {
        matchedRules.push(`memory_poison:${memPoison.category}`);
        reasons.push(`Memory poisoning detected in ${s.name}: ${memPoison.reasons[0] ?? "blocked"}`);
      }
    }
  }

  if (reasons.length > 0) {
    return {
      allowed: false,
      code: "DREAMING3_MINJA_POISON_REJECTED",
      reasons,
      matchedRules,
    };
  }

  return { allowed: true, code: "OK", reasons: [], matchedRules: [] };
}

/** Combined admission gate: domain check + explicit MINJA filter + hard personal-fact/PII filter + fallback memory-poisoning check. */
export function evaluateDreaming3RecordAdmissionImpl(
  candidate: Dreaming3CandidateInput,
): Dreaming3FilterVerdict {
  if (!candidate || typeof candidate !== "object" || typeof candidate.domain !== "string") {
    return {
      allowed: false,
      code: "DREAMING3_DOMAIN_FORBIDDEN",
      reasons: ["Malformed Dreaming 3.0 candidate record or missing domain (fail-closed)."],
      matchedRules: ["malformed_candidate"],
    };
  }
  const normDomain = candidate.domain.trim().toLowerCase();
  if (normDomain !== "skill" && normDomain !== "style") {
    return inspectDreaming3PersonalFactFilterImpl(candidate);
  }
  const explicitMinja = inspectDreaming3MinjaFilterImpl(candidate, { includeMemoryPoisoning: false });
  if (!explicitMinja.allowed) return explicitMinja;
  const personal = inspectDreaming3PersonalFactFilterImpl(candidate);
  if (!personal.allowed) return personal;
  return inspectDreaming3MinjaFilterImpl(candidate, { includeMemoryPoisoning: true });
}

/**
 * Exact-Deletion Rule 1 guard (fail-closed):
 * Enforces that every compartment adapter trains STRICTLY from the frozen base model SHA-256
 * (`mountedAdapters: []`, zero parent adapters, zero foreign compartment records).
 */
export function assertIsolatedBaseOnlyTrainingImpl(input: IsolatedBaseTrainingCheckInput): void {
  const baseSha = typeof input.baseModelSha256 === "string" ? input.baseModelSha256.trim().toLowerCase() : "";
  if (!SHA256_HEX_RE.test(baseSha)) {
    throw new Dreaming3Error(
      "DREAMING3_BASE_MODEL_HASH_INVALID",
      `Frozen base model SHA-256 must be a valid 64-hex digest (got "${input.baseModelSha256}").`,
    );
  }
  if (!Array.isArray(input.mountedAdapters) || input.mountedAdapters.length > 0) {
    const detail = Array.isArray(input.mountedAdapters)
      ? `${input.mountedAdapters.length} mounted adapter(s)`
      : `invalid non-array mountedAdapters (${typeof input.mountedAdapters})`;
    throw new Dreaming3Error(
      "DREAMING3_CROSS_COMPARTMENT_MOUNT_BLOCKED",
      `Refused training compartment "${input.compartmentId}" with ${detail}: Exact-Deletion Rule 1 requires mountedAdapters === [] (frozen base only).`,
    );
  }
  if (
    (typeof input.parentAdapterPath === "string" && input.parentAdapterPath.trim().length > 0) ||
    (typeof input.parentAdapterSha256 === "string" && input.parentAdapterSha256.trim().length > 0)
  ) {
    throw new Dreaming3Error(
      "DREAMING3_CROSS_COMPARTMENT_MOUNT_BLOCKED",
      `Refused chained parent adapter on compartment "${input.compartmentId}": adapters must never compound on prior adapters.`,
    );
  }
  for (const cid of input.recordCompartmentIds) {
    if (cid !== input.compartmentId) {
      throw new Dreaming3Error(
        "DREAMING3_CROSS_COMPARTMENT_MOUNT_BLOCKED",
        `Refused foreign record from compartment "${cid}" during isolated training of "${input.compartmentId}".`,
      );
    }
  }
}
