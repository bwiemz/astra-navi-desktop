import { basename } from "node:path";

/** Thrown by `judgeToolCall` when a tool call targets a path, URL, or window blocked by `ExclusionPolicy`. */
export class ExclusionBlockedError extends Error {
  readonly code = "EXCLUSION_BLOCKED" as const;
  readonly kind: "path" | "url" | "window";
  readonly target: string;

  constructor(kind: "path" | "url" | "window", target: string, message?: string) {
    const label =
      kind === "path"
        ? `"${basename(target) || target}"`
        : kind === "url"
          ? `"${target.slice(0, 120)}"`
          : `"${target.slice(0, 120)}"`;
    super(message ?? `Refused ${label}: blocked by your privacy exclusion rules.`);
    this.name = "ExclusionBlockedError";
    this.kind = kind;
    this.target = target;
  }
}
