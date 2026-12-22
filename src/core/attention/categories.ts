import { normalizeCategoryKey } from "./constants.ts";
import type { CategoryRecord, CategorySuppressionState } from "./types.ts";

export function getOrCreateCategoryRecord(
  categoryState: Map<string, CategoryRecord>,
  category: string,
): { key: string; record: CategoryRecord } {
  const key = normalizeCategoryKey(category);
  let record = categoryState.get(key);
  if (!record) {
    record = { dismissalCount: 0, backoffUntilMs: null, quieted: false, quietUntilMs: null };
    categoryState.set(key, record);
  }
  return { key, record };
}

export function formatCategoryState(
  key: string,
  record: CategoryRecord | undefined,
  nowMs: number,
): CategorySuppressionState {
  if (!record) {
    return {
      category: key,
      dismissalCount: 0,
      backoffUntilMs: null,
      backoffActive: false,
      quieted: false,
      quietUntilMs: null,
    };
  }
  const quietExpired = record.quietUntilMs !== null && nowMs >= record.quietUntilMs;
  const quieted = record.quieted && !quietExpired;
  const backoffActive = record.backoffUntilMs !== null && nowMs < record.backoffUntilMs;
  return {
    category: key,
    dismissalCount: record.dismissalCount,
    backoffUntilMs: backoffActive ? record.backoffUntilMs : null,
    backoffActive,
    quieted,
    quietUntilMs: quieted ? record.quietUntilMs : null,
  };
}

export function applyCategoryDismissal(
  categoryState: Map<string, CategoryRecord>,
  category: string,
  nowMs: number,
  config: { threshold: number; baseMs: number; maxMs: number },
  onReaction?: (category: string, reaction: "engaged" | "dismissed" | "silenced") => void,
): CategorySuppressionState {
  const { key, record } = getOrCreateCategoryRecord(categoryState, category);
  record.dismissalCount += 1;
  if (record.dismissalCount >= config.threshold) {
    const exponent = record.dismissalCount - config.threshold;
    const delayMs = Math.min(config.maxMs, config.baseMs * 2 ** Math.min(exponent, 20));
    record.backoffUntilMs = nowMs + delayMs;
  }
  onReaction?.(key, "dismissed");
  return formatCategoryState(key, record, nowMs);
}

export function applyCategoryEngagement(
  categoryState: Map<string, CategoryRecord>,
  category: string,
  nowMs: number,
  onReaction?: (category: string, reaction: "engaged" | "dismissed" | "silenced") => void,
): CategorySuppressionState {
  const { key, record } = getOrCreateCategoryRecord(categoryState, category);
  record.dismissalCount = 0;
  record.backoffUntilMs = null;
  onReaction?.(key, "engaged");
  return formatCategoryState(key, record, nowMs);
}

export function applyQuietCategory(
  categoryState: Map<string, CategoryRecord>,
  category: string,
  nowMs: number,
  options: { durationMs?: number } = {},
  onReaction?: (category: string, reaction: "engaged" | "dismissed" | "silenced") => void,
): CategorySuppressionState {
  const { key, record } = getOrCreateCategoryRecord(categoryState, category);
  record.quieted = true;
  record.quietUntilMs =
    options.durationMs !== undefined && Number.isFinite(options.durationMs) && options.durationMs > 0
      ? nowMs + Math.trunc(options.durationMs)
      : null;
  onReaction?.(key, "silenced");
  return formatCategoryState(key, record, nowMs);
}

export function applyUnquietCategory(
  categoryState: Map<string, CategoryRecord>,
  category: string,
  nowMs: number,
): CategorySuppressionState {
  const { key, record } = getOrCreateCategoryRecord(categoryState, category);
  record.quieted = false;
  record.quietUntilMs = null;
  record.dismissalCount = 0;
  record.backoffUntilMs = null;
  return formatCategoryState(key, record, nowMs);
}

export function isCategoryQuietedInMap(
  categoryState: Map<string, CategoryRecord>,
  category: string,
  nowMs: number,
): boolean {
  const key = normalizeCategoryKey(category);
  const record = categoryState.get(key);
  if (!record || !record.quieted) return false;
  if (record.quietUntilMs !== null && nowMs >= record.quietUntilMs) {
    record.quieted = false;
    record.quietUntilMs = null;
    return false;
  }
  return true;
}

export function isCategoryInBackoffInMap(
  categoryState: ReadonlyMap<string, CategoryRecord>,
  category: string,
  nowMs: number,
): boolean {
  const key = normalizeCategoryKey(category);
  const record = categoryState.get(key);
  if (!record || record.backoffUntilMs === null) return false;
  return nowMs < record.backoffUntilMs;
}

export function listSuppressedCategoriesInMap(
  categoryState: ReadonlyMap<string, CategoryRecord>,
  nowMs: number,
): CategorySuppressionState[] {
  const out: CategorySuppressionState[] = [];
  for (const [key, record] of categoryState) {
    const state = formatCategoryState(key, record, nowMs);
    if (state.quieted || state.backoffActive || state.dismissalCount > 0) {
      out.push(state);
    }
  }
  return out;
}
