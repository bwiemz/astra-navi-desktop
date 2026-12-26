/** One exclusion rule in a line, as Settings and the command line show it. */

export interface ExclusionRuleNames {
  id: string;
  apps: readonly string[];
  urls: readonly string[];
  paths: readonly string[];
  titles?: readonly string[] | undefined;
  reason?: string | undefined;
  locked: boolean;
}

/** The built-in list of banks holds hundreds of sites: enough of it to know the rule by. */
const SHOWN_OF_BUILT_IN = 20;

function firstFew(urls: readonly string[]): string {
  const shown = urls.slice(0, SHOWN_OF_BUILT_IN).join(", ");
  const more = urls.length - SHOWN_OF_BUILT_IN;
  return more > 0 ? `${shown} and ${more} more` : shown;
}

export function summarizeExclusionRule(rule: ExclusionRuleNames): string {
  const parts = [
    ...(rule.apps.length > 0 ? [`apps: ${rule.apps.join(", ")}`] : []),
    ...(rule.urls.length > 0
      ? [`urls: ${rule.locked ? firstFew(rule.urls) : rule.urls.join(", ")}`]
      : []),
    ...(rule.paths.length > 0 ? [`paths: ${rule.paths.join(", ")}`] : []),
    ...(rule.titles && rule.titles.length > 0 ? [`window titles: ${rule.titles.join(", ")}`] : []),
  ];
  return `${parts.join(" · ") || rule.id}${rule.reason ? ` (${rule.reason})` : ""}`;
}
