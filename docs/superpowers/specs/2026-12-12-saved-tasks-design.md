# Saved tasks: do it once, confirm it, run it again in one step

Date: 2026-12-12. Branch `feat/saved-tasks` from `origin/next` (61e575a6).
Part 1 of Brandon's "self-improving and self-repairing" request. Parts 2 (system repairs) and
3 (code fixes) get their own designs later.

## Intent

Brandon (2026-12-12): when he asks Astra for a multi-step task — cleaning his hard drives of
files he does not want, or a multi-step job on his Proxmox server — the first time she asks a
lot of questions and works it out step by step. Once she has done it successfully, reported
it, and he has confirmed she did it right, she should turn what she did into a saved script
for that scenario. The next time he asks for the same thing she runs the saved one instead of
working it out again.

Why: she should get better the more she is used, the way a real ship's AI learns the crew's
routines (the Cortana / AI-chan bar in `docs/scorecard.md`). Repeating the question-and-answer
round every time is the opposite.

## What he decided

- **Approach A** (his pick, 2026-12-12): a saved task is a workflow in the format the app
  already has (`WorkflowSpec`, `src/core/workflowRecorder.ts`), run by the existing
  `WorkflowRunner` (`src/core/workflowRunner.ts`), so every step still passes her permission
  checks and can be checked afterwards. Not a raw script file (B) and not the multi-run skill
  compiler (C) — see Approaches.
- **Re-runs that delete or change things show what they would do first and wait for his OK**
  (his answer, 2026-12-12). For example "412 files, 38 GB, in these folders" plus the exact
  commands, then one OK.
- **What is saved is the rules he gave, not a replay of last time.** Deleting last time's
  file list again is useless; "these file types in these folders" is the task.
- **The save itself follows his confirmation** that she did it right.
- **Outside text: own machines only** (his answer to the builder check, 2026-12-12). A saved
  task may be offered to her as something to run when the outside text it read came only from
  his own PC and his own servers (file names, file contents, command output). If the
  conversation also read a web page, plugin/MCP text, notifications, the screen or audio, the
  task is not saved: she says why and suggests doing it again in a fresh conversation.
  Changing steps still show a preview and ask on every run.
- **Server previews: look first, then OK** (his answer, 2026-12-12). When a preview needs his
  OK to run at all (any listing on a server; she may run only a few listed status commands
  there without asking), he gets one prompt to let her look, then the summary with counts and
  a second prompt to do it. Steps with no possible preview (stopping a VM) show the exact
  command, with the one OK.

## Goals

1. After a multi-step task he confirms, she saves it as a named, reusable task in one short
   exchange, with the values that change as blanks (a VM id, a folder) and the rules as steps.
