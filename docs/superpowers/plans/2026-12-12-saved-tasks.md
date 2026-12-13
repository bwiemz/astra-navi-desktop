# Saved Tasks Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** After a multi-step task Brandon confirms, Astra saves it as a reusable workflow (rules, with blanks), and later runs it in one step — showing what changing steps would affect and waiting for one OK.

**Architecture:** New focused modules (`savedTasks.ts`, `savedTaskJournal.ts`, `savedTaskPreview.ts`, `savedTaskTools.ts`, `savedTaskRun.ts`) built on the existing `WorkflowRecorder` / `WorkflowRunner`; `brain.ts` only calls them. Approval always comes from `host.ask`; pre-approval reuses the runner's content-bound step keys.

**Tech Stack:** TypeScript (Node 24 type stripping, `.ts` import suffixes), zod, vitest, node-llama-cpp chat functions (`defineChatSessionFunction`).

**Spec:** `docs/superpowers/specs/2026-12-12-saved-tasks-design.md` (approved by Brandon 2026-12-12). Read it before any task.

## Global Constraints

- Work only in `/home/brandon/Projects/AI Chan/.claude/worktrees/saved-tasks` on `feat/saved-tasks` (based on `origin/next`). `node_modules` is a symlink to the primary checkout's; never `npm install` here.
- Never edit `src/core/sharedToolLoop.ts` (owned by the self-repair part 2 plan / avatar agreement) or `src/daemon/runtime.ts` (5,491 / 5,500-line cap; this plan needs no change there).
- Local only: no hosted model, network call or account.
- Nothing runs a changing step without his OK. Every approval is `host.ask({..., rememberable: false})`. Pre-approval only through content-bound keys (`workflowStepApprovalKey`); no new bypass of the permission gate.
- Exactly one new tool name: `save_task` (`TOOLS.saveTask`).
- Own-machine tools (outside text from these may be saved): `run_command`, `find_files`, `read_file`, `batch_organize`, `remote`.
- Numbers from the spec: offer needs ≥ 3 successful calls since his last new request, ≥ 1 of them changing; journal cap 200; ≤ 60 steps; ≤ 24 blanks; command strings ≤ 400 chars (refused, never cut); summary shows the first 20 lines of a preview; local size totals stat at most 20,000 paths.
- Blank values must match `SAVED_TASK_PARAM_PATTERN` = `^[^'"\`$;&|<>\\\r\n]{1,200}$`, and every `{{blank}}` inside a `run_command`/`remote` command must be written `'{{blank}}'`.
- Code style: match neighbours (plain-language doc comments saying why, `.ts` suffix imports, zod schemas, no `any`). `npm run typecheck`, `npm run lint` and `npx prettier --check <changed files>` clean before each commit.
- Commit messages say why, and end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Before editing a file another session might touch, check `/home/brandon/Projects/AI Chan/.claude/coordination/BOARD.md`.

## Review Focus

1. A blank value carrying shell syntax (`x'; rm -rf ~`) at re-run must be refused before anything runs — test in Task 5.
2. Folder names with spaces, quotes or non-ASCII in a saved `find`/`rm` must give a preview that selects exactly the same files — test in Task 4.
3. A preview that lists 100,000 files must still produce a bounded prompt quickly, with the count right — test in Task 4.
4. A re-run asked for while nobody can answer (away, phone unreachable, `nobodyToAsk`) must run nothing — test in Task 6.
5. A Japanese or Chinese conversation must get the save offer in that language, not English — test in Task 7.

---

### Task 1: Runner groundwork — preview an unsaved spec, approve by keys, remove a workflow

**Files:**
- Modify: `src/core/workflowRunner.ts` (`preview` ~L3486; `buildApproveStepForIds` closure ~L5073; RPC table ~L5517-5622; the runtime ref built at ~L5253)
- Modify: `src/core/agentQueueCore.ts:1175` (`WorkspaceWorkflowRuntimeRef.workflows`)
- Test: `tests/savedTaskRunnerGroundwork.test.ts`

**Interfaces:**
- Produces:
  - `WorkflowRunner.previewSpec(spec: WorkflowSpec, params?: Readonly<Record<string, unknown>>, options?: Pick<ExecuteWorkflowOptions, "policyContext">): Promise<{ workflowId: string; version: number; steps: WorkflowStepPreview[] }>` — same result as `preview(id)` but on an in-memory spec, any status. `preview(id)` loads then delegates.
  - `export function approveStepForKeys(keys: readonly string[], fallback: StepApprovalFn): StepApprovalFn` — allows `ctx.approvalKey` in `keys`, otherwise returns `fallback(ctx)`. The daemon closure `buildApproveStepForIds` uses it.
  - `WorkflowRunner.removeWorkflow(workflowId: string): Promise<boolean>` — `recorder.delete(id)`; false for an unknown id.
  - RPC `"workflow.remove"` `{ workflowId }` → `{ removed: boolean }`; `WorkspaceWorkflowRuntimeRef.workflows.removeWorkflow?(id: string): Promise<boolean>` wired at ~L5253.

- [ ] **Step 1: Write the failing tests**

