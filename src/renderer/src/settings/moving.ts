import type { SettingsPatch, SettingsView } from "../../../shared/settings.ts";
import { bridge, element, ipcErrorText, stamp } from "./dom.ts";

/** Her skills, a persona held back from an import, and moving in from OpenClaw or Hermes. */

export function showHeldPersona(view: SettingsView): void {
  // A SOUL.md persona held from an import: shown as plain text, never put into the fields.
  const held = view.character.importedPersona;
  element("char-imported").hidden = held === null;
  element("char-imported-text").textContent = held
    ? [
        `From ${held.from}, ${held.importedAt.slice(0, 10)}`,
        `Name: ${held.displayName}`,
        ...(held.userAddress !== undefined ? [`Calls you: ${held.userAddress}`] : []),
        ...(held.greetingStyle ? [`Greeting: ${held.greetingStyle}`] : []),
        ...held.traits.map((trait) => `- ${trait}`),
        ...(held.bio ? [`Background: ${held.bio}`] : []),
      ].join("\n")
    : "";
}

export function wireSkillsAndMoving(
  onView: (fresh: SettingsView) => void,
  save: (patch: SettingsPatch) => Promise<boolean>,
): void {
  element<HTMLButtonElement>("char-imported-discard").addEventListener("click", () => {
    void save({ discardImportedPersona: true });
  });

  const refreshSkillsList = (): void => {
    const list = element("skills-list");
    void bridge
      .listSkills()
      .then((skills) => {
        if (skills.length === 0) {
          const li = document.createElement("li");
          const msg = document.createElement("span");
          msg.className = "why";
          msg.textContent = "No SKILL.md skills discovered.";
          li.append(msg);
          list.replaceChildren(li);
          return;
        }
        list.replaceChildren(
          ...skills.map((s) => {
            const li = document.createElement("li");
            const badge = s.quarantined
              ? "Quarantined"
              : s.untrusted
                ? "Untrusted import"
                : "Local";
            li.textContent = `${s.name} [${badge}] — ${s.description}`;
            return li;
          }),
        );
      })
      .catch(() => undefined);
  };

  refreshSkillsList();

  const migStatus = element("migration-status");
  const migPreviewBtn = element<HTMLButtonElement>("migration-preview-btn");
  const migApplyBtn = element<HTMLButtonElement>("migration-apply-btn");
  const readMigrationInput = () => {
    const from = element<HTMLSelectElement>("migration-from").value as "openclaw" | "hermes";
    const src = element<HTMLInputElement>("migration-source-dir").value.trim();
    return { from, ...(src ? { sourceDir: src } : {}) };
  };

  migPreviewBtn.addEventListener("click", () => {
    migPreviewBtn.disabled = true;
    migStatus.textContent = "Scanning source folder (dry run)…";
    void bridge
      .previewMigration(readMigrationInput())
      .then((res) => {
        if (res.ok) {
          const r = res.report;
          migStatus.textContent = `Preview (${r.from}): ${r.importedSkills.length} clean skill(s), ${r.blockedSkills.length} blocked, ${r.importedMemories.length} memory candidate(s), ${r.importedMcpServers.length} MCP server(s).`;
        } else {
          migStatus.textContent = res.error;
        }
      })
      .catch((err: unknown) => {
        migStatus.textContent = ipcErrorText(err, "Migration preview failed.");
      })
      .finally(() => {
        migPreviewBtn.disabled = false;
      });
  });

  migApplyBtn.addEventListener("click", () => {
    migApplyBtn.disabled = true;
    migStatus.textContent = "Importing safe skills & staging migration…";
    void bridge
      .applyMigration(readMigrationInput())
      .then((res) => {
        if (res.ok) {
          onView(res.view);
          refreshSkillsList();
          const { importedSkills, skippedSkills, targetDir } = res.report;
          // A skill of the same name already in her folder is never written over: say so,
          // so a second import does not read as one that did nothing for no reason.
          const skipped =
            skippedSkills.length > 0
              ? ` ${skippedSkills.length} skipped: one of that name is in her folder already, never written over (${skippedSkills.map((skill) => skill.name).join(", ")}).`
              : "";
          migStatus.textContent = `Imported ${importedSkills.length} untrusted skill(s) into ${targetDir}.${skipped}`;
          stamp("Migration imported");
        } else {
          migStatus.textContent = res.error;
          stamp("Migration failed", true);
        }
      })
      .catch((err: unknown) => {
        migStatus.textContent = ipcErrorText(err, "Migration import failed.");
      })
      .finally(() => {
        migApplyBtn.disabled = false;
      });
  });
}
