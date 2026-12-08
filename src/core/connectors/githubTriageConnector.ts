import {
  ConnectorSecurityError,
  makeLiveConnectorTaint,
  pinnedHttpsRequest,
  sanitizeUntrustedConnectorText,
  validateConnectorHttpsUrl,
  type ConnectorDnsLookupAllFn,
  type ConnectorHttpsRequestOptions,
  type ConnectorHttpsResponse,
  type LiveConnectorTaintEnvelope,
} from "./connectorTransport.ts";

/**
 * SA-8 Pinned Read-Only `mcp:github` PR/Issue Triage Connector.
 *
 * STRUCTURAL SECURITY INVARIANTS:
 * 1. Strictly READ-ONLY (`GET`-only REST allowlist + read-only `mcp:github` tool allowlist).
 *    Structurally OMITS merge, push, approve, review-submit, issue-close, label-mutate, and
 *    comment-post write endpoints completely!
 * 2. Strictly HTTPS to `https://api.github.com` (SSRF & DNS-rebinding guarded), OR an explicit
 *    user-configured GitHub Enterprise host that MUST supply a full 64-hex DER SHA-256
 *    `pinnedCertSha256` verified pre-transmit on `secureConnect`.
 * 3. Every fetched PR, diff patch, review comment, issue, and structured local triage summary
 *    is marked `readOutsideText: true`, `localOnly: true`, `sourceKind: "imported"`,
 *    `provenanceClass: "outside_tainted"`, `tainted: true`, `outside: true` — permanently
 *    excluded from Dreaming 2.0 promotion.
 */

export const GITHUB_TRIAGE_CONNECTOR_KIND = "github_triage" as const;
export const DEFAULT_GITHUB_API_BASE_URL = "https://api.github.com";

export const GITHUB_READ_ONLY_MCP_TOOLS: ReadonlySet<string> = new Set([
  "list_pull_requests",
  "get_pull_request",
  "get_pull_request_files",
  "get_pull_request_comments",
  "get_pull_request_reviews",
  "list_issues",
  "get_issue",
  "list_issue_comments",
]);

const GITHUB_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const READ_ONLY_GITHUB_PATH_PATTERNS: readonly RegExp[] = [
  /^(?:\/api\/v3)?\/repos\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/pulls$/,
  /^(?:\/api\/v3)?\/repos\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/pulls\/\d+$/,
  /^(?:\/api\/v3)?\/repos\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/pulls\/\d+\/(?:files|comments|reviews)$/,
  /^(?:\/api\/v3)?\/repos\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/issues$/,
  /^(?:\/api\/v3)?\/repos\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/issues\/\d+$/,
  /^(?:\/api\/v3)?\/repos\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/issues\/\d+\/comments$/,
];

export interface GitHubTriageConnectorConfig {
  /** Base HTTPS API URL (defaults to `https://api.github.com`). Custom hosts REQUIRE `pinnedCertSha256`. */
  apiBaseUrl?: string;
  /** Sealed write-only GitHub Personal Access Token (`ghp_...` / `github_pat_...`). Never logged or echoed. */
  token?: string;
  /** Required (64-hex DER SHA-256) for any non-`api.github.com` custom GitHub Enterprise host. */
  pinnedCertSha256?: string;
  /** Must be `true` together with `pinnedCertSha256` for private-LAN GitHub Enterprise hosts. */
  allowPrivateLanPinned?: boolean;
  caCertPem?: string;
  timeoutMs?: number;
  maxResponseBytes?: number;
  lookupAll?: ConnectorDnsLookupAllFn;
  /** Optional injectable HTTPS requester for unit tests (always runs full SSRF + read-only guard first). */
  httpsImpl?: (opts: ConnectorHttpsRequestOptions) => Promise<ConnectorHttpsResponse>;
}

export interface GitHubPullRequestRecord extends LiveConnectorTaintEnvelope {
  number: number;
  title: string;
  state: string;
  draft: boolean;
  author: string;
  labels: string[];
  body: string;
  headRef: string;
  baseRef: string;
  createdAt: string | null;
  updatedAt: string | null;
  htmlUrl: string;
}