```ts
it("previewSpec on an unsaved spec matches preview of the same spec saved", async () => {
  const spec = await recordTwoStepSpec(recorder); // helper: compileLiveTraceToWorkflow with two run_command steps
  const before = await runner.previewSpec(spec, {});
  await recorder.saveNew(spec);
  const after = await runner.preview(spec.id, {});
  expect(before.steps.map((s) => [s.exactAction, s.decision, s.approvalKey]))
    .toEqual(after.steps.map((s) => [s.exactAction, s.decision, s.approvalKey]));
});
it("approveStepForKeys allows only listed keys and defers the rest", async () => {
  const fallback = vi.fn(async () => false);
  const approve = approveStepForKeys(["0:step-1@abc"], fallback);
  expect(await approve({ approvalKey: "0:step-1@abc" } as never)).toBe(true);
  expect(await approve({ approvalKey: "1:step-2@def" } as never)).toBe(false);
  expect(fallback).toHaveBeenCalledTimes(1);
});
it("removeWorkflow deletes a saved workflow and reports unknown ids", async () => {
  const spec = await recordTwoStepSpec(recorder); await recorder.saveNew(spec);
  expect(await runner.removeWorkflow(spec.id)).toBe(true);
  expect((await recorder.list()).map((w) => w.id)).not.toContain(spec.id);
  expect(await runner.removeWorkflow(spec.id)).toBe(false);
});
```

Use a temp data dir, `new WorkflowRecorder({ dataDir })` (no encrypted store) and `new WorkflowRunner({ recorder, workspaceDir, stepExecutor: fake })`, as `tests/workflows.test.ts` does.

- [ ] **Step 2: Run to verify they fail** — `npx vitest run tests/savedTaskRunnerGroundwork.test.ts` → FAIL (`previewSpec` / `approveStepForKeys` / `removeWorkflow` not defined).
- [ ] **Step 3: Implement** the three members and the RPC + ref method as specified above.
- [ ] **Step 4: Run** the new file plus `npx vitest run tests/workflows.test.ts tests/workflowMcpStepApproval.test.ts tests/workflowCancelMissionControl.test.ts` → all PASS.
- [ ] **Step 5: Commit** — `feat(workflows): preview an unsaved spec, approve by content keys, remove a workflow`.

---

### Task 2: Saved-task marker and which workflows she may offer

**Files:**
- Modify: `src/core/workflowRecorder.ts` (`WorkflowSpecSchema` ~L253)
- Create: `src/core/savedTasks.ts`
- Modify: `src/core/brain.ts` (listing filter ~L1885-1895; tool-building filter ~L4441-4451) — both call `isOfferableWorkflow`
- Test: `tests/savedTaskMarker.test.ts`

**Interfaces:**
- Consumes: `computeWorkflowDigest` (`workflowRecorder.ts:347`), `TOOLS` (`permissions.ts:312`).
- Produces (in `savedTasks.ts`):
  - `WorkflowSpecSchema.savedTask?: { ownMachineOutsideText: boolean; approvedAt: string; approvedDigest: string /* 64 hex */ }` (zod, optional; kept through `save`/`load`).
  - `export type SavedTaskMarker` (the type of that field).
  - `export const SAVED_TASK_PARAM_PATTERN: string` (value in Global Constraints).
  - `export const OWN_MACHINE_TOOLS: ReadonlySet<string>`.
  - `export const FOREIGN_TEXT_TOOLS: ReadonlySet<string>` = `web_search`, `read_web_page`, `research`, `notifications`, `look_at_screen`, `listen_to_pc`, `browser_tab`, `search_connectors`, `summarize_lecture`, `activate_skill`, `clipboard`, `clipboard_quick_action`, `ide_context`, `phone`, `borrow_phone_camera`, `agenda`.
  - `export function withSavedTaskMarker(wf: WorkflowSpec, ownMachineOutsideText: boolean): WorkflowSpec` — requires `wf.ratifiedAt` non-null; sets `approvedAt = wf.ratifiedAt`, `approvedDigest = computeWorkflowDigest(wf)`.
  - `export function isOfferableWorkflow(wf: WorkflowSpec): boolean` — today's rule (`status === "active"`, not `untrusted`, not imported-and-unratified, not `outside_tainted`), except an `outside_tainted` workflow passes when `savedTask?.ownMachineOutsideText === true && wf.ratifiedAt === savedTask.approvedAt && computeWorkflowDigest(wf) === savedTask.approvedDigest`.

- [ ] **Step 1: Write the failing tests**

```ts
it.each([
  ["owner_direct active", base({}), true],
  ["outside_tainted ratified, own-machine marker", tainted({ marker: { own: true } }), true],
  ["outside_tainted ratified, no marker (today)", tainted({}), false],
  ["outside_tainted, marker own=false", tainted({ marker: { own: false } }), false],
  ["marker digest stale after a step edit", editedAfterMarking(tainted({ marker: { own: true } })), false],
  ["ratifiedAt differs from approvedAt", tainted({ marker: { own: true }, ratifiedAt: "2026-01-02T00:00:00.000Z" }), false],
  ["proposed", base({ status: "proposed" }), false],
  ["untrusted", base({ untrusted: true }), false],
])("%s → offerable %s", (_n, wf, expected) => expect(isOfferableWorkflow(wf)).toBe(expected));

it("keeps the marker through save and load", async () => {
  const wf = withSavedTaskMarker(tainted({}), true);
  await recorder.saveNew(wf);
  expect((await recorder.load(wf.id))?.savedTask).toEqual(wf.savedTask);
});

it("offers a marked own-machine task to her as workflow:<slug>, and not an unmarked tainted one", async () => {
  // Brain with workflowRecorder + workflowRunner deps; mock engine records Object.keys(opts.functions)
  // on its first prompt (pattern: tests/actionPreview.test.ts mockEngine).
  expect(offered).toContain(`workflow:${marked.slug}`);
  expect(offered).not.toContain(`workflow:${unmarked.slug}`);
});
```

