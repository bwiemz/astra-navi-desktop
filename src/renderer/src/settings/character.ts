import type { SettingsPatch, SettingsView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, stamp } from "./dom.ts";
import { chooseSegment, onSegment } from "./segments.ts";

function parseTraits(raw: string): string[] {
  return raw
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 8);
}

function describeCharacterSource(view: SettingsView["character"]): { label: string; tone: "ok" | "off" } {
  const display = view.displayName.trim() || "Astra Navi";
  if (view.source === "bundle") {
    const bundleLabel = view.sourceName ? `File: ${view.sourceName}` : "Character file";
    return { label: `${display} · ${bundleLabel}`, tone: "ok" };
  }
  if (view.source === "card") {
    const cardLabel = view.sourceName ? `Card: ${view.sourceName}` : "Imported card";
    return { label: `${display} · ${cardLabel}`, tone: "ok" };
  }
  if (view.source === "custom") {
    return {
      label: view.untrusted ? `${display} · From outside, not trusted` : `${display} · Changed by you`,
      tone: "ok",
    };
  }
  return { label: "The built-in Astra", tone: "off" };
}

export function showCharacter(view: SettingsView): void {
  const char = view.character;
  const sourceBadge = element("char-source");
  const sourceInfo = describeCharacterSource(char);
  sourceBadge.textContent = sourceInfo.label;
  sourceBadge.className =
    sourceInfo.tone === "ok" ? "mcp-badge mcp-badge-ok" : "mcp-badge mcp-badge-off";

  const userAddress = element<HTMLInputElement>("char-userAddress");
  if (document.activeElement !== userAddress) userAddress.value = char.userAddress;

  const displayName = element<HTMLInputElement>("char-displayName");
  if (document.activeElement !== displayName) displayName.value = char.displayName;

  element<HTMLInputElement>("char-thirdPerson").checked = char.speakInThirdPerson;

  const greetingStyle = element<HTMLInputElement>("char-greetingStyle");
  if (document.activeElement !== greetingStyle) greetingStyle.value = char.greetingStyle;

  const traits = element<HTMLTextAreaElement>("char-traits");
  if (document.activeElement !== traits) traits.value = char.traits.join(", ");

  const bio = element<HTMLTextAreaElement>("char-bio");
  if (document.activeElement !== bio) bio.value = char.bio;

  chooseSegment("companion-agencyMode", view.companion?.agencyMode ?? "copilot");
}

export function wireCharacter(
  onView: (fresh: SettingsView) => void,
  save: (patch: SettingsPatch) => Promise<boolean>,
): void {
  const charStatus = element("char-status");
  const saveCharacterField = (
    partial: NonNullable<SettingsPatch["character"]>,
  ): void => {
    charStatus.textContent = "";
    void save({ character: partial });
  };

  element<HTMLInputElement>("char-userAddress").addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    saveCharacterField({ userAddress: input.value.trim() });
  });
  element<HTMLInputElement>("char-displayName").addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    saveCharacterField({ displayName: input.value.trim() });
  });
  element<HTMLInputElement>("char-thirdPerson").addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    saveCharacterField({ speakInThirdPerson: input.checked });
  });
  element<HTMLInputElement>("char-greetingStyle").addEventListener("change", (event) => {
    const input = event.target as HTMLInputElement;
    saveCharacterField({ greetingStyle: input.value.trim() });
  });
  element<HTMLTextAreaElement>("char-traits").addEventListener("change", (event) => {
    const input = event.target as HTMLTextAreaElement;
    saveCharacterField({ traits: parseTraits(input.value) });
  });
  element<HTMLTextAreaElement>("char-bio").addEventListener("change", (event) => {
    const input = event.target as HTMLTextAreaElement;
    saveCharacterField({ bio: input.value.trim() });
  });
  onSegment("companion-agencyMode", (mode) => {
    if (mode === "delegate" || mode === "copilot" || mode === "socratic_mentor") {
      charStatus.textContent = "";
      void save({ companion: { agencyMode: mode } });
    }
  });

  element<HTMLButtonElement>("char-import-model").addEventListener("click", () => {
    charStatus.textContent = "Choose a 3D model. She changes as soon as it is read.";
    bridge.importAvatarModel();
  });

  const importBtn = element<HTMLButtonElement>("char-import-card");
  importBtn.addEventListener("click", () => {
    importBtn.disabled = true;
    charStatus.textContent = "Choose a card (.json or .png).";
    void bridge
      .importPersonaCard()
      .then((res) => {
        if (res.ok) {
          onView(res.view);
          charStatus.textContent = `She is now "${res.name}".`;
          stamp("Card read");
        } else if (res.canceled) {
          charStatus.textContent = "";
        } else {
          charStatus.textContent = res.error ?? "The card could not be read.";
          stamp("The card was not read", true);
        }
      })
      .catch((error: unknown) => {
        charStatus.textContent = ipcErrorText(error, "The card could not be read.");
        stamp("The card was not read", true);
      })
      .finally(() => {
        importBtn.disabled = false;
      });
  });

  const bundleBtn = element<HTMLButtonElement>("char-load-bundle");
  bundleBtn.addEventListener("click", () => {
    bundleBtn.disabled = true;
    charStatus.textContent = "Choose a character file (.bundle).";
    void bridge
      .loadCharacterBundle()
      .then((res) => {
        if (res.ok) {
          onView(res.view);
          charStatus.textContent = `She is now "${res.name}": look, words and voice.`;
          stamp("Character loaded");
        } else if (res.canceled) {
          charStatus.textContent = "";
        } else {
          charStatus.textContent = res.error ?? "The character file could not be read.";
          stamp("The character file was not read", true);
        }
      })
      .catch((error: unknown) => {
        charStatus.textContent = ipcErrorText(error, "The character file could not be read.");
        stamp("The character file was not read", true);
      })
      .finally(() => {
        bundleBtn.disabled = false;
      });
  });

  const resetBtn = element<HTMLButtonElement>("char-reset");
  resetBtn.addEventListener("click", () => {
    resetBtn.disabled = true;
    void bridge
      .resetCharacter()
      .then((fresh) => {
        onView(fresh);
        charStatus.textContent = "She is the built-in Astra again.";
        stamp("Reset");
      })
      .catch((error: unknown) => {
        charStatus.textContent = ipcErrorText(error, "She could not be reset.");
        stamp("Not reset", true);
      })
      .finally(() => {
        resetBtn.disabled = false;
      });
  });
}
