import type { SettingsBridge, SettingsView } from "../../../shared/settings.ts";
import {
  mountAgencyControlsPanelById,
  type AgencyControlsPanelHandle,
  type AgencyControlsPanelOptions,
} from "./agencyControlsPanel.ts";
import {
  mountCloudCascadePanelById,
  type CloudCascadePanelHandle,
  type CloudCascadePanelOptions,
} from "./cloudCascadePanel.ts";
import {
  mountScrapbookTimelinePanelById,
  type ScrapbookTimelinePanelHandle,
  type ScrapbookTimelinePanelOptions,
} from "./scrapbookTimelinePanel.ts";
import {
  enhanceDoctorStatusPanelById,
  mountTurnXrayPanelById,
  type DoctorFixEnhanceOptions,
  type DoctorFixHandle,
  type TurnXrayDiagnosticsSnapshot,
  type TurnXrayPanelHandle,
  type TurnXrayPanelOptions,
} from "./turnXrayPanel.ts";

/**
 * Unified Phase 3 Control Center Panel orchestrator (`#cloud-cascade-root`,
 * `#agency-controls-root`, `#scrapbook-timeline-root`, `#turn-xray-root`, and
 * `#doctor-status-root` fail-closed fix enhancement).
 *
 * Defaults to `{ autoLoad: false }` so Settings boot makes ZERO unrequested or
 * unanswered IPC calls while hydrating immediately when `syncView(view)` runs. One
 * exception (R72): the scrapbook panel's Stories section lists the stories once on
 * mount, and again at each `syncView`.
 */

export interface MountPhase3ControlCenterOptions {
  /** Passed to every mounted panel unless overridden per-panel (default `false`). */
  autoLoad?: boolean;
  onViewUpdated?: (view: SettingsView) => void;
  cloudCascade?: CloudCascadePanelOptions;
  agencyControls?: AgencyControlsPanelOptions;
  scrapbookTimeline?: ScrapbookTimelinePanelOptions;
  turnXray?: TurnXrayPanelOptions;
  doctorFix?: DoctorFixEnhanceOptions;
}

export interface Phase3ControlCenterHandle {
  cloudCascade: CloudCascadePanelHandle | null;
  agencyControls: AgencyControlsPanelHandle | null;
  scrapbookTimeline: ScrapbookTimelinePanelHandle | null;
  turnXray: TurnXrayPanelHandle | null;
  doctorFix: DoctorFixHandle | null;
  syncView(view: SettingsView): void;
  updateTurnXrayDiagnostics(snapshot: Partial<TurnXrayDiagnosticsSnapshot>): void;
  refreshAll(): Promise<void>;
  unmountAll(): void;
}

export function mountPhase3ControlCenterPanels(
  bridge: SettingsBridge,
  options: MountPhase3ControlCenterOptions = {},
): Phase3ControlCenterHandle {
  const defaultAutoLoad = options.autoLoad === true;

  const cloudCascade = mountCloudCascadePanelById(bridge, {
    autoLoad: defaultAutoLoad,
    onViewUpdated: options.onViewUpdated,
    ...options.cloudCascade,
  });

  const agencyControls = mountAgencyControlsPanelById(bridge, {
    autoLoad: defaultAutoLoad,
    onViewUpdated: options.onViewUpdated,
    ...options.agencyControls,
  });

  const scrapbookTimeline = mountScrapbookTimelinePanelById(bridge, {
    autoLoad: defaultAutoLoad,
    ...options.scrapbookTimeline,
  });

  const turnXray = mountTurnXrayPanelById(bridge, {
    autoLoad: defaultAutoLoad,
    ...options.turnXray,
  });

  const doctorFix = enhanceDoctorStatusPanelById(bridge, options.doctorFix);

  return {
    cloudCascade,
    agencyControls,
    scrapbookTimeline,
    turnXray,
    doctorFix,
    syncView: (view: SettingsView) => {
      cloudCascade?.syncView(view);
      agencyControls?.syncView(view);
      scrapbookTimeline?.syncView(view);
      turnXray?.syncView(view);
      doctorFix?.setLocked(view.encryption?.locked === true);
    },
    updateTurnXrayDiagnostics: (snapshot: Partial<TurnXrayDiagnosticsSnapshot>) => {
      turnXray?.updateDiagnostics(snapshot);
    },
    refreshAll: async () => {
      await Promise.all([
        cloudCascade?.refresh(),
        agencyControls?.refresh(),
        scrapbookTimeline?.refresh(),
        turnXray?.refresh(),
      ]);
    },
    unmountAll: () => {
      cloudCascade?.unmount();
      agencyControls?.unmount();
      scrapbookTimeline?.unmount();
      turnXray?.unmount();
      doctorFix?.unmount();
    },
  };
}