- [ ] **Step 2: Run** `npx vitest run tests/savedTaskMarker.test.ts` → FAIL.
- [ ] **Step 3: Implement** the schema field, `savedTasks.ts`, and replace both inline filters in `brain.ts` with `isOfferableWorkflow(wf)` (the compiled-skill filter above them is unchanged). Leave `crossDevice.ts:1731` as it is.
- [ ] **Step 4: Run** the new file + `npx vitest run tests/workflows.test.ts tests/workflowResumeTaint.test.ts tests/workflowStepOutsideText.test.ts` → PASS.
- [ ] **Step 5: Commit** — `feat(saved-tasks): a saved task approved in full may be offered even when its outside text came from his own machines`.

---

### Task 3: Task journal — what she did this conversation, in full

**Files:**
- Create: `src/core/savedTaskJournal.ts`
- Modify: `src/core/brain.ts` — a `private readonly savedTasks = new SavedTaskJournal()` field and a public accessor `savedTaskJournal(): SavedTaskJournal`; record in the tool-handler wrapper around `origHandler` (~L2781-2840); `noteUserRequest()` + `noteLatches()` at the start of each non-event turn; `clear()` in `newConversation` (~L1635) and `clearContextTaintWithExcision` (~L1552)
- Test: `tests/savedTaskJournal.test.ts`

**Interfaces:**
- Consumes: `OWN_MACHINE_TOOLS`, `FOREIGN_TEXT_TOOLS` (Task 2); `isReadOnlyCommand` (`shell.ts:992`).
- Produces:

```ts
export type TaintLatch = "outsideText" | "visual" | "audio" | "contextPulse" | "mcp";
export type LatchState = Readonly<Record<TaintLatch, boolean>>;
export interface JournalEntry {
  seq: number; tool: string; args: Readonly<Record<string, unknown>>;
  ok: boolean; asked: boolean; changed: boolean;
  latchesTurnedOn: readonly TaintLatch[]; request: number; at: number;
}
export class SavedTaskJournal {
  constructor(options?: { cap?: number; now?: () => number }); // cap default 200
  noteUserRequest(): void;                 // a new non-event user message began
  noteLatches(state: LatchState): void;    // latches that turned on between calls → "unattributed:<latch>"
  record(input: { tool: string; args: unknown; ok: boolean; asked: boolean; before: LatchState; after: LatchState }): JournalEntry;
  entries(): readonly JournalEntry[];
  sinceLastRequest(): readonly JournalEntry[];
  anyOutsideText(): boolean;               // any latch ever turned on this conversation
  foreignTaintSources(): string[];         // see rule below; [] means saving is allowed
  markOffered(): void; offeredForRequest(): boolean;
  clear(): void;
}
export function callChangedSomething(tool: string, args: Readonly<Record<string, unknown>>): boolean;
export function brainLatchState(b: { readOutsideText: boolean; visualTaint: unknown; audioTaint: boolean; contextPulseTaint: boolean; mcpTaint: boolean }): LatchState;
```

`foreignTaintSources()` returns, deduplicated, in order seen: the tool name of every successful call whose tool is in `FOREIGN_TEXT_TOOLS`, starts with `mcp:`, `plugin:`, `workflow:` or `skill:`, or is any other non-own-machine tool that turned on a latch; plus `unattributed:<latch>` entries from `noteLatches`. `callChangedSomething`: `run_command` → `!isReadOnlyCommand(args.command)`; `remote` → action `write_file`/`send_file`/`restore`, or `run` with a non-read-only command; `write_file`, `operate` → true; `batch_organize` → `args.dryRun === false`; everything else false. `args` is stored as given (no truncation) and never written to disk.

- [ ] **Step 1: Write the failing tests**

```ts
it("keeps full arguments and drops the oldest past the cap", () => {
  const j = new SavedTaskJournal({ cap: 3 });
  const long = "x".repeat(1000);
  for (let i = 0; i < 4; i++) j.record({ tool: "run_command", args: { command: `echo ${i}${long}` }, ok: true, asked: false, before: off, after: off });
  expect(j.entries()).toHaveLength(3);
  expect((j.entries()[2]?.args as { command: string }).command).toHaveLength(1007);
});
it("own-machine output is not foreign; a web read is, even when the latch was already on", () => {
  j.record({ tool: "run_command", args: { command: "find /data -name '*.iso'" }, ok: true, asked: false, before: off, after: on("outsideText") });
  expect(j.foreignTaintSources()).toEqual([]);
  j.record({ tool: "read_web_page", args: { url: "https://x" }, ok: true, asked: false, before: on("outsideText"), after: on("outsideText") });
  expect(j.foreignTaintSources()).toEqual(["read_web_page"]);
});
it("a latch that turned on outside any call is unattributed", () => {
  j.noteLatches(on("audio"));
  expect(j.foreignTaintSources()).toEqual(["unattributed:audio"]);
});
it.each([
  ["run_command", { command: "ls -la" }, false], ["run_command", { command: "rm -rf old" }, true],
  ["remote", { action: "run", machine: "pve", command: "uptime" }, false],
  ["remote", { action: "write_file", machine: "pve", path: "/etc/x" }, true],
  ["batch_organize", { dryRun: true }, false], ["batch_organize", { dryRun: false }, true],
])("callChangedSomething(%s, %o) = %s", (tool, args, want) => expect(callChangedSomething(tool, args)).toBe(want));
it("brain journals each call of a turn in full and forgets on newConversation", async () => {
  // mock engine prompt calls run_command twice; then assert brain.savedTaskJournal().entries().length === 2
  // and that after await brain.newConversation() it is 0.
});
```