export interface GitHubDiffFileRecord extends LiveConnectorTaintEnvelope {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  patch: string;
}

export interface GitHubReviewCommentRecord extends LiveConnectorTaintEnvelope {
  id: number;
  author: string;
  path: string;
  line: number | null;
  body: string;
  createdAt: string | null;
}

export interface GitHubReviewRecord extends LiveConnectorTaintEnvelope {
  id: number;
  author: string;
  state: string;
  body: string;
  submittedAt: string | null;
}

export interface GitHubIssueRecord extends LiveConnectorTaintEnvelope {
  number: number;
  title: string;
  state: string;
  author: string;
  labels: string[];
  body: string;
  commentsCount: number;
  createdAt: string | null;
  updatedAt: string | null;
  htmlUrl: string;
}

export interface GitHubIssueCommentRecord extends LiveConnectorTaintEnvelope {
  id: number;
  author: string;
  body: string;
  createdAt: string | null;
}

export interface GitHubPullRequestInspection extends LiveConnectorTaintEnvelope {
  pullRequest: GitHubPullRequestRecord;
  files: GitHubDiffFileRecord[];
  reviewComments: GitHubReviewCommentRecord[];
  reviews: GitHubReviewRecord[];
  triageSummary: GitHubLocalTriageSummary;
}

export interface GitHubIssueInspection extends LiveConnectorTaintEnvelope {
  issue: GitHubIssueRecord;
  comments: GitHubIssueCommentRecord[];
  triageSummary: GitHubLocalTriageSummary;
}

export interface GitHubLocalTriageSummary extends LiveConnectorTaintEnvelope {
  itemType: "pull_request" | "issue";
  number: number;
  title: string;
  priority: "high" | "medium" | "low";
  category: "security" | "bug" | "feature" | "docs" | "chore" | "review";
  riskFlags: string[];
  stats: {
    filesChanged?: number;
    additions?: number;
    deletions?: number;
    reviewCommentsCount?: number;
    changesRequestedCount?: number;
    commentsCount?: number;
  };
  summaryText: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertSlug(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || !GITHUB_SLUG_RE.test(trimmed)) {
    throw new ConnectorSecurityError("INVALID_URL", `Invalid GitHub ${label} "${trimmed.slice(0, 64)}".`);
  }
  return trimmed;
}

function assertPositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 10_000_000) {
    throw new ConnectorSecurityError("INVALID_URL", `Invalid GitHub ${label} number: ${value}.`);
  }
  return value;
}

/**
 * Enforces strictly read-only `mcp:github.<tool>` tool names (canonical dot-separated MCP prefix
 * per Astra MCP invariants, or bare tool name). Rejects merge, push, approve, review-submit,
 * issue-close, comment-post, and any unknown or non-`github` tool.
 */
export function assertReadOnlyGitHubMcpTool(rawToolName: string): string {
  const normalized = rawToolName
    .trim()
    .toLowerCase()
    .replace(/^mcp:github\./, "");
  if (!GITHUB_READ_ONLY_MCP_TOOLS.has(normalized)) {
    throw new ConnectorSecurityError(
      "WRITE_OPERATION_FORBIDDEN",
      `Refused GitHub MCP tool "${rawToolName}": mcp:github connector is pinned strictly to read-only triage tools.`,
    );
  }
  return normalized;
}

/**
 * Enforces strictly `GET`-only requests against the allowlisted read-only GitHub REST paths.
 * Refuses `POST`, `PUT`, `PATCH`, `DELETE`, and mutating endpoints such as `/merge` or `/git/`.
 */
function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end -= 1;
  return end === value.length ? value : value.slice(0, end);
}

