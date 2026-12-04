import { describe, expect, it } from "vitest";
import { DataRoutingPolicy } from "../src/core/dataRoutingPolicy.ts";
import { ExclusionPolicy, SECRET_SAMPLE_PATHS } from "../src/core/exclusionPolicy.ts";
import {
  CANONICAL_BANKING_DOMAINS,
  CANONICAL_BANKING_WINDOW_TITLE_PATTERNS,
  CANONICAL_PRIVATE_APP_NAME_WORDS,
  CANONICAL_PRIVATE_APPS,
  CANONICAL_PRIVATE_WINDOW_TITLE_PATTERNS,
  isBankingUrl,
  isBankingWindowTitle,
  isPrivateAppName,
  isPrivateWindowTitle,
} from "../src/core/privacyDefaults.ts";
import { isPrivate } from "../src/core/watch.ts";

/**
 * The private-app, private-window and banking lists live in `privacyDefaults.ts`. Every
 * consumer must decide as the canonical predicates do, for every entry of every list:
 * a consumer with a list of its own, or one that forgets a predicate, fails here.
 */

const HOME = "/home/tester";

function policies(): { exclusion: ExclusionPolicy; routing: DataRoutingPolicy } {
  return {
    exclusion: new ExclusionPolicy({ home: HOME, workspace: `${HOME}/work`, dataDir: "/tmp/x" }),
    routing: new DataRoutingPolicy({ home: HOME, workspace: `${HOME}/work` }),
  };
}

function routedLocal(
  routing: DataRoutingPolicy,
  input: { apps?: string[]; titles?: string[]; urls?: string[]; paths?: string[] },
): boolean {
  const decision = routing.evaluate({
    ...input,
    targetProvider: "openai",
    targetLocality: "remote-internet",
  });
  return decision.mode === "local-only" && !decision.allowed;
}

const APP_SAMPLES: readonly string[] = [
  ...CANONICAL_PRIVATE_APPS,
  ...CANONICAL_PRIVATE_APPS.map((app) => `org.example.${app.toUpperCase()}`),
  ...CANONICAL_PRIVATE_APP_NAME_WORDS.map((word) => `com.example.${word}`),
  ...CANONICAL_PRIVATE_APP_NAME_WORDS.map(
    (word) => `My${word.charAt(0).toUpperCase()}${word.slice(1)}`,
  ),
  // Not private.
  "org.kde.kate",
  "firefox",
  "zookeeper",
  "Embankment Planner",
  "bookkeeper-tools",
];

const PRIVATE_TITLE_SAMPLES: readonly string[] = CANONICAL_PRIVATE_WINDOW_TITLE_PATTERNS.map(
  (pattern) => `News — ${pattern} — Browser`,
);
const BANKING_TITLE_SAMPLES: readonly string[] = CANONICAL_BANKING_WINDOW_TITLE_PATTERNS.map(
  (pattern) => `${pattern.toUpperCase()} - Accounts — Mozilla Firefox`,
);
const ORDINARY_TITLES: readonly string[] = [
  "notes.txt — Kate",
  "Plan a picnic by the river bank",
  "Chase the bug in the parser",
  "Discover weekly — Spotify",
];

describe("privacy lists: every consumer decides as privacyDefaults does", () => {
  it.each(APP_SAMPLES)("program %j", (app) => {
    const { exclusion, routing } = policies();
    const expected = isPrivateAppName(app);
    expect({
      watch: isPrivate({ app, title: "Window" }, []),
      exclusion: exclusion.isExcluded({ app }),
      routing: routedLocal(routing, { apps: [app] }),
    }).toEqual({ watch: expected, exclusion: expected, routing: expected });
  });

  it("calls the listed programs private and the others not", () => {
    expect(CANONICAL_PRIVATE_APPS.every((app) => isPrivateAppName(app))).toBe(true);
    expect(["org.kde.kate", "zookeeper", "Embankment Planner"].some(isPrivateAppName)).toBe(false);
    expect(isPrivateAppName("Passwords")).toBe(true);
    expect(isPrivateAppName("Keychain Access")).toBe(true);
    expect(isPrivateAppName("Keeper Password Manager")).toBe(true);
  });

  it.each([...PRIVATE_TITLE_SAMPLES, ...BANKING_TITLE_SAMPLES])("private title %j", (title) => {
    const { exclusion, routing } = policies();
    expect(isPrivateWindowTitle(title) || isBankingWindowTitle(title)).toBe(true);
    expect({
      watch: isPrivate({ app: "firefox", title }, []),
      exclusion: exclusion.isExcluded({ title }),
      routing: routedLocal(routing, { titles: [title] }),
    }).toEqual({ watch: true, exclusion: true, routing: true });
  });

  it.each(ORDINARY_TITLES)("ordinary title %j", (title) => {
    const { exclusion, routing } = policies();
    expect(isPrivateWindowTitle(title) || isBankingWindowTitle(title)).toBe(false);
    expect({
      watch: isPrivate({ app: "firefox", title }, []),
      exclusion: exclusion.isExcluded({ title }),
      routing: routedLocal(routing, { titles: [title] }),
    }).toEqual({ watch: false, exclusion: false, routing: false });
  });

  it.each(CANONICAL_BANKING_DOMAINS)("banking site %s", (domain) => {
    const { exclusion, routing } = policies();
    const url = `https://www.${domain}/login`;
    expect(isBankingUrl(url)).toBe(true);
    expect({
      exclusion: exclusion.isExcluded({ url }),
      routing: routedLocal(routing, { urls: [url] }),
    }).toEqual({ exclusion: true, routing: true });
  });

  it.each(SECRET_SAMPLE_PATHS)("secret file %s, which globs are checked against", (path) => {
    const { exclusion, routing } = policies();
    expect({
      exclusion: exclusion.isExcluded({ path }),
      routing: routedLocal(routing, { paths: [path] }),
    }).toEqual({ exclusion: true, routing: true });
  });
});