- [ ] **Step 2: Run** `npx vitest run tests/savedTaskJournal.test.ts` → FAIL.
- [ ] **Step 3: Implement** the module and the brain hook. In the wrapper, take `brainLatchState(this)` before and after `origHandler`; `ok` and `asked` come from the traced call the wrapper already compares (`lastTraced.outcome === "done"`, `lastTraced.asked`); a call with no traced record counts as `ok: false`.
- [ ] **Step 4: Run** the new file + `npx vitest run tests/visualTaintLatchPaths.test.ts tests/connectorIsolationAndTaint.test.ts tests/ship.test.ts` → PASS.
- [ ] **Step 5: Commit** — `feat(saved-tasks): keep a full, in-memory journal of this conversation's tool calls and where outside text came from`.

---

### Task 4: Derived previews and the summary

**Files:**
- Create: `src/core/savedTaskPreview.ts`
- Test: `tests/savedTaskPreview.test.ts`

**Interfaces:**
- Consumes: `WorkflowStep`, `WorkflowSpec` (recorder), `isReadOnlyCommand`, `callChangedSomething` (Task 3).
- Produces:

```ts
export type DerivedPreview =
  | { kind: "listing"; tool: "run_command" | "remote" | "batch_organize"; args: Record<string, string | number | boolean> }
  | { kind: "none"; reason: string };
export function deriveStepPreview(step: WorkflowStep): DerivedPreview | null; // null: the step changes nothing
export function buildPreviewWorkflow(wf: WorkflowSpec): { spec: WorkflowSpec; previewOf: ReadonlyMap<string, string> }; // in-memory, status "active", steps = listings only; previewOf: preview step id → task step id
export interface ListingSummary { lines: number; firstLines: string[]; totalBytes: number | null }
export function summarizeListing(output: string, options?: { maxLines?: number; localSizes?: boolean; statCap?: number }): Promise<ListingSummary>;
export interface PreviewSummaryItem { stepId: string; exactAction: string; preview: ListingSummary | "none" }
export function formatPreviewSummary(taskName: string, items: readonly PreviewSummaryItem[]): string;
```

Derivation rules (read the command from `args.command` for `run_command`, and for `remote` with `action: "run"`; the preview keeps `machine`, and `why` becomes `"Preview: " + why`):
- **find:** a single simple command (no unquoted `;`, `|`, `&`, `>`, `<`, `$(`, backtick or newline) starting with `find `, whose last token is `-delete`, with exactly one `-delete` and none of `-exec`, `-execdir`, `-ok`, `-okdir`, `-fprint`, `-fprint0`, `-fprintf`, `-fls`, `-printf`, `-ls` → the same text with the final `-delete` replaced by `-print` (every other byte unchanged).
- **rm:** `rm` followed only by flags from `-r -R -f -rf -fr -Rf -fR --` and ≥ 1 path → `du -sb -- ` + the path text exactly as written.
- **batch_organize** with `dryRun: false` → same args with `dryRun: true`.
- Any other step where `callChangedSomething` is true → `{ kind: "none", reason }`. A derived command that fails `isReadOnlyCommand` → `none` (self-check).
- `{{blank}}` placeholders pass through unchanged (derivation works on the template).

`summarizeListing`: `lines` = non-empty lines; `firstLines` = first `maxLines` (default 20), each clipped to 200 chars; `totalBytes` = sum when every line matches `/^\d+\t/` (du); else, when `localSizes`, the sum of `lstat` sizes of each line's path (never follow links; skip errors; `null` past `statCap`, default 20,000); else `null`. `formatPreviewSummary` lists every changing step's exact action, its count and size when known, or "no preview possible"; wording is the implementer's.

- [ ] **Step 1: Write the failing tests**

