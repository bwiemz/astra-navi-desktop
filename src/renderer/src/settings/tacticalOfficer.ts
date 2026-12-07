import type { SettingsPatch, SettingsView } from "../../../shared/settings.ts";
import {
  DEFAULT_TACTICAL_OFFICER_OFF_DETAIL,
  type TacticalOfficerStatus,
  type TacticalSimRacingFormat,
} from "../../../shared/tacticalOfficer.ts";
import { bridge, choose, element, ipcErrorText, redrawFromSaved, stamp } from "./dom.ts";

let tacticalEnabledChecked = false;
let hasValveGsiToken = false;

function parseLoopbackPort(raw: string): number | null {
  const n = Number(raw.trim());
  if (!Number.isInteger(n) || n < 1024 || n > 65535) return null;
  return n;
}

function updateOneTimeTokenBanner(token: string | null): void {
  const box = element("tactical-gsi-token-once");
  const code = element("tactical-gsi-token-value");
  if (!token) {
    box.hidden = true;
    code.textContent = "";
    return;
  }
  code.textContent = token;
  box.hidden = false;
}

function formatEliteStatus(status: TacticalOfficerStatus | undefined): string {
  const ed = status?.sources.eliteDangerous;
  if (!status || !tacticalEnabledChecked || !ed) return "Off";
  if (ed.error) return `Error: ${ed.error}`;
  if (!ed.active) return "Off";
  const parts: string[] = [];
  if (ed.system) parts.push(`System: ${ed.system}`);
  if (ed.ship) parts.push(`Ship: ${ed.ship}`);
  if (ed.journalFile) parts.push(`Journal: ${ed.journalFile}`);
  else if (ed.dir) parts.push(`Watching ${ed.dir}`);
  else parts.push("Waiting for journal folder");
  return parts.join(" · ");
}

function formatValveGsiStatus(status: TacticalOfficerStatus | undefined): string {
  const gsi = status?.sources.valveGsi;
  if (!gsi) return hasValveGsiToken ? "Off (token configured)" : "Off (no token)";
  if (gsi.error) return `Error: ${gsi.error}`;
  if (gsi.listening && gsi.port) {
    const gameText = gsi.lastGame ? ` · last: ${gsi.lastGame.toUpperCase()}` : "";
    const counts = ` · ${gsi.packetsAccepted} ok / ${gsi.packetsRejected} rejected`;
    return `Listening on http://127.0.0.1:${gsi.port}/gsi${gameText}${counts}`;
  }
  return gsi.hasToken || hasValveGsiToken ? "Off (token configured)" : "Off (no token)";
}

function formatSimRacingStatus(status: TacticalOfficerStatus | undefined): string {
  const sim = status?.sources.simRacing;
  if (!sim) return "Off";
  if (sim.error) return `Error: ${sim.error}`;
  if (sim.listening && sim.port) {
    const fmt = sim.detectedFormat ?? sim.format;
    return `Listening on udp://127.0.0.1:${sim.port} (${fmt}) · ${sim.packetsAccepted} ok / ${sim.packetsRejected} dropped`;
  }
  return "Off";
}

export function showTacticalOfficerStatus(status: TacticalOfficerStatus | undefined): void {
  const statusEl = document.getElementById("tacticalOfficer-status");
  const combatEl = document.getElementById("tacticalOfficer-combat");
  const listEl = document.getElementById("tacticalOfficer-callouts");

  if (statusEl) {
    if (!status || (!tacticalEnabledChecked && !status.enabled)) {
      statusEl.textContent = DEFAULT_TACTICAL_OFFICER_OFF_DETAIL;
      statusEl.dataset["state"] = "off";
      statusEl.classList.remove("failed");
    } else {
      statusEl.textContent = status.detail;
      statusEl.dataset["state"] = status.state;
      statusEl.classList.toggle("failed", status.state === "error");
    }
  }

  const edStatus = document.getElementById("tactical-ed-status");
  if (edStatus) edStatus.textContent = formatEliteStatus(status);
  const gsiStatus = document.getElementById("tactical-gsi-status");
  if (gsiStatus) gsiStatus.textContent = formatValveGsiStatus(status);
  const simStatus = document.getElementById("tactical-sim-status");
  if (simStatus) simStatus.textContent = formatSimRacingStatus(status);

  if (combatEl) {
    if (!status || !status.enabled) {
      combatEl.hidden = true;
      combatEl.textContent = "";
    } else {
      const combatText = status.combat.inCombat
        ? `In combat (${status.combat.game ?? "game"}: ${status.combat.reason || "active"}) — holding callouts until a lull`
        : status.activeGame
          ? `Lull (${status.activeGame}: ${status.combat.reason || "clear"})`
          : "Standing by for telemetry";
      const counts = `Queued: ${status.queuedCallouts} · Held mid-fight: ${status.suppressedMidFightCount} · Delivered: ${status.deliveredCalloutsCount}`;
      combatEl.textContent = `${combatText} · ${counts}`;
      combatEl.hidden = false;
    }
  }

  if (listEl) {
    const items = status?.recentCallouts ?? [];
    if (items.length === 0) {
      listEl.replaceChildren();
      listEl.hidden = true;
    } else {
      const nodes = items.slice(0, 6).map((entry) => {
        const li = document.createElement("li");
        const badge = document.createElement("strong");
        badge.textContent = `[${entry.game} · ${entry.action}] `;
        const body = document.createElement("span");
        body.textContent = entry.plain;
        li.append(badge, body);
        return li;
      });
      listEl.replaceChildren(...nodes);
      listEl.hidden = false;
    }
  }
}

