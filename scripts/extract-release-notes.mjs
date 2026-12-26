#!/usr/bin/env node
/**
 * Extracts per-version release notes from CHANGELOG.md for GitHub Releases.
 *
 * GitHub's Releases API rejects release bodies longer than 125,000 characters
 * (HTTP 422). Passing the entire CHANGELOG.md fails once the history grows past
 * that limit. This helper extracts only the matching `## [<version>]` section
 * (stripping any leading `v` from `--tag`), appends a link to the full
 * CHANGELOG.md at that tag, and hard-caps the output at <= 120,000 chars.
 *
 * A tag whose section is missing or empty is an error: notes of another version
 * would tell people the wrong thing. Only without a tag is the latest non-empty
 * release section used.
 *
 * Usage:
 *   node scripts/extract-release-notes.mjs --tag v1.0.0-beta.3 --out release-notes.md
 *   node scripts/extract-release-notes.mjs --tag v1.0.0-beta.3 --changelog CHANGELOG.md --repo bwiemz/astra-navi-desktop --out release-notes.md
 */

import console from "node:console";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

export const MAX_RELEASE_NOTES_CHARS = 120_000;
export const DEFAULT_REPO = "bwiemz/astra-navi-desktop";

const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const SECTION_HEADING_RE = /^## \[([^\]]+)\](.*)$/gm;

/**
 * Normalizes a release tag or changelog heading label by stripping a single leading `v`/`V`.
 * @param {string} tag
 * @returns {string}
 */
export function normalizeTagVersion(tag) {
  return String(tag ?? "")
    .trim()
    .replace(/^[vV](?=\d)/, "");
}

/**
 * Splits a Keep-a-Changelog file into `## [<label>]` sections.
 * @param {string} changelogText
 * @returns {Array<{ label: string; heading: string; body: string; raw: string }>}
 */
export function parseChangelogSections(changelogText) {
  const normalized = String(changelogText ?? "").replace(/\r\n?/g, "\n");
  const matches = [...normalized.matchAll(SECTION_HEADING_RE)];
  const sections = [];
  for (let i = 0; i < matches.length; i += 1) {
    const current = matches[i];
    const start = current.index ?? 0;
    const end = i + 1 < matches.length ? (matches[i + 1].index ?? normalized.length) : normalized.length;
    const raw = normalized.slice(start, end).trim();
    const newlineIdx = raw.indexOf("\n");
    const heading = newlineIdx === -1 ? raw : raw.slice(0, newlineIdx).trim();
    const body = newlineIdx === -1 ? "" : raw.slice(newlineIdx + 1).trim();
    sections.push({
      label: (current[1] ?? "").trim(),
      heading,
      body,
      raw,
    });
  }
  return sections;
}

/**
 * Removes a dangling UTF-16 high surrogate at the end of a sliced string.
 * @param {string} text
 * @returns {string}
 */
function stripTrailingDanglingSurrogate(text) {
  if (text.length === 0) return text;
  const lastCode = text.charCodeAt(text.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return text.slice(0, -1);
  }
  return text;
}

/**
 * True when a section says something: headings alone do not count.
 * @param {{ body: string }} section
 * @returns {boolean}
 */