```ts
it("turns find … -delete into the same find … -print", () => {
  expect(deriveStepPreview(cmd("find '/data/My Files' -type f -name '*.tmp' -mtime +30 -delete")))
    .toEqual({ kind: "listing", tool: "run_command", args: { command: "find '/data/My Files' -type f -name '*.tmp' -mtime +30 -print" } });
});
it.each([
  "find /x -name '*.log' -exec rm {} \\;", "find /x -delete -print", "find /x -name a -delete; rm y",
  "find /x -printf '%p' -delete",
])("refuses to guess a preview for %s", (c) => expect(deriveStepPreview(cmd(c))?.kind).toBe("none"));
it("rm of explicit paths becomes du -sb of the same paths", () => {
  expect(deriveStepPreview(cmd("rm -rf /data/old '/data/a b' *.part"))).toEqual(
    { kind: "listing", tool: "run_command", args: { command: "du -sb -- /data/old '/data/a b' *.part" } });
});
it("remote find on a machine keeps the machine", () => {
  expect(deriveStepPreview(remote("pve", "find /var/lib/vz/dump -name '*.zst' -mtime +14 -delete", "old backups")))
    .toEqual({ kind: "listing", tool: "remote", args: { action: "run", machine: "pve", command: "find /var/lib/vz/dump -name '*.zst' -mtime +14 -print", why: "Preview: old backups" } });
});
it("qm stop has no preview; ls changes nothing", () => {
  expect(deriveStepPreview(remote("pve", "qm stop 104", "stop VM"))?.kind).toBe("none");
  expect(deriveStepPreview(cmd("ls -la /data"))).toBeNull();
});
it("keeps a non-ASCII root byte-identical", () => {
  expect(deriveStepPreview(cmd("find '/data/写真 2024' -name '*.heic' -delete"))).toMatchObject({ args: { command: "find '/data/写真 2024' -name '*.heic' -print" } });
});
it("keeps a '{{folder}}' blank in place", () => {
  expect(deriveStepPreview(cmd("find '{{folder}}' -name '*.iso' -delete"))).toMatchObject({ args: { command: "find '{{folder}}' -name '*.iso' -print" } });
});
it("every derived listing is read-only by the shell's own rule", () => { /* loop over the listings above: isReadOnlyCommand(...) === true */ });
it("sums du output", async () => {
  expect(await summarizeListing("100\t/a\n250\t/b\n")).toEqual({ lines: 2, firstLines: ["100\t/a", "250\t/b"], totalBytes: 350 });
});
it("handles 100,000 lines quickly and boundedly", async () => {
  const out = Array.from({ length: 100_000 }, (_, i) => `/data/f${i}`).join("\n");
  const t = Date.now(); const s = await summarizeListing(out, { localSizes: true });
  expect([s.lines, s.firstLines.length, s.totalBytes]).toEqual([100_000, 20, null]);
  expect(Date.now() - t).toBeLessThan(1000);
});
it("stats local paths for a total, skipping missing ones and links", async () => { /* temp files of known size + a missing path + a symlink */ });
```

- [ ] **Step 2: Run** `npx vitest run tests/savedTaskPreview.test.ts` → FAIL.
- [ ] **Step 3: Implement** `savedTaskPreview.ts`. Tokenise with the shell module's own parser where one fits (`parseSimpleCommandLine`, `shell.ts:254`); otherwise a quote-aware scan. Never re-quote: build the preview by replacing the final token's text in the original string.
- [ ] **Step 4: Run** → PASS; also `npx vitest run tests/cmdLineReadOnly.test.ts`.
- [ ] **Step 5: Commit** — `feat(saved-tasks): derive read-only previews from the command that deletes, and summarise them`.

---

### Task 5: The `save_task` tool

**Files:**
- Create: `src/core/savedTaskTools.ts`
- Modify: `src/core/permissions.ts:312` (`saveTask: "save_task"`); `src/core/toolRouter.ts` (entry next to `[TOOLS.remote]`); `src/core/brain.ts` `createSkillAndWorkflowTools` (~L4320) merges `createSaveTaskTool(...)` when a recorder and an active runner exist
- Test: `tests/savedTaskSave.test.ts`

**Interfaces:**
- Consumes: Tasks 1-4 (`previewSpec`, `removeWorkflow`, `withSavedTaskMarker`, `SAVED_TASK_PARAM_PATTERN`, `SavedTaskJournal`, `deriveStepPreview`, `buildPreviewWorkflow`, `summarizeListing`, `formatPreviewSummary`); `recorder.compileLiveTraceToWorkflow` (`workflowRecorder.ts:1040`), `recorder.saveNew`, `runner.ratifyWorkflow` (~L4359), `withoutSecrets`.
- Produces:

```ts
export interface SaveTaskDraft {
  name: string; description: string;
  params?: { name: string; type: "string" | "number" | "boolean"; description: string; example?: string }[];
  steps: { tool: string; args: Record<string, string | number | boolean> }[];
}
export function checkSaveDraft(draft: SaveTaskDraft, journal: SavedTaskJournal, existingNames: readonly string[]):
  { ok: true } | { ok: false; reason: string };
export interface SaveTaskToolDeps {
  journal: () => SavedTaskJournal; recorder: WorkflowRecorder; runner: WorkflowRunner;
  policyContext: () => PolicyContext; now?: () => Date;
}
export function createSaveTaskTool(host: ToolHost, deps: SaveTaskToolDeps): ChatSessionModelFunctions; // { [TOOLS.saveTask]: ... }
```

`checkSaveDraft` refuses, each with its own plain reason, in this order: `journal.foreignTaintSources()` non-empty (reason starts `this conversation read text from outside your own machines (<sources>), so it can't be saved here. Do it again in a fresh conversation and save it then.`); a name already saved (case-insensitive); name not 1-120 chars or description over 400; 0 or > 60 steps; a step tool starting `workflow:`/`skill:`/`mcp:`/`plugin:` or not used with `ok` in `journal.entries()`; a `remote` step whose `machine` was not used with `ok` there; > 24 blanks, a bad blank name, a declared blank never used, or a `{{x}}` not declared; a `{{x}}` in a `run_command`/`remote` command not written `'{{x}}'`; any string over 400 chars or changed by `withoutSecrets`.