export function showTacticalOfficer(view: SettingsView): void {
  const cfg = view.tacticalOfficer;
  if (!cfg) return;

  tacticalEnabledChecked = cfg.enabled;
  hasValveGsiToken = cfg.valveGsi.hasAuthToken;

  element<HTMLInputElement>("tacticalOfficer-enabled").checked = cfg.enabled;
  element<HTMLInputElement>("tactical-ed-enabled").checked = cfg.eliteDangerous.enabled;
  const edDir = element<HTMLInputElement>("tactical-ed-dir");
  if (document.activeElement !== edDir) edDir.value = cfg.eliteDangerous.journalDir;

  element<HTMLInputElement>("tactical-gsi-enabled").checked = cfg.valveGsi.enabled;
  const gsiPort = element<HTMLInputElement>("tactical-gsi-port");
  if (document.activeElement !== gsiPort) gsiPort.value = String(cfg.valveGsi.port);
  element<HTMLButtonElement>("tactical-gsi-clear").disabled = !cfg.valveGsi.hasAuthToken;
  element<HTMLButtonElement>("tactical-gsi-save-cs2").disabled = !cfg.valveGsi.hasAuthToken;
  element<HTMLButtonElement>("tactical-gsi-save-dota2").disabled = !cfg.valveGsi.hasAuthToken;

  element<HTMLInputElement>("tactical-sim-enabled").checked = cfg.simRacing.enabled;
  const simPort = element<HTMLInputElement>("tactical-sim-port");
  if (document.activeElement !== simPort) simPort.value = String(cfg.simRacing.port);
  element<HTMLSelectElement>("tactical-sim-format").value = cfg.simRacing.format;

  choose(
    element<HTMLSelectElement>("tactical-cooldown"),
    String(cfg.calloutCooldownSeconds),
    (value) => `${value}s minimum gap (set in the settings file)`,
  );
  const budget = element<HTMLInputElement>("tactical-budget");
  if (document.activeElement !== budget) budget.value = String(cfg.maxCalloutsPerFiveMinutes);

  showTacticalOfficerStatus(view.tacticalOfficerStatus);
}