export function assertReadOnlyGitHubRequest(method: string, pathname: string): void {
  const upper = method.trim().toUpperCase();
  if (upper !== "GET") {
    throw new ConnectorSecurityError(
      "WRITE_OPERATION_FORBIDDEN",
      `Refused mutating GitHub HTTP method "${upper}": GitHubTriageConnector is strictly read-only (GET only).`,
    );
  }
  const cleanPath = stripTrailingSlashes(pathname);
  if (cleanPath.includes("..") || cleanPath.includes("\\")) {
    throw new ConnectorSecurityError("INVALID_URL", "Refused path traversal in GitHub API path.");
  }
  if (!READ_ONLY_GITHUB_PATH_PATTERNS.some((re) => re.test(cleanPath))) {
    throw new ConnectorSecurityError(
      "WRITE_OPERATION_FORBIDDEN",
      `Refused non-allowlisted GitHub endpoint "${cleanPath}": only read-only PR/issue triage endpoints are permitted.`,
    );
  }
}

function parseLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string") {
      const clean = sanitizeUntrustedConnectorText(item, 64);
      if (clean) out.push(clean);
    } else if (isRecord(item) && typeof item["name"] === "string") {
      const clean = sanitizeUntrustedConnectorText(item["name"], 64);
      if (clean) out.push(clean);
    }
  }
  return out.slice(0, 32);
}

function extractLogin(raw: unknown): string {
  if (isRecord(raw) && typeof raw["login"] === "string") {
    return sanitizeUntrustedConnectorText(raw["login"], 80);
  }
  return "unknown";
}

function toPullRequestRecord(raw: Record<string, unknown>): GitHubPullRequestRecord {
  const head = isRecord(raw["head"]) ? raw["head"] : {};
  const base = isRecord(raw["base"]) ? raw["base"] : {};
  return {
    ...makeLiveConnectorTaint(GITHUB_TRIAGE_CONNECTOR_KIND),
    number: typeof raw["number"] === "number" ? raw["number"] : 0,
    title: sanitizeUntrustedConnectorText(typeof raw["title"] === "string" ? raw["title"] : "", 300),
    state: typeof raw["state"] === "string" ? raw["state"] : "unknown",
    draft: raw["draft"] === true,
    author: extractLogin(raw["user"]),
    labels: parseLabels(raw["labels"]),
    body: sanitizeUntrustedConnectorText(typeof raw["body"] === "string" ? raw["body"] : "", 4_000),
    headRef: sanitizeUntrustedConnectorText(typeof head["ref"] === "string" ? head["ref"] : "", 120),
    baseRef: sanitizeUntrustedConnectorText(typeof base["ref"] === "string" ? base["ref"] : "", 120),
    createdAt: typeof raw["created_at"] === "string" ? raw["created_at"] : null,
    updatedAt: typeof raw["updated_at"] === "string" ? raw["updated_at"] : null,
    htmlUrl: typeof raw["html_url"] === "string" ? sanitizeUntrustedConnectorText(raw["html_url"], 300) : "",
  };
}

function toDiffFileRecord(raw: Record<string, unknown>): GitHubDiffFileRecord {
  return {
    ...makeLiveConnectorTaint(GITHUB_TRIAGE_CONNECTOR_KIND),
    filename: sanitizeUntrustedConnectorText(typeof raw["filename"] === "string" ? raw["filename"] : "", 300),
    status: typeof raw["status"] === "string" ? raw["status"] : "modified",
    additions: typeof raw["additions"] === "number" ? raw["additions"] : 0,
    deletions: typeof raw["deletions"] === "number" ? raw["deletions"] : 0,
    changes: typeof raw["changes"] === "number" ? raw["changes"] : 0,
    patch: sanitizeUntrustedConnectorText(typeof raw["patch"] === "string" ? raw["patch"] : "", 4_000),
  };
}

function toReviewCommentRecord(raw: Record<string, unknown>): GitHubReviewCommentRecord {
  const line =
    typeof raw["line"] === "number"
      ? raw["line"]
      : typeof raw["original_line"] === "number"
        ? raw["original_line"]
        : null;
  return {
    ...makeLiveConnectorTaint(GITHUB_TRIAGE_CONNECTOR_KIND),
    id: typeof raw["id"] === "number" ? raw["id"] : 0,
    author: extractLogin(raw["user"]),
    path: sanitizeUntrustedConnectorText(typeof raw["path"] === "string" ? raw["path"] : "", 300),
    line,
    body: sanitizeUntrustedConnectorText(typeof raw["body"] === "string" ? raw["body"] : "", 2_000),
    createdAt: typeof raw["created_at"] === "string" ? raw["created_at"] : null,
  };
}

