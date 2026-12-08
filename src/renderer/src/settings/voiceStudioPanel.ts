import type {
  VoiceStudioPackBuildRequest,
  VoiceStudioPackResultView,
  VoiceStudioSpeakerRole,
  VoiceStudioTargetEngine,
} from "../../../shared/nativeVoiceIpc.ts";
import type { SettingsBridge } from "../../../shared/settings.ts";

/**
 * `VO-7`: Consent-Gated `.anpack` Voice Studio Panel (`#sec-voice`).
 *
 * Security invariants:
 * - Strictly DOM-safe (`document.createElement` + `textContent` ONLY — zero raw HTML string sinks).
 * - Enforces explicit speaker consent attestation (`consentConfirmed` + `noImpersonationConfirmed`
 *   + non-empty speaker identity & attestation statement) BEFORE invoking IPC.
 * - Produces strictly data-only `.anpack` voice packs (zero `.svg` / zero executable code).
 */

export interface VoiceStudioDraft {
  packDir: string;
  id: string;
  name: string;
  author: string;
  license: string;
  targetEngine: VoiceStudioTargetEngine;
  speakerRole: VoiceStudioSpeakerRole;
  speakerName: string;
  attestedBy: string;
  statement: string;
  consentConfirmed: boolean;
  noImpersonationConfirmed: boolean;
}

export interface VoiceStudioDraftCheck {
  ok: boolean;
  errors: string[];
  message: string;
}

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Pure client-side pre-flight check for Voice Studio `.anpack` drafts (fails closed on missing consent). */
export function validateVoiceStudioDraft(draft: VoiceStudioDraft): VoiceStudioDraftCheck {
  const errors: string[] = [];
  if (!draft.packDir.trim()) {
    errors.push("Enter a local output folder path for the .anpack directory.");
  }
  if (!SAFE_ID_RE.test(draft.id.trim())) {
    errors.push("Pack ID must use lowercase letters, digits, hyphens, or underscores (1–64 chars).");
  }
  if (!draft.name.trim() || draft.name.trim().length > 64) {
    errors.push("Pack display name must be 1–64 characters.");
  }
  if (!draft.author.trim() || draft.author.trim().length > 64) {
    errors.push("Author name must be 1–64 characters.");
  }
  if (!draft.consentConfirmed) {
    errors.push("Explicit speaker consent confirmation is required.");
  }
  if (!draft.noImpersonationConfirmed) {
    errors.push("Non-impersonation attestation confirmation is required.");
  }
  if (!draft.speakerName.trim()) {
    errors.push("Speaker name (or synthetic voice identifier) is required.");
  }
  if (!draft.attestedBy.trim()) {
    errors.push("Attested-by signer name is required.");
  }
  if (draft.statement.trim().length < 20) {
    errors.push("Consent attestation statement must be at least 20 characters.");
  }

  return {
    ok: errors.length === 0,
    errors,
    message:
      errors.length === 0
        ? `Ready to build data-only Voice Studio .anpack "${draft.id.trim()}" (${draft.targetEngine}).`
        : errors[0] ?? "Voice Studio draft is incomplete.",
  };
}

function makeEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (text !== undefined) el.textContent = text;
  return el;
}

export interface VoiceStudioPanelHandle {
  getDraft(): VoiceStudioDraft;
  validateDraft(): VoiceStudioDraftCheck;
  getStatusText(): string;
}

/**
 * Mounts the consent-gated `.anpack` Voice Studio builder & validator panel inside `container`
 * (hosted inside `#sec-voice` on the Companion tab).
 */
