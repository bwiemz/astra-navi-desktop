import { withoutSecrets } from "../secrets.ts";

export function normalizeKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, " ");
}

export function parseTimestampMs(raw: string | number | null | undefined): number | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

export function cleanText(raw: string, maxChars: number): string {
  return withoutSecrets(raw).replace(/\s+/g, " ").trim().slice(0, maxChars);
}

export function validateStringListInput(
  raw: readonly string[] | undefined,
  fieldName: string,
  maxItems: number,
  maxChars: number,
): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new Error(`Invalid ${fieldName}: expected string array.`);
  }
  if (raw.length > maxItems) {
    throw new Error(`Invalid ${fieldName}: exceeds maximum length of ${maxItems} items.`);
  }
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") {
      throw new Error(`Invalid ${fieldName}: every entry must be a string.`);
    }
    const cleaned = cleanText(item, maxChars);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

/** Human-readable relative elapsed wording for recurring-failure provenance prompts. */
export function formatRelativePastTime(pastIso: string, nowMs: number): string {
  const pastMs = parseTimestampMs(pastIso);
  if (pastMs === null) return "Previously";
  const diffMs = Math.max(0, nowMs - pastMs);
  const days = Math.floor(diffMs / 86_400_000);
  if (days >= 25 && days <= 45) return "Last month";
  if (days > 45) return `${Math.round(days / 30)} months ago`;
  if (days >= 14) return `${Math.floor(days / 7)} weeks ago`;
  if (days >= 7) return "Last week";
  if (days >= 2) return `${days} days ago`;
  if (days === 1) return "Yesterday";
  return "Earlier today";
}

export function tokenizeSearch(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_./:-]+/g, " ")
    .split(/\s+/)
    .filter((tok) => tok.length >= 2);
}
