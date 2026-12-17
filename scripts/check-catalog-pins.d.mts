import type { CatalogPinViolation } from "../src/core/catalogPinning.ts";

export interface CheckCatalogPinsReport {
  ok: boolean;
  skipped: boolean;
  checkedEntries: number;
  pinnedCount: number;
  violations: readonly CatalogPinViolation[];
  detail: string;
}

export function checkCatalogPins(options?: { rootDir?: string }): Promise<CheckCatalogPinsReport>;