Handler, after `checkSaveDraft` passes: `compileLiveTraceToWorkflow({ name, description, mode: "agent_run" }, steps → { tool, args, ok: true, readOutsideText: journal.anyOutsideText() })` (refuse if `recordedSteps !== steps.length`); set `params` (strings get `pattern: SAVED_TASK_PARAM_PATTERN`, all `required: true`) and a matching `paramsSchema`; force `status: "proposed"`, `untrusted: true`, `ratifiedAt: null`; `WorkflowSpecSchema.parse`; `recorder.saveNew`. Then `runner.previewSpec` for exact actions; run the listings that the gate allows (`approveStep: async () => false`) via `runner.execute(buildPreviewWorkflow(...).spec, {}, …)`; one `host.ask({ title: \`Save "${name}" as a task?\`, detail: <every exact action, the blanks, the preview result or "nothing matches now (expected right after doing it)", and, when outside text was read, "It read output from: <own machines>">, note: null, sensitive: false, rememberable: false, risk: "modify" })`. No → `runner.removeWorkflow(id)`, return `Not saved: the user said no.` Yes → `runner.ratifyWorkflow(id)` → `withSavedTaskMarker(updated, updated.provenanceClass === "outside_tainted")` → `recorder.save` → return `Saved "<name>". Next time, ask for it and I'll run it, showing what it would change first.` Router entry words: `save (?:that|this|it)(?: as)?|remember how|next time just|one step` (EN/JA/ZH sayings like the neighbours).

- [ ] **Step 1: Write the failing tests** (a fake `ToolHost` object with `ask` scripted; journal pre-filled through `record`)

```ts
it("saves on yes, keeps where it came from, and becomes offerable", async () => {
  const out = await call(saveTool, draftCleanDrives()); // one step: find '{{folder}}' -name '*.tmp' -delete; blank: folder
  expect(out).toMatch(/^Saved "Clean drives"/);
  const wf = (await recorder.list()).find((w) => w.name === "Clean drives")!;
  expect([wf.status, wf.provenanceClass, wf.savedTask?.ownMachineOutsideText, isOfferableWorkflow(wf)])
    .toEqual(["active", "outside_tainted", true, true]);
  expect(ask.mock.calls[0]?.[0]).toMatchObject({ rememberable: false });
  expect(ask.mock.calls[0]?.[0].detail).toContain("-delete");
});
it("saves nothing on no", async () => { ask.mockResolvedValueOnce(false); /* … */ expect(await recorder.list()).toEqual([]); });
it.each([
  ["foreign source", withWebRead(), /fresh conversation/],
  ["tool never used", draftWith({ tool: "write_file" }), /write_file/],
  ["machine never used", draftRemote("nas"), /nas/],
  ["unquoted blank", draftCmd("find {{folder}} -delete"), /'\{\{folder\}\}'/],
  ["undeclared blank", draftCmd("find '{{x}}' -delete", { params: [] }), /x/],
  ["61 steps", draftSteps(61), /60/],
  ["401-char command", draftCmd("echo " + "a".repeat(396)), /400/],
  ["secret in a command", draftCmd("curl -H 'Authorization: Bearer sk-abc123…' …"), /secret/i],
  ["duplicate name", draftNamed("Clean drives", { existing: ["clean drives"] }), /already/],
])("refuses: %s", async (_n, setup, reason) => { expect(await setup()).toMatch(reason); });
it("refuses a blank value that carries shell syntax at run time", async () => {
  // after saving draftCleanDrives(): runner.preview(wf.id, { folder: "x'; rm -rf ~" }) rejects
  await expect(runner.preview(wf.id, { folder: "x'; rm -rf ~" })).rejects.toThrow();
});
```

- [ ] **Step 2: Run** `npx vitest run tests/savedTaskSave.test.ts` → FAIL.
- [ ] **Step 3: Implement** `savedTaskTools.ts`, the `TOOLS` name, the router entry and the brain merge.
- [ ] **Step 4: Run** the new file, then every suite that walks all tool names: `npx vitest run tests/toolRouter.test.ts tests/followThrough.test.ts tests/localOnlyResultTools.test.ts tests/p40HardeningBrainRouter.test.ts tests/p4BrainSurge.test.ts tests/p5DirectHandsMissions.test.ts tests/p5IntegrationWiring.test.ts tests/ship.test.ts tests/toolSequenceGuardEveryTool.test.ts` → PASS (add `save_task` wherever those tests expect each tool to be listed, with the same treatment as `remember`).
- [ ] **Step 5: Commit** — `feat(saved-tasks): save_task turns a confirmed task into a saved workflow, only on his yes`.

---

### Task 6: Running a saved task — look first, one OK, re-check

**Files:**
- Create: `src/core/savedTaskRun.ts`
- Modify: `src/core/brain.ts` `workflow:<slug>` handler (~L4460-4490): when `wf.savedTask` is set, call `runSavedTask` instead of `activeRunner.execute`
- Test: `tests/savedTaskRun.test.ts`

**Interfaces:**
- Consumes: `previewSpec`, `approveStepForKeys` (Task 1); `deriveStepPreview`, `buildPreviewWorkflow`, `summarizeListing`, `formatPreviewSummary` (Task 4).
- Produces:

```ts
export interface SavedTaskFailure { workflowId: string; stepId: string | null; reason: string; at: string }
export interface RunSavedTaskDeps {
  runner: WorkflowRunner; ask: ToolHost["ask"]; fallbackApprove: StepApprovalFn;
  policyContext: () => PolicyContext; onOutsideText: () => void; onVisualTaint?: ExecuteWorkflowOptions["onVisualTaint"];
  onFailure?: (failure: SavedTaskFailure) => void; dryRun?: boolean; localSizes?: boolean; now?: () => Date;
}
export type SavedTaskRunResult = { ran: true; result: WorkflowExecutionResult } | { ran: false; reason: string };
export async function runSavedTask(wf: WorkflowSpec, params: Readonly<Record<string, unknown>>, deps: RunSavedTaskDeps): Promise<SavedTaskRunResult>;
```

