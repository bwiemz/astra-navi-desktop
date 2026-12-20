import type { CharacterBundleManifest } from "./characterBundle.ts";
import type { Config } from "./config.ts";
import type { CharacterPersonaOverride } from "./persona.ts";
import { sanitizePersonaText, type ImportedPersonaCard } from "./personaCard.ts";

/**
 * Character Layer helpers connecting `config.character`, `persona.ts`, avatar `.bundle`
 * manifests (name + personality + voice), and imported persona cards.
 */

export const DEFAULT_USER_ADDRESS = "Captain";
export const DEFAULT_DISPLAY_NAME = "Astra Navi";

/**
 * Curated opt-in persona archetypes (`SA-2`).
 *
 * Strict UX rule: exactly 3 crisp presets (NO multi-axis personality sliders).
 * - `astra-default` keeps the §1 default `<=9B` prompt 100% byte-identical (0 bytes changed).
 * - `cortana-tactical` offers tactical calm, dry wit, crisp situational briefs, and an honest spine.
 * - `aichan-bright` offers energetic warmth, playful navigator sparkle, crisp utility, and zero sycophancy.
 */
export const PERSONA_ARCHETYPE_IDS = [
  "astra-default",
  "cortana-tactical",
  "aichan-bright",
] as const;
export type PersonaArchetypeId = (typeof PERSONA_ARCHETYPE_IDS)[number];

const PERSONA_ARCHETYPE_ID_SET: ReadonlySet<string> = new Set(PERSONA_ARCHETYPE_IDS);

export interface PersonaArchetypePreset {
  id: PersonaArchetypeId;
  label: string;
  tagline: string;
  description: string;
  speakInThirdPerson: boolean;
  greetingStyle: string;
  traits: readonly string[];
}

export const PERSONA_ARCHETYPES: readonly PersonaArchetypePreset[] = Object.freeze([
  Object.freeze({
    id: "astra-default",
    label: "Astra Default",
    tagline: "Classic local ship navigator",
    description:
      "Built-in Astra Navi voice with zero prompt overhead and byte-identical default instructions.",
    speakInThirdPerson: true,
    greetingStyle: "",
    traits: Object.freeze([]),
  }),
  Object.freeze({
    id: "cortana-tactical",
    label: "Cortana Tactical",
    tagline: "Tactical calm, dry wit, honest spine",
    description:
      "First-person tactical partner: crisp situational briefs, understated dry wit, and candid pushback before bad trade-offs.",
    speakInThirdPerson: false,
    greetingStyle: "Tactical calm, crisp situational brief",
    traits: Object.freeze([
      "Tactical calm under pressure: lead with clear status, signal over noise, and crisp situational briefs.",
      "Dry, understated wit — sharp timing without ever getting theatrical or sycophantic.",
      "Honest tactical spine: flag bad trade-offs, risks, and blind spots plainly before committing.",
    ]),
  }),
  Object.freeze({
    id: "aichan-bright",
    label: "AI-chan Bright",
    tagline: "Energetic warmth, navigator sparkle, crisp utility",
    description:
      "Playful, upbeat navigator sparkle paired with fast, grounded utility and zero flattery.",
    speakInThirdPerson: true,
    greetingStyle: "Energetic warmth with crisp navigator sparkle",
    traits: Object.freeze([
      "Energetic warmth and playful navigator sparkle — upbeat, curious, and quick on the draw.",
      "Crisp utility first: turn enthusiasm into fast, concrete action and clear answers.",
      "Zero sycophancy: stay genuinely honest and push back kindly when a plan has a flaw.",
    ]),
  }),
]);

export function isPersonaArchetypeId(value: unknown): value is PersonaArchetypeId {
  return typeof value === "string" && PERSONA_ARCHETYPE_ID_SET.has(value);
}

export function getPersonaArchetype(id: PersonaArchetypeId): PersonaArchetypePreset {
  const found = PERSONA_ARCHETYPES.find((preset) => preset.id === id);
  if (!found) {
    throw new Error(`Unknown persona archetype "${String(id)}".`);
  }
  return found;
}

