import type {
  CoachAccessibilityElement,
  CoachBounds,
  CoachWindowTarget,
} from "../guidedCoachCore.ts";

/** Validates and clamps a target rectangle; returns null for zero-area or non-finite bounds. */
export function validateCoachBounds(raw: CoachBounds | null | undefined): CoachBounds | null {
  if (!raw) return null;
  if (
    !Number.isFinite(raw.x) ||
    !Number.isFinite(raw.y) ||
    !Number.isFinite(raw.width) ||
    !Number.isFinite(raw.height)
  ) {
    return null;
  }
  const width = Math.round(raw.width);
  const height = Math.round(raw.height);
  if (width < 8 || height < 8 || width > 16_384 || height > 16_384) {
    return null;
  }
  return {
    x: Math.round(raw.x),
    y: Math.round(raw.y),
    width,
    height,
  };
}

/**
 * Verifies that an explicit `targetRect` is geometrically grounded against an optional
 * resolved window (intersecting or within a small toolbar/popover margin) so stale or
 * fabricated off-window coordinates are never highlighted.
 */
export function verifyCoachTargetRect(
  rect: CoachBounds | null,
  win: CoachWindowTarget | null,
): boolean {
  if (!rect) return false;
  if (!win) return true;
  if (
    !Number.isFinite(win.x) ||
    !Number.isFinite(win.y) ||
    !Number.isFinite(win.width) ||
    !Number.isFinite(win.height) ||
    win.width < 16 ||
    win.height < 16
  ) {
    return false;
  }
  const margin = 48;
  const rx2 = rect.x + rect.width;
  const ry2 = rect.y + rect.height;
  const wx1 = win.x - margin;
  const wy1 = win.y - margin;
  const wx2 = win.x + win.width + margin;
  const wy2 = win.y + win.height + margin;
  return rect.x < wx2 && rx2 > wx1 && rect.y < wy2 && ry2 > wy1;
}

/**
 * Resolves a verified target rectangle strictly from real explicit `targetRect` or verified
 * window geometry. NEVER invents hardcoded `(120, 120 + 40*i)` screen coordinates.
 */
export function resolveVerifiedTargetRect(
  win: CoachWindowTarget | null,
  customRaw: CoachBounds | null | undefined,
): { rect: CoachBounds | null; verified: boolean } {
  const custom = validateCoachBounds(customRaw);
  if (custom) {
    const ok = verifyCoachTargetRect(custom, win);
    return ok ? { rect: custom, verified: true } : { rect: null, verified: false };
  }
  if (win && validateCoachBounds(win)) {
    const padX = Math.min(16, Math.max(4, Math.round(win.width * 0.03)));
    const padY = Math.min(16, Math.max(4, Math.round(win.height * 0.04)));
    const rect = validateCoachBounds({
      x: win.x + padX,
      y: win.y + padY,
      width: Math.max(32, win.width - padX * 2),
      height: Math.max(32, Math.min(win.height - padY * 2, Math.round(win.height * 0.28))),
    });
    return { rect, verified: rect !== null };
  }
  return { rect: null, verified: false };
}

const PASSWORD_ELEMENT_RE =
  /\b(?:password|passphrase|pin|secret|otp|token|credential)\b|password[-_\s]?text|axsecuretextfield/i;

export function isPasswordOrSecureCoachElement(
  el: Pick<CoachAccessibilityElement, "name" | "role" | "subrole" | "password"> | null | undefined,
): boolean {
  if (!el) return false;
  if (el.password === true) return true;
  return (
    PASSWORD_ELEMENT_RE.test(el.role ?? "") ||
    PASSWORD_ELEMENT_RE.test(el.subrole ?? "") ||
    PASSWORD_ELEMENT_RE.test(el.name ?? "")
  );
}

export function tokenizeQuery(raw: string): string[] {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(/\s+/)
    .filter(
      (tok) =>
        tok.length >= 2 &&
        !["the", "and", "for", "with", "click", "step", "open"].includes(tok),
    );
}

export function scoreAccessibilityElement(
  el: CoachAccessibilityElement,
  queryTokens: readonly string[],
  selectorHint?: string,
): number {
  const name = (el.name ?? "").toLowerCase();
  const role = (el.role ?? "").toLowerCase();
  const sel = (el.selector ?? "").toLowerCase();
  let score = 0;
  if (selectorHint) {
    const cleanSel = selectorHint.toLowerCase().replace(/^#/, "");
    if (sel && (sel === selectorHint.toLowerCase() || sel.includes(cleanSel))) score += 60;
    if (name && name.includes(cleanSel)) score += 35;
  }
  for (const tok of queryTokens) {
    if (name === tok) score += 45;
    else if (name.includes(tok)) score += 20;
    else if (role.includes(tok)) score += 8;
  }
  if (el.bounds && validateCoachBounds(el.bounds)) score += 5;
  return score;
}

/**
 * Practice only: an element may carry the ring only when a NAME says so. A role match or
 * the bounds bonus in `scoreAccessibilityElement` never qualifies it.
 */
export function practiceNameMatches(
  el: CoachAccessibilityElement,
  control: string | undefined,
  titleTokens: readonly string[],
): boolean {
  const name = (el.name ?? "").toLowerCase();
  if (control) {
    const want = control.trim().toLowerCase();
    if (!want) return false;
    const sel = (el.selector ?? "").toLowerCase();
    return name.includes(want) || (sel !== "" && sel.includes(want));
  }
  return name !== "" && titleTokens.some((tok) => name.includes(tok));
}

export function windowGeometryChanged(
  prev: CoachWindowTarget | null,
  next: CoachWindowTarget | null,
): boolean {
  if (!prev || !next) return false;
  return (
    prev.x !== next.x ||
    prev.y !== next.y ||
    prev.width !== next.width ||
    prev.height !== next.height
  );
}
