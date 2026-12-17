export const MAX_RELEASE_NOTES_CHARS: number;
export const DEFAULT_REPO: string;

export interface ChangelogSection {
  label: string;
  heading: string;
  body: string;
  raw: string;
}

export interface ExtractReleaseNotesOptions {
  changelogText: string;
  tag?: string;
  repo?: string;
  maxChars?: number;
}

export interface ExtractReleaseNotesResult {
  notes: string;
  matchedSection: string | null;
  truncated: boolean;
}

export function normalizeTagVersion(tag: string): string;
export function parseChangelogSections(changelogText: string): ChangelogSection[];
export function extractReleaseNotes(
  options: ExtractReleaseNotesOptions,
): ExtractReleaseNotesResult;