Flow (spec §4): `previewSpec(wf, params)`; if no step decides `ask` → `execute` as today. Else build the preview workflow; `previewSpec` it; listings deciding `ask` plus read-only task steps deciding `ask` go into **one** `ask` ("Let Astra look first?", detail = their exact actions); no → `{ ran: false }` with nothing run. Run the listings (`approveStep: approveStepForKeys(lookKeys, async () => false)`), summarise (`localSizes` default true, only for `run_command` listings), one `ask` with `formatPreviewSummary`; no → `{ ran: false }`. Yes → re-run the same listings; if any `lines` grew, loop back to the summary prompt with the new figures. Then `execute(wf.id, params, { approveStep: approveStepForKeys(taskKeys, deps.fallbackApprove), … })` where `taskKeys` are the approval keys of the steps he saw. A failed result calls `onFailure` with the first failing step. The brain returns `JSON.stringify(result)` as today, or `Not run: <reason>` for `ran: false`.

- [ ] **Step 1: Write the failing tests** (real `WorkflowRunner` + fake `stepExecutor` that records invocations and returns scripted output; scripted `ask`; arrange `policyContext` so a local listing in the temp workspace is allowed and `remote run` asks, as `tests/workflowMcpStepApproval.test.ts` arranges approvals)

```ts
it("runs a read-only task with no prompt", async () => { expect(asks).toHaveLength(0); expect(ran).toEqual(["df -h"]); });
it("shows one summary for a local cleanup and deletes only after yes", async () => {
  listing.mockReturnValue("/w/a.tmp\n/w/b.tmp\n/w/c.tmp\n");
  ask.mockResolvedValueOnce(false);
  expect((await runSavedTask(wf, {}, deps)).ran).toBe(false);
  expect(ran.some((c) => c.includes("-delete"))).toBe(false);
  ask.mockResolvedValueOnce(true);
  await runSavedTask(wf, {}, deps);
  expect(asks.at(-1)?.detail).toMatch(/3 /);
  expect(ran.filter((c) => c.includes("-delete"))).toHaveLength(1);
  expect(asks).toHaveLength(2); // one summary per run, no per-step prompt after yes
});
it("asks to look first on a server, and runs nothing at all on no", async () => { /* first ask is the look prompt; on false, ran === [] */ });
it("asks again when the listing grew between preview and run", async () => { /* listing 3 lines then 5; second summary prompt; no → no delete */ });
it("asks per step when a step's content differs from what was approved", async () => { /* fallbackApprove called */ });
it("shows 'no preview possible' and the exact command for qm stop", async () => { /* summary detail contains 'qm stop 104' */ });
it("runs nothing when nobody can answer", async () => { ask.mockResolvedValue(false); /* host with nobodyToAsk */ expect(ran).toEqual([]); });
it("reports a failed step to onFailure", async () => { /* executor fails step-2 → onFailure({ stepId: "step-2", … }) */ });
```