function toReviewRecord(raw: Record<string, unknown>): GitHubReviewRecord {
  return {
    ...makeLiveConnectorTaint(GITHUB_TRIAGE_CONNECTOR_KIND),
    id: typeof raw["id"] === "number" ? raw["id"] : 0,
    author: extractLogin(raw["user"]),
    state: typeof raw["state"] === "string" ? raw["state"] : "COMMENTED",
    body: sanitizeUntrustedConnectorText(typeof raw["body"] === "string" ? raw["body"] : "", 2_000),
    submittedAt: typeof raw["submitted_at"] === "string" ? raw["submitted_at"] : null,
  };
}

function toIssueRecord(raw: Record<string, unknown>): GitHubIssueRecord {
  return {
    ...makeLiveConnectorTaint(GITHUB_TRIAGE_CONNECTOR_KIND),
    number: typeof raw["number"] === "number" ? raw["number"] : 0,
    title: sanitizeUntrustedConnectorText(typeof raw["title"] === "string" ? raw["title"] : "", 300),
    state: typeof raw["state"] === "string" ? raw["state"] : "unknown",
    author: extractLogin(raw["user"]),
    labels: parseLabels(raw["labels"]),
    body: sanitizeUntrustedConnectorText(typeof raw["body"] === "string" ? raw["body"] : "", 4_000),
    commentsCount: typeof raw["comments"] === "number" ? raw["comments"] : 0,
    createdAt: typeof raw["created_at"] === "string" ? raw["created_at"] : null,
    updatedAt: typeof raw["updated_at"] === "string" ? raw["updated_at"] : null,
    htmlUrl: typeof raw["html_url"] === "string" ? sanitizeUntrustedConnectorText(raw["html_url"], 300) : "",
  };
}

function toIssueCommentRecord(raw: Record<string, unknown>): GitHubIssueCommentRecord {
  return {
    ...makeLiveConnectorTaint(GITHUB_TRIAGE_CONNECTOR_KIND),
    id: typeof raw["id"] === "number" ? raw["id"] : 0,
    author: extractLogin(raw["user"]),
    body: sanitizeUntrustedConnectorText(typeof raw["body"] === "string" ? raw["body"] : "", 2_000),
    createdAt: typeof raw["created_at"] === "string" ? raw["created_at"] : null,
  };
}

function classifyTriageCategory(
  title: string,
  labels: readonly string[],
): GitHubLocalTriageSummary["category"] {
  const combined = `${title} ${labels.join(" ")}`.toLowerCase();
  if (/\b(?:security|cve|vuln|auth|ssrf|xss|rce|secret|taint)\b/.test(combined)) return "security";
  if (/\b(?:bug|fix|crash|regression|panic|error|broken)\b/.test(combined)) return "bug";
  if (/\b(?:docs|documentation|readme|typo)\b/.test(combined)) return "docs";
  if (/\b(?:feat|feature|enhancement|add)\b/.test(combined)) return "feature";
  if (/\b(?:chore|deps|ci|bump|refactor)\b/.test(combined)) return "chore";
  return "review";
}