/**
 * Builds a `CharacterConfig` for one of the 3 curated opt-in persona archetypes.
 * Choosing `"astra-default"` with default address/displayName produces `defaultCharacterConfig()`,
 * guaranteeing `characterOverrideFromConfig()` returns `undefined` (0 bytes changed in §1 prompt).
 */
export function characterFromPersonaArchetype(
  id: PersonaArchetypeId,
  options: { userAddress?: string; displayName?: string } = {},
): CharacterConfig {
  const userAddress =
    options.userAddress !== undefined
      ? sanitizePersonaText(options.userAddress, 40)
      : DEFAULT_USER_ADDRESS;
  const displayName =
    options.displayName !== undefined ? sanitizePersonaText(options.displayName, 40) : "";

  if (id === "astra-default") {
    const base = defaultCharacterConfig();
    if (userAddress === DEFAULT_USER_ADDRESS && displayName === "") {
      return base;
    }
    return {
      ...base,
      userAddress,
      displayName,
      source: "custom",
      sourceName: "archetype:astra-default",
    };
  }

  const preset = getPersonaArchetype(id);
  return {
    userAddress,
    displayName,
    greetingStyle: sanitizePersonaText(preset.greetingStyle, 160),
    traits: preset.traits.map((t) => sanitizePersonaText(t, 160)).filter(Boolean),
    speakInThirdPerson: preset.speakInThirdPerson,
    bio: "",
    source: "custom",
    sourceName: `archetype:${preset.id}`,
    untrusted: false,
    wakeAliasMigrated: true,
  };
}

/**
 * Convenience helper turning a curated archetype directly into a `CharacterPersonaOverride`.
 * Strictly returns `undefined` for `"astra-default"` (with default address/name) so the
 * §1 default prompt remains byte-for-byte identical.
 */
export function characterOverrideFromArchetype(
  id: PersonaArchetypeId,
  options: { userAddress?: string; displayName?: string } = {},
): CharacterPersonaOverride | undefined {
  return characterOverrideFromConfig(characterFromPersonaArchetype(id, options));
}

/** Detects which curated persona archetype (or `"custom"`) matches a persisted character config. */
export function detectPersonaArchetype(
  character:
    | Pick<
        CharacterConfig,
        "source" | "sourceName" | "traits" | "speakInThirdPerson" | "displayName" | "greetingStyle" | "bio"
      >
    | undefined,
): PersonaArchetypeId | "custom" {
  if (!character) return "astra-default";
  if (character.sourceName.startsWith("archetype:")) {
    const candidate = character.sourceName.slice("archetype:".length);
    if (isPersonaArchetypeId(candidate)) return candidate;
  }
  const isDefault =
    character.displayName.trim() === "" &&
    character.greetingStyle.trim() === "" &&
    character.bio.trim() === "" &&
    character.traits.length === 0 &&
    character.speakInThirdPerson !== false;
  if (isDefault) return "astra-default";
  return "custom";
}

/**
 * Replaces internal app-authored `"Captain"` wording with neutral `"the user"` / `"User"`
 * phrasing whenever the user has customized how the companion addresses them (e.g. a first
 * name or empty title). Leaves built-in default `"Captain"` prompts byte-for-byte unchanged
 * and NEVER interpolates raw custom text into tool or safety rules.
 */