2. When he asks for it again, in his own words, she runs the saved task instead of redoing it.
3. A re-run that would delete or change anything first shows, in one dialog, the exact
   commands and what they would affect, and runs only after one OK. Re-runs that only read
   (disk space, a server's status) run straight through.
4. Saved tasks are visible and removable by him: Mission Control already lists workflows;
   removal is added (§7).
5. Works with every brain size; with the 4B brain a save may fail, and then she says so
   plainly instead of saving something wrong.

## Non-goals (this part)

- Fixing a saved task that breaks later (host renamed, folder moved). That is part 2
  (self-repair); this part leaves a clean hook for it (below).
- Learning from several runs (the skill compiler's job) or offering tasks on a schedule
  (`routines.ts` already offers habits).
- A new settings page. Mission Control and the CLI (`astra workflow list|run|ratify`) are enough.
- Recording before the task (the existing `workflow.recordStart` path stays as it is).

## Anti-goals (would make this a failure even if it works)

- A saved task that runs a deleting or changing step without his OK, or runs something other
  than what the preview showed.
- Her own word "he said yes" making anything permanent. The save and every re-run approval
  come from a real approval prompt (`host.ask`), never from her text.
- Text she read from a web page or a server's output becoming a saved command without his
  seeing it in full first (a saved task is a way for injected text to persist; see
  `project-ship-ai-direction` in memory and the taint rules in `permissions.ts`).
- A bypass of the permission gate. Pre-approval reuses the runner's content-bound step
  approvals (`bindStepApprovals`, `workflowStepApprovalKey`); nothing new skips a check.
- Spoken or typed false claims ("Saved!") with no save. The follow-through check in
  `claims.ts` must keep catching that.

## Constraints

- Local only: no hosted model, no account (`project-local-only-no-accounts`).
- Feature freeze on `main`; this goes to `next` (`project-companion-roadmap-2026-12-11`).
- `src/daemon/runtime.ts` is 5,491 lines against a 5,500 cap on `next`: no more than a line or
  two there; anything bigger is a new module.
- Prompt size: every tool she is offered costs 200-480 tokens of instructions before the
  conversation (`npm run prompt-size`). One new tool is the budget.
- Every tool or persona change is tested on the standard (9B) model with a multi-turn script;
  first turns usually behave and later ones do not (`project-ship-ai-direction`).
- Coordination: the 3D-avatar session will subscribe to a tool-lifecycle event that part 2
  adds to `sharedToolLoop.ts`; this part does not touch that file
  (`.claude/coordination/BOARD.md`).

## How things work today (what this builds on)

- **Recorder** (`workflowRecorder.ts`): `compileLiveTraceToWorkflow(options, traces)` turns a
  list of tool calls into a `WorkflowSpec`, scrubbing secrets (`scrubLiveToolArgs`,
  `withoutSecrets`) and marking the result `outside_tainted` / `status: "proposed"` /
  `untrusted: true` when any call read outside text, came from `mcp:*`, or touched a URL
  (`recordLiveToolCall`, ~L929-1035). Nothing calls `compileLiveTraceToWorkflow` today.
  Steps: `{ id, tool, action?, command? (≤400 chars), args (primitives), preCheck?,
  postCheck?, expectedOutputPattern?, capability }`, at most 60; `params` / `paramsSchema`
  for blanks.
- **Runner** (`workflowRunner.ts`): `preview(id, params)` (~L3486) says for every step exactly
  what it would run (`exactAction`), whether the gate would ask (`decision`), and the
  `approvalKey` that approves that step with that content only. `execute(id, params,
  { approveStep, ... })` runs steps through the daemon's real executor
  (`createDaemonWorkflowStepExecutor`, registered at `runtime.ts:4033`).
  `buildApproveStepForIds(keys)` turns content-bound keys into an `approveStep` that allows
  exactly those. `ratifyWorkflow(id)` (~L4359) makes a proposed workflow active.
- **In chat** (`brain.ts` ~L4441-4490): every active, trusted workflow becomes a
  `workflow:<slug>` tool; its handler calls `runner.execute` and asks per step through
  `host.ask` when the gate says so. Untrusted / proposed workflows are not offered.
- **What she remembers of a task:** `brain.tracedCalls` is reset every reply
  (`brain.ts:2075`) and keeps inputs cut short (`trace.ts:25-37`), so it cannot be replayed.
  The full arguments exist at the live-capture point (`brain.ts` ~L2817, `args: params`).
- **Her tools for these jobs:** `run_command` (local shell), `remote` (`fleetTools.ts`:
  `run` one command on a named machine, `read_file`, `write_file` with backups),
  `find_files`, `batch_organize`.

## Approaches considered

- **A. Save as a workflow in the existing format (chosen).** Reuses the runner, the per-step
  gate, content-bound approvals, postChecks, Mission Control listing, export/import. Cost:
  the recorder and runner are large and strict, so wiring is fiddly; steps are tool calls,
  less readable than a script.
- **B. A real script file per task with a preview switch.** Readable and runnable by hand, but
  the whole task becomes one opaque command to her checks, whether the preview is honest
  depends on the script being right, and small brains write buggy scripts.
- **C. Feed the skill compiler** (`skillCompiler.ts`). It is built to learn from several
  repeated, verified runs before proposing anything; it would not save after the first run
  he confirms, which is what he asked for.

## Design

### 1. Task journal (new, `src/core/savedTaskJournal.ts`)

An in-memory, per-conversation list of her tool calls with **full** arguments: `{ seq, tool,
args, ok, readOutsideText, visualTaint, mcp, at }`. Appended at the same point in `brain.ts`
where live workflow capture happens (~L2817), for every call (not only while recording).
Capped (e.g. last 200 calls); cleared when the conversation is reset; never written to disk.
`workflow:*` / `skill:*` calls are journaled as such (a re-run of a saved task is not
re-saved as a new task). Secrets are scrubbed when a task is saved, by the recorder's
existing scrubbing, and the journal is never shown to anyone as-is.

### 2. Offering to save

When a reply ends a stretch of work with at least 3 successful tool calls since his last new
request, at least one of which changed something (the gate classed it as asking, or it is a
known changing tool action), and none of those calls was itself a saved task, she offers once,
in her voice, at the end of the reply: something like "Did I get that right? If so I can save
it, so next time it's one step." The offer line is added by code (like other notices), not
left to the model, so it is reliable on every brain; the model only has to answer his reply.
He can also ask at any time ("save that as …").

(Builder's call: the exact threshold and how "since his last new request" is detected; keep
it high-precision — an offer after a two-call lookup is noise.)

### 3. Saving: one new tool, `save_task`

Offered by the tool router when he asks to save, or answers yes right after an offer.
Parameters (written by the model from the conversation):

- `name`, `description` (what it does, in his words: used later to recognise "do that again");
- `params`: blanks, each `{ name, type, description, example }` (e.g. `vmid`, `folder`);
- `steps`: the steps as they should run next time — the **rules**, generalised from what she
  did (e.g. one `find … -delete` instead of 400 single deletes), each `{ tool, args }` using
  `{{param}}` for blanks;
- no previews: code derives them (§4a), so the "412 files" figure always comes from the same
  selector as the step that deletes.

The tool's handler (code, not the model) then:

1. **Checks the draft** against the journal and the gate:
   - every step's tool, and for `remote` every machine, was used successfully in this task
     (no new kinds of action appear in a saved task);
   - every derived preview (§4a) is read-only: no outside effect (it may still need his OK to
     run, see §4);
   - blanks are declared and used; at most 60 steps; a string the recorder would cut at 400
     characters or drop in screening (`scrubLiveToolArgs`) is refused, not silently changed;
   - **the outside-text rule**: every outside-text source in the conversation so far is one of
     her own-machine tools (`run_command`, `find_files`, `read_file`, `batch_organize`, `remote`
     on a fleet machine). Any other source (web search/read, `mcp:*`, `plugin:*`, notifications,
     screen, audio, context pulse) refuses the save with a plain reason and the fresh-
     conversation suggestion. The journal records each call's source so this is checkable;
     the conversation-wide latches (`readOutsideText`, `visualTaint`, `audioTaint`,
     `contextPulseTaint`, `mcpTaint`) are consulted too, and any latch the journal cannot
     attribute to an own-machine call refuses the save;
   - the existing recorder screens (`screenWorkflowCheck`, `assertBundleClean`,
     `validateWorkflowPatterns`) pass.
   A failed check returns a plain "That failed: …" naming what is wrong, so she can correct
   the draft or tell him she could not save it.
   (The tool-and-machine check is a sanity bound, not proof: `run_command` and `remote run` can
   run anything. The real safeguard is that he reads every exact command in step 4, and that
   changing steps ask again on every run.)
2. **Builds the workflow** through `compileLiveTraceToWorkflow` (or the recorder's
   `startRecording` / `recordStep` / `stopRecording`), so provenance and taint marking are the
   recorder's own: a task that read outside text is born `proposed` / `untrusted` /
   `outside_tainted` like any other. It is saved as proposed first, because `runner.preview`
   loads from disk; if he says no in step 4 it is deleted.
3. **Runs the derived previews once now** where they need no OK, so he can see what the saved
   rules select today. Right after a cleanup this usually selects nothing; the prompt says so
   ("nothing matches now: that's expected, it was just cleaned").
4. **Asks him in a real approval prompt** (`host.ask`, `rememberable: false`): the name, every
   step's exact action (`runner.preview` `exactAction`), the blanks, the preview result, and —
   when the task read outside text — a line saying so and from where. Only his yes saves.
5. **Saves and ratifies**: `runner.ratifyWorkflow` (his yes in step 4 is the ratification; the
   prompt says it will be offered to her as a task from now on), and marks it a saved task
   whose outside text came from his own machines (§5). `provenanceClass` stays
   `outside_tainted` when it was: the record of where it came from is kept.
6. Returns what was saved; her reply says it in a sentence. If he said no, nothing is saved.

### 4. Re-running with a preview and one OK

The `workflow:<slug>` handler in `brain.ts` (~L4441-4490) changes for saved tasks:

1. `runner.preview(id, params)`: every step's exact action and whether it would ask.
2. If no step would ask (a read-only task), run it as today.
3. Otherwise derive the previews (§4a). Previews the gate allows without asking run at once.
   Previews the gate would ask about (any listing on a server; a local listing outside the
   paths she may read freely) are collected into **one "look first" prompt** showing their
   exact commands; on no, nothing runs at all. Read-only steps of the task itself that would
   ask are batched into the same prompt.
4. Build **one** summary by code: for each changing step its exact command, plus its preview's
   line count, the first lines, and a total size when each line starts with a byte count;
   changing steps with no derivable preview show the exact command only, marked "no preview
   possible". One `host.ask` with that summary. On no: nothing runs; she says it was not run.
5. On yes: **re-run the previews** (those he already let run); if any preview now selects more
   than it did a moment ago,
   stop and ask again with the new summary (nothing deletes what he did not see). Then
   `runner.execute` with `approveStep: buildApproveStepForIds(keys)`, the content-bound keys
   from step 1, so exactly the previewed actions run without further prompts, and anything
   whose rendered content differs is asked about as usual.
6. Her reply reports what ran, from the runner's results (not her own summary).

(The preview mechanism lives in a new module, e.g. `src/core/savedTaskPreview.ts`, so
`brain.ts` only calls it. `buildApproveStepForIds` is a private closure in
`workflowRunner.ts` today; export it rather than copying it.)

### 4a. Derived previews (my call, after the builder check)

Previews are made by code from known forms of changing steps, never written by the model, so
what he is shown counts the same selection that gets deleted:

- `find <roots> <tests> -delete` (local `run_command` or `remote run`) → the same command
  with `-delete` replaced by `-printf '%s\t%p\n'`;
- `rm [-r|-f] <explicit paths>` → `du -sb -- <paths>` (missing paths reported as such);
- `batch_organize`: its own dry-run form if it has one (builder checks), else none.

Any other changing step gets no preview and is shown as its exact command only ("no preview
possible"). The builder may add forms, each with a test proving the preview selects exactly
what the changing form acts on (same roots, same tests, same quoting).

### 5. Saved-task marker and the outside-text filter

A saved task is a normal workflow with `createdBy: "agent"`, plus a marker
(`savedTask: { ownMachineOutsideText: boolean, approvedAt }` in the spec, or equivalent —
builder's call on the shape, covered by the digest) so the handler in §4 knows to use the
preview flow. The derived previews (§4a) are computed when the task runs, not stored, so
`WorkflowStepSchema` needs no new field. (If the builder finds a stored form simpler, it must
still be derived by code and covered by the digest.)

**Filter change (his answer on outside text):** `brain.ts` skips every `outside_tainted`
workflow when listing (~L1889-1895) and building tools (~L4445-4451), ratified or not. Both
places let a workflow through when it is `active`, ratified, carries the saved-task marker
with `ownMachineOutsideText: true`, and its `ratifiedAt` came from the save prompt. Every
other `outside_tainted` workflow stays excluded as today. `crossDevice.ts:1731` keeps
excluding them (other devices are out of scope; my call).

### 6. Hook for part 2 (self-repair)

When a saved task's re-run fails, the handler records the failure (task id, failing step,
the runner's reason) through a small callback, so part 2 can pick it up. This part does not
repair anything.

### 7. Removing a saved task (my call, after the builder check)

Nothing removes a workflow today (`recorder.delete` exists but nothing exposes it). Added: a
`workflow.remove` daemon RPC calling `recorder.delete` (the file is deleted, not revoked:
a saved task holds his folder names and server commands, so "remove" means gone), a Remove
button in Mission Control's workflow list (`src/renderer/src/mission-control/workflows.ts`),
and `astra workflow remove <id>`. Asking her by voice to forget a task is not in this part
(it would need a second tool); it can follow.

## Testing

- Unit: journal (cap, reset, full args, no disk writes); offer rule (fires on a real
  multi-step change, not on lookups, not on saved-task runs, once); `save_task` checks (new
  tool or machine refused, non-read-only preview refused, changing step without preview
  refused, undeclared blank refused, secrets scrubbed, tainted task born untrusted and saved
  only on yes); preview summary (line counts, sizes, `none`); re-run flow (no OK → nothing
  runs; grown preview → asks again; only bound keys pre-approved; changed content asks).
- Existing suites stay green: workflow recorder/runner, follow-through (`tests/ship.test.ts`,
  `tests/followThrough.test.ts`), permissions.
- Live, standard (9B) brain, multi-turn, in a scratch folder: plant junk files of several
  kinds, ask her to clean by rules (with her questions), confirm, save; plant new junk; ask
  "clean it again" in different words; check the preview counts match, OK, files gone, kept
  files untouched. Repeat once with the small (4B) brain to see whether saving fails cleanly.
- Live, server: a multi-step job over `remote` against the runner VM used for her SSH tests
  (`reference-ssh-test-on-runner-vm` in memory), saved and re-run with a blank (e.g. a
  service name), including a server cleanup step to exercise "look first, then OK".
- Outside-text rule: a task done after a web search in the same conversation is refused with
  the fresh-conversation reason; the same task in a fresh conversation saves and is offered.
- Removal: RPC, Mission Control button and CLI each remove a saved task, and it is no longer
  offered.
- `npm run prompt-size` before and after: report the cost of `save_task`.

## Calls I made that Brandon should check

- The offer to save is added by code at the end of her reply, not left to the model.
- Code derives previews from known command forms; other changing steps show the exact command
  only.
- Removing a saved task deletes it (not revoke); no voice "forget that task" yet.
- File contents read from his own disks count as his own machines for the outside-text rule.
- Saved tasks are not offered on other devices (cross-device stays as it is).

## Left to the builder

The exact offer threshold and task-boundary rule; the journal cap; how the saved-task marker
is stored; summary wording and line limits; how the tool router recognises a save request;
whether `batch_organize` steps need their own preview form. Each choice gets a test.

## Known limits to tell Brandon

- A step with no derivable preview (stopping a VM, restarting a service, any command form not
  in §4a) is shown as its exact command only.
- Server cleanups take two prompts (look, then do).
- A task done in a conversation that also read a web page or plugin text cannot be saved
  there; it has to be redone in a fresh conversation.
- The preview and the run are seconds apart; the re-check in §4.5 stops on growth, not on
  every change.
- A saved task that breaks later is not fixed until part 2.