- [ ] **Step 2: Run** `npx vitest run tests/savedTaskRun.test.ts` → FAIL.
- [ ] **Step 3: Implement** `savedTaskRun.ts` and the brain branch (`fallbackApprove` = the handler's existing `makeApproveStep(wf.name)`; `onFailure` is an optional brain dep `onSavedTaskFailure?: (f: SavedTaskFailure) => void`, left unwired in the daemon for part 2).
- [ ] **Step 4: Run** the new file + `npx vitest run tests/workflows.test.ts tests/workflowStepActionLog.test.ts` → PASS.
- [ ] **Step 5: Commit** — `feat(saved-tasks): re-run a saved task with a look-first prompt, one OK, and a re-check before deleting`.

---

### Task 7: Offering to save, in her words

**Files:**
- Modify: `src/core/savedTasks.ts` (offer rule and lines); `src/core/brain.ts` (post-reply, before `finishReply()`; next turn's offered tools)
- Test: `tests/savedTaskOffer.test.ts`

**Interfaces:**
- Consumes: `SavedTaskJournal` (Task 3), `TOOLS.saveTask` (Task 5).
- Produces:
  - `export function shouldOfferSave(journal: SavedTaskJournal): boolean` — `!journal.offeredForRequest()`, ≥ 3 entries in `sinceLastRequest()` with `ok`, ≥ 1 of them `changed`, none whose tool is `save_task` or starts `workflow:`/`skill:`, and `foreignTaintSources()` empty.
  - `export const SAVE_OFFER_LINES: Readonly<Record<"en" | "ja" | "zh", string>>` — en: `Did I get that right? If so, I can save it so next time it's one step.`; ja: `これで合っていましたか？よければ保存して、次からはワンステップでできるようにします。`; zh: `我做得对吗？如果对，我可以把它保存下来，下次一步就能完成。`
  - `export function saveOfferLine(language: string): string` — by the conversation language code (`src/core/languages.ts`), English fallback.
  - Brain: when `shouldOfferSave` holds on a real, unaborted turn with no correction queued, emit `{ type: "text", delta: "\n\n" + line }` before `finishReply()`, append it to `this.replyText`, `journal.markOffered()`, and set a flag that adds `save_task` to the next turn's offered tools regardless of routing.

- [ ] **Step 1: Write the failing tests**

```ts
it.each([
  ["two calls", calls(["rm -rf a", "ls"]), false],
  ["three reads", calls(["ls", "df -h", "du -sh x"]), false],
  ["three with one change", calls(["ls", "find /d -name '*.tmp' -delete", "df -h"]), true],
  ["a saved-task run", calls(["ls", "rm a", "workflow:clean"]), false],
  ["foreign source", withWebRead(calls(["ls", "rm a", "df"])), false],
])("%s → offer %s", (_n, j, want) => expect(shouldOfferSave(j)).toBe(want));
it("offers once per request", () => { const j = calls(["ls", "rm a", "df"]); j.markOffered(); expect(shouldOfferSave(j)).toBe(false); });
it("ends her reply with the offer and offers save_task next turn", async () => {
  // mock engine turn 1 calls run_command 3× (one rm); turn 2 records offered function names
  expect(textDeltas.join("")).toMatch(/so next time it's one step\.$/);
  expect(turn2Offered).toContain("save_task");
});
it("offers in Japanese in a Japanese conversation", () => expect(saveOfferLine("ja")).toBe(SAVE_OFFER_LINES.ja));
it("still catches 'Saved it!' with no save_task call", async () => {
  // claims check: user "yes, save it" → reply "Saved it, Captain." with no tool → a caution/correction is raised
});
```

- [ ] **Step 2: Run** `npx vitest run tests/savedTaskOffer.test.ts` → FAIL.
- [ ] **Step 3: Implement.** If the last test fails, extend `claims.ts` the way its neighbours do (add `save` → `save_task` to the request verbs it accepts), and add the example to `tests/ship.test.ts`.
- [ ] **Step 4: Run** the new file + `npx vitest run tests/ship.test.ts tests/followThrough.test.ts tests/noticesBrain.test.ts` → PASS.
- [ ] **Step 5: Commit** — `feat(saved-tasks): offer once, in her words, to save a multi-step task that changed something`.

---

### Task 8: Removing a saved task from Mission Control and the CLI

**Files:**
- Modify: `src/main/missionControlIpc.ts` (~L785, `workflow:` actions: add `remove`); `src/renderer/src/mission-control/workflows.ts` (handler `onRemove?(id)` and a Remove button on every row); `src/renderer/src/mission-control/missions.ts:280` (`onRemove: (id) => dispatchMultiplex(id, "workflow:remove")`); `src/cli/index.ts` (~L2553, `astra workflow remove <workflowId>` → `workflow.remove`)
- Test: `tests/savedTaskRemove.test.ts`

**Interfaces:**
- Consumes: RPC `workflow.remove` and `workflows.removeWorkflow?` (Task 1).
- Produces: `workflow:remove` action → `{ ok: true, message: "Removed workflow <id>." }` or `{ ok: false, message: "No workflow <id>." }`; the CLI prints the RPC result and exits 0 / 1.

- [ ] **Step 1: Write the failing tests** — the IPC action with a fake runtime ref (`removeWorkflow` resolves true / false) returns the two messages; the CLI subcommand with a stubbed `invokeWorkflow` calls `workflow.remove` with `{ workflowId }` and exits 0 / 1 (follow `tests/workflowCancelMissionControl.test.ts` for both); the Mission Control row renders a Remove button that calls `onRemove(id)` (happy-dom, as the same file tests Ratify).
- [ ] **Step 2: Run** `npx vitest run tests/savedTaskRemove.test.ts` → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the new file + `npx vitest run tests/workflowCancelMissionControl.test.ts tests/missionControlM4.test.ts` → PASS.
- [ ] **Step 5: Commit** — `feat(workflows): remove a saved task from Mission Control or the CLI`.

---

### Task 9: Whole-branch checks, docs and live runs

**Files:**
- Modify: `CHANGELOG.md` (`[Unreleased]` › Added: one entry), `README.md` (generated counts only)

- [ ] **Step 1: Prompt size** — run `npm run prompt-size` on this branch and on `origin/next` (`git stash`-free: use a detached scratch worktree of `origin/next` with the same node_modules symlink, removed after). Record both totals and the `save_task` cost for the PR description.
- [ ] **Step 2: Docs** — CHANGELOG entry (what he can do now, one paragraph); `node scripts/check-doc-counts.mjs --write`, then `node scripts/check-doc-counts.mjs` → passes.
- [ ] **Step 3: Full suite** — `npm run typecheck && npm run lint && npx vitest run` → all green (`tests/p1SoulMemory.test.ts:1023` "Luna" fails ~1 in 4,000 runs by chance; rerun that file alone if it is the only failure). `npx vitest run -c vitest.e2e.config.ts` → green (r1-runtime test 2 is a known flake being fixed by another session).
- [ ] **Step 4: Live, standard brain (9B), multi-turn** — in a scratch folder under the session scratchpad: plant `.tmp`, `.part`, `.iso` files and files to keep; ask her to clean it by rules (let her ask questions); confirm; accept the offer; approve the save prompt. Plant new junk; in different words ask her to clean it again; check the summary's count and size match what was planted, approve, and verify junk gone and kept files intact. Record the replies.
- [ ] **Step 5: Live, small brain (4B)** — repeat Step 4 once; a failed save must end in a plain "couldn't save" with nothing saved.
- [ ] **Step 6: Live, server** — against the runner VM used for her SSH tests (see memory `reference-ssh-test-on-runner-vm`): a multi-step job with a blank (a service name) plus a cleanup of old files in a scratch dir there; save; re-run with another blank value; see the look-first prompt, then the summary.
- [ ] **Step 7: Outside-text rule live** — in one conversation do a web search, then the cleanup; asking to save must give the fresh-conversation reason.
- [ ] **Step 8: Commit** — `docs: saved tasks in the changelog; refresh README counts`.