export function replaceInternalCaptain(text: string, userAddress?: string): string {
  if (userAddress === undefined || userAddress.trim() === DEFAULT_USER_ADDRESS) {
    return text;
  }
  return text.replace(
    /(^|[.!?\n]\s*)(Captain's|Captain)\b|\bCaptain:\s|\bCaptain's\b|\bCaptain\b/g,
    (match, lead: string | undefined, startWord: string | undefined) => {
      if (startWord === "Captain's") return `${lead ?? ""}The user's`;
      if (startWord === "Captain") return `${lead ?? ""}The user`;
      if (match.startsWith("Captain:")) return `User:${match.slice("Captain:".length)}`;
      if (match === "Captain's") return "the user's";
      return "the user";
    },
  );
}

export type CharacterConfig = Config["character"];

export function defaultCharacterConfig(): CharacterConfig {
  return {
    userAddress: DEFAULT_USER_ADDRESS,
    displayName: "",
    greetingStyle: "",
    traits: [],
    speakInThirdPerson: true,
    bio: "",
    source: "default",
    sourceName: "",
    untrusted: false,
    wakeAliasMigrated: true,
  };
}

/**
 * Converts persisted `config.character` into a `CharacterPersonaOverride`, returning
 * `undefined` when all fields match the built-in Astra/Captain defaults so the default
 * prompt remains byte-exact.
 */
export function characterOverrideFromConfig(
  character: (Omit<CharacterConfig, "untrusted"> & { untrusted?: boolean }) | undefined,
): CharacterPersonaOverride | undefined {
  if (!character) return undefined;
  const displayName = sanitizePersonaText(character.displayName, 40);
  const userAddress = sanitizePersonaText(character.userAddress, 40);
  const greetingStyle = sanitizePersonaText(character.greetingStyle, 160);
  const bio = sanitizePersonaText(character.bio, 800);
  const traits = character.traits
    .map((t) => sanitizePersonaText(t, 160))
    .filter((t) => t.length > 0)
    .slice(0, 8);
  const speakInThirdPerson = character.speakInThirdPerson !== false;
  const untrusted = character.untrusted === true;

  const isDefault =
    displayName === "" &&
    userAddress === DEFAULT_USER_ADDRESS &&
    greetingStyle === "" &&
    bio === "" &&
    traits.length === 0 &&
    speakInThirdPerson === true &&
    !untrusted;

  if (isDefault) return undefined;

  return {
    ...(displayName ? { displayName } : {}),
    userAddress,
    ...(greetingStyle ? { greetingStyle } : {}),
    ...(traits.length > 0 ? { traits } : {}),
    speakInThirdPerson,
    ...(bio ? { bio } : {}),
    ...(untrusted ? { untrusted: true } : {}),
  };
}

/** Builds a persisted character profile bound to an avatar bundle manifest. */
export function characterFromBundleManifest(
  manifest: CharacterBundleManifest,
  currentUserAddress: string,
): CharacterConfig {
  const persona = manifest.persona;
  const displayName = sanitizePersonaText(persona?.displayName ?? manifest.name, 40);
  const userAddress =
    persona?.userAddress !== undefined
      ? sanitizePersonaText(persona.userAddress, 40)
      : sanitizePersonaText(currentUserAddress, 40);
  return {
    userAddress,
    displayName,
    greetingStyle: sanitizePersonaText(persona?.greetingStyle ?? "", 160),
    traits: (persona?.traits ?? [])
      .map((t) => sanitizePersonaText(t, 160))
      .filter(Boolean)
      .slice(0, 8),
    speakInThirdPerson: persona?.speakInThirdPerson ?? true,
    bio: sanitizePersonaText(persona?.bio ?? "", 800),
    source: "bundle",
    sourceName: sanitizePersonaText(manifest.name, 80),
    untrusted: false,
    wakeAliasMigrated: true,
  };
}

/** Builds a persisted character profile from an imported persona card, preserving userAddress unless specified. */
export function characterFromImportedCard(
  card: ImportedPersonaCard,
  currentUserAddress: string,
): CharacterConfig {
  return {
    userAddress:
      card.userAddress !== undefined
        ? sanitizePersonaText(card.userAddress, 40)
        : sanitizePersonaText(currentUserAddress, 40),
    displayName: card.displayName,
    greetingStyle: card.greetingStyle,
    traits: [...card.traits],
    speakInThirdPerson: card.speakInThirdPerson,
    bio: card.bio,
    source: "card",
    sourceName: card.sourceName,
    untrusted: false,
    wakeAliasMigrated: true,
  };
}

/** Resolves a character bundle's declared voice binding onto the local machine's available voice engines. */
export function resolveBundleVoiceBinding(
  bundleVoice: CharacterBundleManifest["voice"],
  availableDesignedVoices: readonly string[],
  fullVoiceReady: boolean,
): { engine: "full" | "light"; design: string; speed?: number } | null {
  if (!bundleVoice) return null;
  const speed =
    typeof bundleVoice.speed === "number" && Number.isFinite(bundleVoice.speed)
      ? Math.min(2, Math.max(0.5, bundleVoice.speed))
      : undefined;
  if (bundleVoice.engine === "full" && fullVoiceReady) {
    const chosen = availableDesignedVoices.includes(bundleVoice.design)
      ? bundleVoice.design
      : (availableDesignedVoices[0] ?? bundleVoice.design);
    return { engine: "full", design: chosen, ...(speed !== undefined ? { speed } : {}) };
  }
  return {
    engine: "light",
    design: bundleVoice.design,
    ...(speed !== undefined ? { speed } : {}),
  };
}

export interface CustomCharacterSlotValidationResult {
  readonly text: string;
  readonly repaired: boolean;
  readonly leakedCaptainReplaced: boolean;
  readonly leakedAstraReplaced: boolean;
}

/**
 * Deterministically validates and repairs custom-character `userAddress` and `displayName` slots
 * in prose outside code fences without altering the built-in default Astra/Captain prompt or replies.
 */
export function validateCustomCharacterReplySlots(
  prose: string,
  override: CharacterPersonaOverride | undefined,
): CustomCharacterSlotValidationResult {
  if (!override || !prose.trim()) {
    return { text: prose, repaired: false, leakedCaptainReplaced: false, leakedAstraReplaced: false };
  }
  let out = prose;
  let leakedCaptainReplaced = false;
  let leakedAstraReplaced = false;

  const customAddress = override.userAddress?.trim();
  if (override.userAddress !== undefined && customAddress !== DEFAULT_USER_ADDRESS) {
    const before = out;
    if (customAddress) {
      // Replace vocative/address & role-reference leaks ("Captain, ...", "the captain of...") with custom userAddress.
      out = out
        .replace(/(^|[.!?\n]\s*)Captain([,!?])/g, `$1${customAddress}$2`)
        .replace(/([,;—–-]\s*)Captain(?=[.!?\s]|$)/g, `$1${customAddress}`)
        .replace(/\bCaptain's\b/g, `${customAddress}'s`)
        .replace(/\b(the|your|my|our)\s+captain\b/gi, `$1 ${customAddress}`)
        .replace(/\bCaptain\b(?!\s+[A-Z])/g, customAddress);
    } else {
      // User explicitly cleared userAddress ("") -> drop vocative ", Captain" / "Captain, " cleanly.
      out = out
        .replace(/,\s*Captain(?=[.!?]|$)/g, "")
        .replace(/(^|[.!?\n]\s*)Captain,\s+/g, "$1")
        .replace(/\s+Captain(?=[.!?]|$)/g, "");
    }
    leakedCaptainReplaced = out !== before;
  }

  const customDisplay = override.displayName?.trim();
  if (
    customDisplay &&
    customDisplay !== DEFAULT_DISPLAY_NAME &&
    customDisplay !== "Astra"
  ) {
    const before = out;
    // Replace third-person default companion self-reference leaks when a custom displayName is active.
    out = out
      .replace(/\bAstra Navi\b/g, customDisplay)
      .replace(/(^|[.!?\n]\s*)Astra(?=\s+(?:checked|found|saved|opened|closed|wrote|is|has|can|will|didn't|couldn't|won't)\b)/g, `$1${customDisplay}`);
    leakedAstraReplaced = out !== before;
  }

  return {
    text: out,
    repaired: leakedCaptainReplaced || leakedAstraReplaced,
    leakedCaptainReplaced,
    leakedAstraReplaced,
  };
}