/** Deterministically builds a structured local-only PR triage summary (zero cloud LLM calls). */
export function buildPullRequestTriageSummary(
  pr: GitHubPullRequestRecord,
  files: readonly GitHubDiffFileRecord[],
  reviewComments: readonly GitHubReviewCommentRecord[],
  reviews: readonly GitHubReviewRecord[],
): GitHubLocalTriageSummary {
  const additions = files.reduce((sum, f) => sum + f.additions, 0);
  const deletions = files.reduce((sum, f) => sum + f.deletions, 0);
  const changesRequestedCount = reviews.filter((r) => r.state.toUpperCase() === "CHANGES_REQUESTED").length;
  const category = classifyTriageCategory(pr.title, pr.labels);

  const riskFlags: string[] = [];
  if (pr.draft) riskFlags.push("draft");
  if (changesRequestedCount > 0) riskFlags.push("changes_requested");
  if (additions + deletions > 500) riskFlags.push("large_diff");
  if (
    files.some((f) =>
      /(?:auth|secret|security|crypto|permission|policy|workflow|github\/workflows)/i.test(f.filename),
    )
  ) {
    riskFlags.push("touches_security_sensitive_files");
  }

  const priority: GitHubLocalTriageSummary["priority"] =
    category === "security" || riskFlags.includes("touches_security_sensitive_files") || changesRequestedCount > 0
      ? "high"
      : category === "bug" || reviewComments.length > 0
        ? "medium"
        : "low";

  const summaryText = sanitizeUntrustedConnectorText(
    `PR #${pr.number} (${pr.state}${pr.draft ? ", draft" : ""}) "${pr.title}" by ${pr.author}: ` +
      `${files.length} files (+${additions}/-${deletions}), ${reviewComments.length} review comments, ` +
      `category=${category}, priority=${priority}.`,
    600,
  );

  return {
    ...makeLiveConnectorTaint(GITHUB_TRIAGE_CONNECTOR_KIND),
    itemType: "pull_request",
    number: pr.number,
    title: pr.title,
    priority,
    category,
    riskFlags,
    stats: {
      filesChanged: files.length,
      additions,
      deletions,
      reviewCommentsCount: reviewComments.length,
      changesRequestedCount,
    },
    summaryText,
  };
}

/** Deterministically builds a structured local-only issue triage summary (zero cloud LLM calls). */
export function buildIssueTriageSummary(
  issue: GitHubIssueRecord,
  comments: readonly GitHubIssueCommentRecord[],
): GitHubLocalTriageSummary {
  const category = classifyTriageCategory(issue.title, issue.labels);
  const riskFlags: string[] = [];
  if (category === "security") riskFlags.push("security_report");
  if (issue.labels.some((l) => /p0|critical|blocker|urgent/i.test(l))) {
    riskFlags.push("urgent_label");
  }

  const priority: GitHubLocalTriageSummary["priority"] =
    category === "security" || riskFlags.includes("urgent_label")
      ? "high"
      : category === "bug"
        ? "medium"
        : "low";

  const summaryText = sanitizeUntrustedConnectorText(
    `Issue #${issue.number} (${issue.state}) "${issue.title}" by ${issue.author}: ` +
      `${comments.length} comments, category=${category}, priority=${priority}.`,
    600,
  );

  return {
    ...makeLiveConnectorTaint(GITHUB_TRIAGE_CONNECTOR_KIND),
    itemType: "issue",
    number: issue.number,
    title: issue.title,
    priority,
    category,
    riskFlags,
    stats: {
      commentsCount: comments.length,
    },
    summaryText,
  };
}

/**
 * Pinned Read-Only `mcp:github` PR/Issue Triage Connector.
 *
 * Structurally OMITS merge, push, approve, review-submit, issue-close, and comment-post endpoints.
 */
export class GitHubTriageConnector {
  readonly connectorKind = GITHUB_TRIAGE_CONNECTOR_KIND;
  readonly readOnly = true as const;

  private readonly baseUrl: string;
  private readonly isCustomEnterpriseHost: boolean;
  private readonly config: GitHubTriageConnectorConfig;