function hasNotes(section) {
  return section.body.split("\n").some((line) => line.trim() !== "" && !/^#{1,6}\s/.test(line.trim()));
}

/**
 * Extracts bounded release notes for `tag` from `changelogText`. Throws when a tag is given
 * and the changelog has no section for it, or an empty one.
 * @param {{
 *   changelogText: string;
 *   tag?: string;
 *   repo?: string;
 *   maxChars?: number;
 * }} options
 * @returns {{ notes: string; matchedSection: string | null; truncated: boolean }}
 */
export function extractReleaseNotes({
  changelogText,
  tag = "",
  repo = DEFAULT_REPO,
  maxChars = MAX_RELEASE_NOTES_CHARS,
}) {
  const effectiveMax = Number.isFinite(maxChars) && maxChars >= 1 ? Math.floor(maxChars) : MAX_RELEASE_NOTES_CHARS;
  const normalized = String(changelogText ?? "").replace(/\r\n?/g, "\n");
  const cleanTag = String(tag ?? "").trim();
  const targetVersion = normalizeTagVersion(cleanTag).toLowerCase();
  const cleanRepo = String(repo ?? "").trim();

  const sections = parseChangelogSections(normalized);
  let chosen;
  if (targetVersion.length > 0) {
    chosen =
      sections.find(
        (section) => normalizeTagVersion(section.label).toLowerCase() === targetVersion,
      ) ?? null;
    if (!chosen || !hasNotes(chosen)) {
      const version = normalizeTagVersion(cleanTag);
      throw new Error(
        `the changelog has ${chosen ? "an empty" : "no"} "## [${version}]" section for ${cleanTag}. ` +
          `Put the notes of this release there (rename "## [Unreleased]" if they are in it), then tag again.`,
      );
    }
  } else {
    chosen =
      sections.find(
        (section) =>
          section.label.toLowerCase() !== "unreleased" && section.body.length > 0,
      ) ??
      sections.find((section) => section.label.toLowerCase() !== "unreleased") ??
      sections.find((section) => section.body.length > 0) ??
      sections[0] ??
      null;
  }

  const baseText = (chosen ? chosen.raw : normalized.trim()).trim();

  let changelogRef = "CHANGELOG.md";
  if (REPO_SLUG_RE.test(cleanRepo)) {
    const refPart = cleanTag.length > 0 ? encodeURIComponent(cleanTag) : "main";
    changelogRef = `[CHANGELOG.md](https://github.com/${cleanRepo}/blob/${refPart}/CHANGELOG.md)`;
  }
  const footer = `\n\n---\nFull changelog: ${changelogRef}\n`;

  const candidate = baseText.length > 0 ? `${baseText}${footer}` : footer.trimStart();
  if (candidate.length <= effectiveMax) {
    return {
      notes: candidate,
      matchedSection: chosen ? chosen.label : null,
      truncated: false,
    };
  }

  const truncationNotice =
    "\n\n...(truncated to stay within GitHub's release body size limit; see full changelog below)";
  const suffix = `${truncationNotice}${footer}`;
  if (suffix.length >= effectiveMax) {
    return {
      notes: stripTrailingDanglingSurrogate(candidate.slice(0, effectiveMax)),
      matchedSection: chosen ? chosen.label : null,
      truncated: true,
    };
  }

  const budget = effectiveMax - suffix.length;
  let head = stripTrailingDanglingSurrogate(baseText.slice(0, budget));
  const lastNewline = head.lastIndexOf("\n");
  if (lastNewline >= Math.floor(budget * 0.5)) {
    head = head.slice(0, lastNewline);
  }
  head = head.trimEnd();
  return {
    notes: `${head}${suffix}`,
    matchedSection: chosen ? chosen.label : null,
    truncated: true,
  };
}

/**
 * Parses CLI arguments.
 * @param {string[]} argv
 */
function parseArgs(argv) {
  let tag = process.env.GITHUB_REF_NAME ?? "";
  let changelogPath = "CHANGELOG.md";
  let outPath = "";
  let repo = process.env.GITHUB_REPOSITORY || DEFAULT_REPO;
  let maxChars = MAX_RELEASE_NOTES_CHARS;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === "--tag" && next !== undefined) {
      tag = next;
      i += 1;
    } else if (arg === "--changelog" && next !== undefined) {
      changelogPath = next;
      i += 1;
    } else if (arg === "--out" && next !== undefined) {
      outPath = next;
      i += 1;
    } else if (arg === "--repo" && next !== undefined) {
      repo = next;
      i += 1;
    } else if (arg === "--max-chars" && next !== undefined) {
      const parsed = Number.parseInt(next, 10);
      if (!Number.isFinite(parsed) || parsed < 1) {
        throw new Error(`Invalid --max-chars value: ${next}`);
      }
      maxChars = parsed;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/extract-release-notes.mjs --tag <tag> [--changelog CHANGELOG.md] [--repo owner/repo] [--max-chars 120000] [--out release-notes.md]",
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  return { tag, changelogPath, outPath, repo, maxChars };
}

async function main() {
  const { tag, changelogPath, outPath, repo, maxChars } = parseArgs(process.argv.slice(2));
  const changelogText = await readFile(resolve(changelogPath), "utf8");
  const { notes, matchedSection, truncated } = extractReleaseNotes({
    changelogText,
    tag,
    repo,
    maxChars,
  });

  if (outPath) {
    const resolvedOut = resolve(outPath);
    await mkdir(dirname(resolvedOut), { recursive: true });
    await writeFile(resolvedOut, notes, "utf8");
    console.log(
      `Wrote release notes (${notes.length} chars, section=${matchedSection ?? "fallback"}, truncated=${truncated}) to ${outPath}`,
    );
  } else {
    process.stdout.write(notes);
  }
}

const isMain =
  process.argv[1] !== undefined &&
  resolve(fileURLToPath(import.meta.url)) === resolve(process.argv[1]);

if (isMain) {
  main().catch((error) => {
    console.error(`extract-release-notes failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