export function wireTacticalOfficer(
  onView: (fresh: SettingsView) => void,
  save: (patch: SettingsPatch) => Promise<boolean>,
): void {
  element<HTMLButtonElement>("tactical-gsi-token-dismiss").addEventListener("click", () => {
    updateOneTimeTokenBanner(null);
  });

  element<HTMLInputElement>("tacticalOfficer-enabled").addEventListener("change", (ev) => {
    const enabled = (ev.currentTarget as HTMLInputElement).checked;
    void save({ tacticalOfficer: { enabled } });
  });

  element<HTMLInputElement>("tactical-ed-enabled").addEventListener("change", (ev) => {
    const enabled = (ev.currentTarget as HTMLInputElement).checked;
    void save({ tacticalOfficer: { eliteDangerous: { enabled } } });
  });

  const applyEliteDir = (): void => {
    const journalDir = element<HTMLInputElement>("tactical-ed-dir").value.trim();
    void save({ tacticalOfficer: { eliteDangerous: { journalDir } } });
  };
  element<HTMLButtonElement>("tactical-ed-save").addEventListener("click", applyEliteDir);
  element<HTMLInputElement>("tactical-ed-dir").addEventListener("change", applyEliteDir);

  element<HTMLInputElement>("tactical-gsi-enabled").addEventListener("change", (ev) => {
    const enabled = (ev.currentTarget as HTMLInputElement).checked;
    void save({ tacticalOfficer: { valveGsi: { enabled } } });
  });

  element<HTMLInputElement>("tactical-gsi-port").addEventListener("change", (ev) => {
    const port = parseLoopbackPort((ev.currentTarget as HTMLInputElement).value);
    if (port === null) {
      stamp("Valve GSI port must be an integer between 1024 and 65535.", true);
      redrawFromSaved(onView);
      return;
    }
    void save({ tacticalOfficer: { valveGsi: { port } } });
  });

  element<HTMLButtonElement>("tactical-gsi-gen").addEventListener("click", () => {
    const gen = bridge.generateTacticalGsiToken;
    if (!gen) return;
    void gen()
      .then((res) => {
        if (!res.ok) {
          stamp(res.error, true);
          return;
        }
        updateOneTimeTokenBanner(res.token);
        onView(res.view);
        stamp("Valve GSI token generated");
      })
      .catch((error: unknown) =>
        stamp(ipcErrorText(error, "Failed to generate Valve GSI token"), true),
      );
  });

  element<HTMLButtonElement>("tactical-gsi-clear").addEventListener("click", () => {
    const clear = bridge.clearTacticalGsiToken;
    if (!clear) return;
    void clear()
      .then((fresh) => {
        updateOneTimeTokenBanner(null);
        onView(fresh);
        stamp("Valve GSI token cleared and listener disabled");
      })
      .catch((error: unknown) =>
        stamp(ipcErrorText(error, "Failed to clear Valve GSI token"), true),
      );
  });

  const wirePreview = (btnId: string, game: "cs2" | "dota2"): void => {
    element<HTMLButtonElement>(btnId).addEventListener("click", () => {
      const preview = bridge.previewTacticalGsiConfig;
      if (!preview) return;
      void preview(game)
        .then((res) => {
          const box = element("tactical-gsi-preview");
          const note = element("tactical-gsi-cfg-note");
          if (!res.ok) {
            stamp(res.error, true);
            return;
          }
          box.textContent = res.config.content;
          box.hidden = false;
          note.textContent = `Preview for ${res.config.filename} (${res.config.suggestedRelativePath}). Placeholder token shown — use "Save .cfg" to write with your sealed token.`;
        })
        .catch((error: unknown) =>
          stamp(ipcErrorText(error, "Failed to preview Valve GSI config"), true),
        );
    });
  };
  wirePreview("tactical-gsi-preview-cs2", "cs2");
  wirePreview("tactical-gsi-preview-dota2", "dota2");

  const wireSaveCfg = (btnId: string, game: "cs2" | "dota2"): void => {
    element<HTMLButtonElement>(btnId).addEventListener("click", () => {
      const saveCfg = bridge.saveTacticalGsiConfig;
      if (!saveCfg) return;
      void saveCfg(game)
        .then((res) => {
          if (!res.ok) {
            if (!res.canceled) stamp(res.error ?? "Failed to save Valve GSI config", true);
            return;
          }
          element("tactical-gsi-cfg-note").textContent = `Saved ${game.toUpperCase()} config to ${res.path}.`;
          stamp("Valve GSI .cfg saved");
        })
        .catch((error: unknown) =>
          stamp(ipcErrorText(error, "Failed to save Valve GSI config"), true),
        );
    });
  };
  wireSaveCfg("tactical-gsi-save-cs2", "cs2");
  wireSaveCfg("tactical-gsi-save-dota2", "dota2");

  element<HTMLInputElement>("tactical-sim-enabled").addEventListener("change", (ev) => {
    const enabled = (ev.currentTarget as HTMLInputElement).checked;
    void save({ tacticalOfficer: { simRacing: { enabled } } });
  });

  element<HTMLInputElement>("tactical-sim-port").addEventListener("change", (ev) => {
    const port = parseLoopbackPort((ev.currentTarget as HTMLInputElement).value);
    if (port === null) {
      stamp("Sim-racing UDP port must be an integer between 1024 and 65535.", true);
      redrawFromSaved(onView);
      return;
    }
    void save({ tacticalOfficer: { simRacing: { port } } });
  });

  element<HTMLSelectElement>("tactical-sim-format").addEventListener("change", (ev) => {
    const format = (ev.currentTarget as HTMLSelectElement).value as TacticalSimRacingFormat;
    void save({ tacticalOfficer: { simRacing: { format } } });
  });

  element<HTMLSelectElement>("tactical-cooldown").addEventListener("change", (ev) => {
    const seconds = Number((ev.currentTarget as HTMLSelectElement).value);
    if (!Number.isFinite(seconds) || seconds < 5 || seconds > 600) {
      redrawFromSaved(onView);
      return;
    }
    void save({ tacticalOfficer: { calloutCooldownSeconds: Math.round(seconds) } });
  });

  element<HTMLInputElement>("tactical-budget").addEventListener("change", (ev) => {
    const budget = Number((ev.currentTarget as HTMLInputElement).value.trim());
    if (!Number.isInteger(budget) || budget < 1 || budget > 30) {
      stamp("Callout budget must be an integer between 1 and 30 per 5 minutes.", true);
      redrawFromSaved(onView);
      return;
    }
    void save({ tacticalOfficer: { maxCalloutsPerFiveMinutes: budget } });
  });
}