  constructor(config: GitHubTriageConnectorConfig = {}) {
    const rawBase = stripTrailingSlashes((config.apiBaseUrl ?? DEFAULT_GITHUB_API_BASE_URL).trim());
    let parsed: URL;
    try {
      parsed = new URL(rawBase);
    } catch {
      throw new ConnectorSecurityError("INVALID_URL", "Invalid GitHub API base URL.");
    }
    if (parsed.protocol !== "https:") {
      throw new ConnectorSecurityError(
        "PLAINTEXT_FORBIDDEN",
        `GitHub connector must use https:// (got "${parsed.protocol}").`,
      );
    }
    if (parsed.username !== "" || parsed.password !== "") {
      throw new ConnectorSecurityError(
        "EMBEDDED_CREDENTIALS_FORBIDDEN",
        "GitHub API URL must not embed credentials.",
      );
    }
    const hostname = parsed.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
    this.isCustomEnterpriseHost = hostname !== "api.github.com";
    this.baseUrl = rawBase;
    this.config = config;
  }

  /** Verifies that an MCP tool invocation is strictly on the pinned read-only allowlist. */
  assertMcpToolAllowed(toolName: string): string {
    return assertReadOnlyGitHubMcpTool(toolName);
  }

  /**
   * Executes a strictly read-only `GET` against an allowlisted GitHub triage path.
   * Refuses non-GET verbs, non-allowlisted paths, SSRF/metadata IPs, and unpinned custom hosts.
   */
  async executeReadOnlyGet(
    method: string,
    relativePath: string,
    query: Record<string, string | number | undefined> = {},
  ): Promise<unknown> {
    const normalizedRel = relativePath.startsWith("/") ? relativePath : `/${relativePath}`;
    const baseParsed = new URL(this.baseUrl);
    const basePrefix = stripTrailingSlashes(baseParsed.pathname);
    const fullPath = `${basePrefix}${normalizedRel}`;
    assertReadOnlyGitHubRequest(method, fullPath);

    const url = new URL(`${this.baseUrl}${normalizedRel}`);
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== "") {
        url.searchParams.set(k, String(v));
      }
    }

    // Validate SSRF + HTTPS + mandatory DER SHA-256 pin for custom Enterprise hosts BEFORE any I/O!
    await validateConnectorHttpsUrl(url.toString(), {
      allowPrivateLanPinned: this.config.allowPrivateLanPinned,
      pinnedCertSha256: this.config.pinnedCertSha256,
      requirePin: this.isCustomEnterpriseHost,
      lookupAll: this.config.lookupAll,
    });

    const headers: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "astra-navi-read-only-triage/1.0",
      ...(this.config.token?.trim() ? { Authorization: `Bearer ${this.config.token.trim()}` } : {}),
    };

    const reqOpts: ConnectorHttpsRequestOptions = {
      url: url.toString(),
      method: "GET",
      headers,
      allowPrivateLanPinned: this.config.allowPrivateLanPinned,
      pinnedCertSha256: this.config.pinnedCertSha256,
      requirePin: this.isCustomEnterpriseHost,
      caCertPem: this.config.caCertPem,
      timeoutMs: this.config.timeoutMs,
      maxResponseBytes: this.config.maxResponseBytes,
      lookupAll: this.config.lookupAll,
    };

    const res = this.config.httpsImpl
      ? await this.config.httpsImpl(reqOpts)
      : await pinnedHttpsRequest(reqOpts);

    if (res.statusCode < 200 || res.statusCode >= 300) {
      throw new Error(`GitHub read-only API request failed with HTTP ${res.statusCode}.`);
    }
    return JSON.parse(res.text);
  }

  /** Read-only listing of pull requests for `owner/repo`. */
  async listPullRequests(
    owner: string,
    repo: string,
    options: { state?: "open" | "closed" | "all"; limit?: number } = {},
  ): Promise<GitHubPullRequestRecord[]> {
    const safeOwner = assertSlug(owner, "owner");
    const safeRepo = assertSlug(repo, "repo");
    const perPage = Math.min(50, Math.max(1, options.limit ?? 20));
    const data = await this.executeReadOnlyGet("GET", `/repos/${safeOwner}/${safeRepo}/pulls`, {
      state: options.state ?? "open",
      per_page: perPage,
    });
    if (!Array.isArray(data)) return [];
    return data.filter(isRecord).map(toPullRequestRecord);
  }

  /** Read-only PR inspection (PR metadata + changed files/diffs + review comments + reviews + local triage). */
  async inspectPullRequest(
    owner: string,
    repo: string,
    pullNumber: number,
  ): Promise<GitHubPullRequestInspection> {
    const safeOwner = assertSlug(owner, "owner");
    const safeRepo = assertSlug(repo, "repo");
    const safeNum = assertPositiveInt(pullNumber, "pull_request");
    const [prRaw, filesRaw, commentsRaw, reviewsRaw] = await Promise.all([
      this.executeReadOnlyGet("GET", `/repos/${safeOwner}/${safeRepo}/pulls/${safeNum}`),
      this.executeReadOnlyGet("GET", `/repos/${safeOwner}/${safeRepo}/pulls/${safeNum}/files`, {
        per_page: 50,
      }),
      this.executeReadOnlyGet("GET", `/repos/${safeOwner}/${safeRepo}/pulls/${safeNum}/comments`, {
        per_page: 50,
      }),
      this.executeReadOnlyGet("GET", `/repos/${safeOwner}/${safeRepo}/pulls/${safeNum}/reviews`, {
        per_page: 50,
      }),
    ]);

    const pullRequest = toPullRequestRecord(isRecord(prRaw) ? prRaw : { number: safeNum });
    const files = Array.isArray(filesRaw) ? filesRaw.filter(isRecord).map(toDiffFileRecord) : [];
    const reviewComments = Array.isArray(commentsRaw)
      ? commentsRaw.filter(isRecord).map(toReviewCommentRecord)
      : [];
    const reviews = Array.isArray(reviewsRaw) ? reviewsRaw.filter(isRecord).map(toReviewRecord) : [];
    const triageSummary = buildPullRequestTriageSummary(pullRequest, files, reviewComments, reviews);

    return {
      ...makeLiveConnectorTaint(GITHUB_TRIAGE_CONNECTOR_KIND),
      pullRequest,
      files,
      reviewComments,
      reviews,
      triageSummary,
    };
  }

  /** Read-only listing of issues for `owner/repo` (excluding pull requests). */
  async listIssues(
    owner: string,
    repo: string,
    options: { state?: "open" | "closed" | "all"; limit?: number } = {},
  ): Promise<GitHubIssueRecord[]> {
    const safeOwner = assertSlug(owner, "owner");
    const safeRepo = assertSlug(repo, "repo");
    const perPage = Math.min(50, Math.max(1, options.limit ?? 20));
    const data = await this.executeReadOnlyGet("GET", `/repos/${safeOwner}/${safeRepo}/issues`, {
      state: options.state ?? "open",
      per_page: perPage,
    });
    if (!Array.isArray(data)) return [];
    return data
      .filter((item): item is Record<string, unknown> => isRecord(item) && item["pull_request"] === undefined)
      .map(toIssueRecord);
  }

  /** Read-only issue inspection (issue metadata + comments + structured local triage summary). */
  async inspectIssue(
    owner: string,
    repo: string,
    issueNumber: number,
  ): Promise<GitHubIssueInspection> {
    const safeOwner = assertSlug(owner, "owner");
    const safeRepo = assertSlug(repo, "repo");
    const safeNum = assertPositiveInt(issueNumber, "issue");
    const [issueRaw, commentsRaw] = await Promise.all([
      this.executeReadOnlyGet("GET", `/repos/${safeOwner}/${safeRepo}/issues/${safeNum}`),
      this.executeReadOnlyGet("GET", `/repos/${safeOwner}/${safeRepo}/issues/${safeNum}/comments`, {
        per_page: 50,
      }),
    ]);

    const issue = toIssueRecord(isRecord(issueRaw) ? issueRaw : { number: safeNum });
    const comments = Array.isArray(commentsRaw)
      ? commentsRaw.filter(isRecord).map(toIssueCommentRecord)
      : [];
    const triageSummary = buildIssueTriageSummary(issue, comments);

    return {
      ...makeLiveConnectorTaint(GITHUB_TRIAGE_CONNECTOR_KIND),
      issue,
      comments,
      triageSummary,
    };
  }
}
