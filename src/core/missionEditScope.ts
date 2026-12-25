import type { LineSpan } from "./missionLineRefs.ts";

/** The lines an edit is limited to, and those it must leave alone. */
export interface EditLines {
  readonly lineNumber?: number;
  readonly lineRange?: readonly [number, number];
  /** Several separate lines or ranges. */
  readonly lineSpans?: readonly LineSpan[];
  /** Lines the person said not to change. */
  readonly keepLines?: readonly LineSpan[];
}

/** The scope fields for a set of lines: a single line and a single range keep their own fields. */
export function scopeFields(spans: readonly LineSpan[]): EditLines {
  const only = spans.length === 1 ? spans[0] : undefined;
  if (only) return only[0] === only[1] ? { lineNumber: only[0] } : { lineRange: only };
  return spans.length > 1 ? { lineSpans: spans } : {};
}