export function mountVoiceStudioPanel(
  container: HTMLElement,
  bridge: Pick<SettingsBridge, "buildVoiceStudioPack" | "validateVoiceStudioPack">,
): VoiceStudioPanelHandle {
  for (const existing of [...container.querySelectorAll("[data-p5-voice-studio-panel]")]) {
    existing.remove();
  }

  const root = makeEl("div", "cc-phase1-card");
  root.setAttribute("data-p5-voice-studio-panel", "true");
  root.id = "voice-studio-anpack-root";

  const title = makeEl("h3", "cc-phase1-title", "Voice Studio (.anpack Builder & Validator)");
  const note = makeEl(
    "p",
    "cc-phase1-note",
    "Package data-only voice profiles (zero .svg, zero executable code) with mandatory speaker consent attestation.",
  );

  const fields = makeEl("div", "cc-phase1-toggles voice-studio-fields");

  const makeTextField = (
    id: string,
    labelText: string,
    placeholder: string,
    initialValue = "",
  ): HTMLInputElement => {
    const label = makeEl("label", "cc-phase1-toggle voice-studio-field");
    const span = makeEl("span", "voice-studio-label", labelText);
    const input = makeEl("input");
    input.type = "text";
    input.id = id;
    input.placeholder = placeholder;
    input.value = initialValue;
    input.autocomplete = "off";
    label.append(span, input);
    fields.append(label);
    return input;
  };

  const packDirInput = makeTextField(
    "voice-studio-pack-dir",
    "Pack folder path: ",
    "/path/to/my-voice.anpack",
  );
  const idInput = makeTextField(
    "voice-studio-pack-id",
    "Pack ID: ",
    "astra-clear-custom",
  );
  const nameInput = makeTextField(
    "voice-studio-pack-name",
    "Voice display name: ",
    "Astra Clear Custom",
  );
  const authorInput = makeTextField(
    "voice-studio-pack-author",
    "Author: ",
    "Your name",
  );
  const licenseInput = makeTextField(
    "voice-studio-pack-license",
    "License: ",
    "MIT",
    "MIT",
  );

  const engineLabel = makeEl("label", "cc-phase1-toggle voice-studio-field");
  const engineSpan = makeEl("span", "voice-studio-label", "Target TTS preset:");
  const engineSelect = makeEl("select");
  engineSelect.id = "voice-studio-target-engine";
  const engines: readonly { value: VoiceStudioTargetEngine; label: string }[] = [
    { value: "pocket-tts", label: "Kyutai Pocket TTS 100M (CPU default, MIT)" },
    { value: "kokoro-82m", label: "Kokoro-82M q8 (CPU fallback)" },
    { value: "qwen3-tts-0.6b", label: "Qwen3-TTS-12Hz-0.6B (Managed GPU >= 16 GB)" },
    { value: "qwen3-tts-1.7b", label: "Qwen3-TTS-12Hz-1.7B (GPU >= 32 GB only)" },
  ];
  for (const item of engines) {
    const opt = makeEl("option", undefined, item.label);
    opt.value = item.value;
    engineSelect.append(opt);
  }
  engineLabel.append(engineSpan, engineSelect);
  fields.append(engineLabel);

  const roleLabel = makeEl("label", "cc-phase1-toggle voice-studio-field");
  const roleSpan = makeEl("span", "voice-studio-label", "Speaker role:");
  const roleSelect = makeEl("select");
  roleSelect.id = "voice-studio-speaker-role";
  const roles: readonly { value: VoiceStudioSpeakerRole; label: string }[] = [
    { value: "self", label: "Self (my own voice)" },
    { value: "authorized-voice-actor", label: "Authorized voice actor (written consent)" },
    { value: "synthetic-design", label: "Synthetic prompt-designed voice" },
  ];
  for (const item of roles) {
    const opt = makeEl("option", undefined, item.label);
    opt.value = item.value;
    roleSelect.append(opt);
  }
  roleLabel.append(roleSpan, roleSelect);
  fields.append(roleLabel);

  const speakerNameInput = makeTextField(
    "voice-studio-speaker-name",
    "Speaker identity:",
    "Speaker name or synthetic persona",
  );
  const attestedByInput = makeTextField(
    "voice-studio-attested-by",
    "Attested by:",
    "Your full name",
  );
  const statementInput = makeTextField(
    "voice-studio-consent-statement",
    "Consent attestation:",
    "I confirm explicit speaker permission to package this voice.",
  );

  const makeCheck = (id: string, text: string): HTMLInputElement => {
    const label = makeEl("label", "cc-phase1-toggle");
    const box = makeEl("input");
    box.type = "checkbox";
    box.id = id;
    const span = makeEl("span", undefined, text);
    label.append(box, span);
    fields.append(label);
    return box;
  };

  const consentBox = makeCheck(
    "voice-studio-consent-confirmed",
    "I have explicit speaker consent to package and use this voice pack.",
  );
  const noImpersonationBox = makeCheck(
    "voice-studio-no-impersonation",
    "I confirm this voice pack does not impersonate any unconsenting person.",
  );

  const actions = makeEl("div", "cc-phase1-actions");
  const buildBtn = makeEl("button", undefined, "Build Consent-Gated .anpack");
  buildBtn.type = "button";
  buildBtn.id = "voice-studio-build-btn";
  const validateBtn = makeEl("button", "quiet", "Validate Existing .anpack");
  validateBtn.type = "button";
  validateBtn.id = "voice-studio-validate-btn";
  actions.append(buildBtn, validateBtn);

  const statusLine = makeEl(
    "p",
    "cc-phase1-status",
    "Voice Studio ready: explicit speaker consent attestation is required before building.",
  );
  statusLine.id = "voice-studio-status";
  statusLine.setAttribute("role", "status");
  statusLine.setAttribute("aria-live", "polite");

  const getDraft = (): VoiceStudioDraft => ({
    packDir: packDirInput.value,
    id: idInput.value,
    name: nameInput.value,
    author: authorInput.value,
    license: licenseInput.value.trim() || "MIT",
    targetEngine: (engineSelect.value as VoiceStudioTargetEngine) || "pocket-tts",
    speakerRole: (roleSelect.value as VoiceStudioSpeakerRole) || "self",
    speakerName: speakerNameInput.value,
    attestedBy: attestedByInput.value,
    statement: statementInput.value,
    consentConfirmed: consentBox.checked,
    noImpersonationConfirmed: noImpersonationBox.checked,
  });

  const renderResult = (res: VoiceStudioPackResultView): void => {
    if (res.ok) {
      statusLine.textContent = res.message;
      return;
    }
    const detail = res.violations.length > 0 ? ` — ${res.violations[0]}` : "";
    statusLine.textContent = `Blocked: ${res.message}${detail}`;
  };

  const refreshDraftStatus = (): void => {
    const check = validateVoiceStudioDraft(getDraft());
    statusLine.textContent = check.message;
  };
  for (const textInput of [
    packDirInput,
    idInput,
    nameInput,
    authorInput,
    licenseInput,
    speakerNameInput,
    attestedByInput,
    statementInput,
  ]) {
    textInput.addEventListener("input", refreshDraftStatus);
  }
  for (const choiceControl of [engineSelect, roleSelect, consentBox, noImpersonationBox]) {
    choiceControl.addEventListener("change", refreshDraftStatus);
  }

  buildBtn.addEventListener("click", () => {
    const draft = getDraft();
    const check = validateVoiceStudioDraft(draft);
    if (!check.ok) {
      statusLine.textContent = `Consent/validation blocked: ${check.message}`;
      return;
    }
    if (!bridge.buildVoiceStudioPack) {
      statusLine.textContent = "Voice Studio builder IPC is unavailable in this session.";
      return;
    }
    buildBtn.disabled = true;
    statusLine.textContent = "Building consent-gated data-only .anpack…";
    const req: VoiceStudioPackBuildRequest = {
      packDir: draft.packDir.trim(),
      id: draft.id.trim(),
      name: draft.name.trim(),
      author: draft.author.trim(),
      license: draft.license,
      targetEngine: draft.targetEngine,
      consent: {
        schemaVersion: 1,
        consentConfirmed: true,
        noImpersonationConfirmed: true,
        speakerRole: draft.speakerRole,
        speakerName: draft.speakerName.trim(),
        attestedBy: draft.attestedBy.trim(),
        attestedAtIso: new Date().toISOString(),
        statement: draft.statement.trim(),
      },
    };
    void bridge
      .buildVoiceStudioPack(req)
      .then((res) => renderResult(res))
      .catch((err: unknown) => {
        statusLine.textContent = `Build failed: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        buildBtn.disabled = false;
      });
  });

  validateBtn.addEventListener("click", () => {
    const packDir = packDirInput.value.trim();
    if (!packDir) {
      statusLine.textContent = "Enter a local .anpack folder path before validating.";
      return;
    }
    if (!bridge.validateVoiceStudioPack) {
      statusLine.textContent = "Voice Studio validator IPC is unavailable in this session.";
      return;
    }
    validateBtn.disabled = true;
    statusLine.textContent = "Auditing Voice Studio .anpack folder…";
    void bridge
      .validateVoiceStudioPack(packDir)
      .then((res) => renderResult(res))
      .catch((err: unknown) => {
        statusLine.textContent = `Validation failed: ${err instanceof Error ? err.message : String(err)}`;
      })
      .finally(() => {
        validateBtn.disabled = false;
      });
  });

  root.append(title, note, fields, actions, statusLine);
  container.append(root);

  return {
    getDraft,
    validateDraft: () => validateVoiceStudioDraft(getDraft()),
    getStatusText: () => statusLine.textContent ?? "",
  };
}
