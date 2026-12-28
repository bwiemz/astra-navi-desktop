/**
 * How a tool's own report begins when the thing it tried did not happen. One list for the
 * action log, the shared tool loop and the check of what she says she did, so that a tool
 * which answers "No reminder has the id 7" counts as failed for all three.
 */
export const TOOL_REPORTED_FAILURE_PATTERN = String.raw`(?:That failed(?::| at step \d+ of \d+)|Stopped before it finished\b|Not saved\b|Not run\b|Exit code \S+ \(failed\)|It was stopped after running too long|No open window matches|That window is gone|That window (?:or site )?is excluded by your privacy exclusion rules|Nothing was (?:set|added|removed|listed|closed|changed|copied|pressed|clicked|typed|filled in|sent|scrolled|heard|moved|resumed|pinned|planned|read|looked at|done)|Nothing is watched|That one can't be moved|That time could not be understood|No player is open|No running mission|Nothing running has the id|No (?:memory|reminder|mission) has the id|No installed application matches|There is nothing unused|There is no phone paired|No phone is (?:paired|in reach)|No machine is called|No other machines have been added|No control matches|Several controls match|This program does not describe)`;

const FAILED_RE = new RegExp(
  String.raw`^(?:${TOOL_REPORTED_FAILURE_PATTERN}|Error:|Failed to\b|Could not\b|Permission denied\b|Exit code [1-9]|Loop guard halted\b|Schema validation rejected\b)`,
  "i",
);
/** How a connector says it in data: `{"ok":false,"error":"ratelimited"}`. */
const FAILED_IN_DATA_RE = /^\{[^{}]*"(?:ok|success)"\s*:\s*false\b/;
/** What stands above a connector's own answer (`mcpTools.ts`). */
const CONNECTOR_HEADER_RE = /^\[MCP [^\]\n]*\]\n/;

export function withoutConnectorHeader(resultText: string): string {
  return resultText.trim().replace(CONNECTOR_HEADER_RE, "").trimStart();
}

/**
 * True when a tool's answer says that what it was called for did not happen. Whoever asks whether
 * a call failed asks here: whether it may be tried again, and what may be said of it.
 */
export function isFailedToolResult(resultText: string): boolean {
  const answer = withoutConnectorHeader(resultText);
  return FAILED_RE.test(answer) || FAILED_IN_DATA_RE.test(answer);
}

/** True for a no of the user's, and for a rule that held the call back. */
export function isDeclinedOrRefusedToolResult(resultText: string): boolean {
  return /^(?:The user said no\b|Not done(?:[.:]|,\s+and\s+not\b)|Refused\b|Closed-world resolver rejected\b)/i.test(
    resultText.trim(),
  );
}

export function isDeclinedOrFailedToolResult(resultText: string): boolean {
  return isDeclinedOrRefusedToolResult(resultText) || isFailedToolResult(resultText);
}

/**
 * A failure that says there was nothing (left) to act on, as against a refusal or a breakdown: no
 * music to pause, a mission that had ended. What he wanted gone or off is so already.
 */
export const NOTHING_TO_ACT_ON_RE =
  /\bno (?:[\w-]+ ){0,3}(?:has the id|is (?:open|running|playing|set)|found|matches|playing|running|device|adapter|controller|player)s?\b|\bnothing (?:is |was )?(?:to |running|playing|open|unused)|\balready\b(?! passed)|\bit had\b|(?<!command )\bnot (?:found|running|loaded|playing|paused|active|connected|open)\b|\bno (?:such|default)\b(?! file)|\b(?:does not|doesn't) exist\b/i;
