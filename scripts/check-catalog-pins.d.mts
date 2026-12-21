import type { CatalogPinAuditReport, CatalogPinViolation } from "../src/core/catalogPinning.ts";

export interface V93RepoAssetScanReport {
  ok: boolean;
  scannedFiles: number;
  violations: readonly CatalogPinViolation[];
}

export interface CheckCatalogPinsReport {
  ok: boolean;
  skipped: boolean;
  checkedEntries: number;
  pinnedCount: number;
  violations: readonly CatalogPinViolation[];
  v93SpatialSbomAudit: CatalogPinAuditReport;
  v93RepoAssetScan: V93RepoAssetScanReport;
  detail: string;
}

export function scanRepoForBannedV93Assets(rootDir?: string): V93RepoAssetScanReport;
export function checkCatalogPins(options?: { rootDir?: string }): Promise<CheckCatalogPinsReport>;
