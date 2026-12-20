import type {
  PyannoteDiarizationStatus,
  RoomPrivacyRule,
  RoomSpeakerAttribution,
} from "../core/household.ts";
import type {
  MemberPartitionWipeReceipt,
  PartitionInspectionSummary,
} from "../core/householdMemoryVault.ts";
import type { WyomingSatelliteState } from "../core/wyomingMultiRoom.ts";

/**
 * Typed IPC contract for Phase v6.3 Track 1 (*Household & Rooms* Settings panel).
 * Shared between `src/main/settingsHandlers/householdRoomsIpc.ts`, `src/preload/settings.ts`,
 * and `src/renderer/src/settings/householdRoomsController.ts`.
 */

export const HOUSEHOLD_ROOMS_IPC_CHANNELS = {
  status: "settings:household-status",
  setEnabled: "settings:household-set-enabled",
  setGuestMode: "settings:household-set-guest-mode",
  enrollMember: "settings:household-enroll-member",
  removeMember: "settings:household-remove-member",
  testSpeakerConfidence: "settings:household-test-speaker",
  upsertRoom: "settings:household-upsert-room",
  removeRoom: "settings:household-remove-room",
  inspectPartition: "settings:household-inspect-partition",
  wipePartition: "settings:household-wipe-partition",
  setDiarizationConsent: "settings:household-set-diarization-consent",
  setDiarizationEnabled: "settings:household-set-diarization-enabled",
} as const;

export interface HouseholdMemberSummaryView {
  readonly userId: string;
  readonly displayName: string;
  readonly role: "owner" | "member";
  readonly partition: string;
  readonly voiceEnrolled: boolean;
  readonly embeddingDim: number;
  readonly deviceCount: number;
  readonly enrolledAt: string;
}

export interface HouseholdRoomsStatusView {
  readonly householdEnabled: boolean;
  readonly guestMode: boolean;
  readonly camppProvider: "cpu";
  readonly camppOnnxModelPresent: boolean;
  readonly camppModelId: string;
  readonly voiceAuthInvariantNotice: string;
  readonly members: readonly HouseholdMemberSummaryView[];
  readonly roomRules: readonly RoomPrivacyRule[];
  readonly wyomingSatellites: readonly WyomingSatelliteState[];
  readonly activeRoomId: string | null;
  readonly diarization: PyannoteDiarizationStatus;
  readonly wipeReceipts: readonly MemberPartitionWipeReceipt[];
  readonly lastConfidenceTest: RoomSpeakerAttribution | null;
}

export interface HouseholdEnrollMemberRequest {
  readonly userId: string;
  readonly displayName: string;
  readonly role?: "owner" | "member";
  /** Optional synthetic/live mono 16 kHz PCM samples in `[-1, 1]` for CAM++ voice enrollment. */
  readonly samplePcm?: readonly number[];
  /** Optional calibration fundamental Hz used for deterministic local microphone self-test enrollment. */
  readonly calibrationPitchHz?: number;
}

export interface HouseholdTestSpeakerRequest {
  readonly roomId?: string;
  /** Optional mono 16 kHz PCM samples in `[-1, 1]`; when omitted, uses calibration tone for `targetMemberId` or unknown voice. */
  readonly samplePcm?: readonly number[];
  /** Optional enrolled member ID or `"unknown"` for deterministic speaker confidence probe. */
  readonly probeTarget?: string;
  readonly calibrationPitchHz?: number;
}

export interface HouseholdUpsertRoomRequest {
  readonly roomId: string;
  readonly label?: string;
  readonly satelliteId?: string;
  readonly guestModeOnly: boolean;
  readonly allowMemberMemories: boolean;
}

export interface HouseholdWipePartitionRequest {
  readonly userId: string;
  readonly reason?: string;
}

export interface HouseholdRoomsActionResult {
  readonly ok: boolean;
  readonly error?: string;
  readonly status: HouseholdRoomsStatusView;
  readonly attribution?: RoomSpeakerAttribution;
  readonly inspection?: PartitionInspectionSummary;
  readonly wipeReceipt?: MemberPartitionWipeReceipt;
}

export interface HouseholdRoomsBridge {
  status(): Promise<HouseholdRoomsStatusView>;
  setEnabled(enabled: boolean): Promise<HouseholdRoomsActionResult>;
  setGuestMode(enabled: boolean): Promise<HouseholdRoomsActionResult>;
  enrollMember(req: HouseholdEnrollMemberRequest): Promise<HouseholdRoomsActionResult>;
  removeMember(userId: string): Promise<HouseholdRoomsActionResult>;
  testSpeakerConfidence(req?: HouseholdTestSpeakerRequest): Promise<HouseholdRoomsActionResult>;
  upsertRoom(req: HouseholdUpsertRoomRequest): Promise<HouseholdRoomsActionResult>;
  removeRoom(roomId: string): Promise<HouseholdRoomsActionResult>;
  inspectPartition(partition: string): Promise<HouseholdRoomsActionResult>;
  wipePartition(req: HouseholdWipePartitionRequest): Promise<HouseholdRoomsActionResult>;
  setDiarizationConsent(accepted: boolean): Promise<HouseholdRoomsActionResult>;
  setDiarizationEnabled(
    enabled: boolean,
    licenseOverride?: string,
  ): Promise<HouseholdRoomsActionResult>;
}
