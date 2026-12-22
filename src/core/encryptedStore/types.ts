import type { ExtraColumnsSnapshot } from "../sealedColumns.ts";
import type { HerStore } from "../store.ts";

export interface KeyMaterialResult {
  mode: "scrypt" | "hkdf";
  secret: string | Buffer;
}

export interface StoreRotationSnapshot {
  store: HerStore;
  turns: { id: number; said: string; reply: string }[];
  facts: {
    id: string;
    subject: string;
    field: string;
    value: string;
    text: string;
    quarantineReason: string | null;
    active: boolean;
  }[];
  edges: {
    id: string;
    sourceEntity: string;
    relation: string;
    targetEntity: string;
    namespace: string;
  }[];
  ownerRules: { id: string; text: string }[];
  episodes: { id: number; at: string; activeApp: string; summary: string }[];
  episodeContexts: {
    episodeId: number;
    windowTitle: string;
    fileUri: string;
    calendarEvent: string;
    participantsJson: string;
    transcriptExcerpt: string;
    url: string;
  }[];
  connectorItems: {
    id: string;
    sourceUri: string;
    title: string;
    text: string;
    tagsJson: string;
    metadataJson: string;
  }[];
  screenTimeline: {
    id: number;
    app: string;
    title: string;
    url: string;
    path: string;
  }[];
  actions: { id: number; detail: string }[];
  /** Columns sealed in `sealedColumns.ts` (episode apps, action tools, orders, games, vectors). */
  extra?: ExtraColumnsSnapshot;
}

export interface RotationPendingFile {
  name: string;
  targetPath: string;
  plaintext: Buffer;
  origBytes: Buffer;
}

export interface RotationDamagedFile {
  name: string;
  targetPath: string;
  origBytes: Buffer;
}

export interface RotationStagedFile {
  item: RotationPendingFile;
  tmpPath: string;
}

export interface RotationMovedAside {
  item: RotationDamagedFile;
  asidePath: string;
}

export interface SqliteProbeOps {
  isSealedField(value: string): boolean;
  unsealField(sealed: string, context?: string): string;
  unsealTurnFieldForMigration(sealed: string, id: number, column: "said" | "reply"): string;
  unseal(envelopeInput: string, expectedContext?: string): Buffer;
}

export interface ClockTimeBackupStore {
  readEncrypted(name: string): Promise<Buffer>;
  writeEncrypted(name: string, plaintext: Buffer | string): Promise<void>;
}
