import {
  extractClaimMinCardinality,
  extractClaimRecipients,
  extractFileDeleteClaimCounts,
  extractFileReadClaimCounts,
  extractFileWriteClaimCounts,
  extractTestClaimCounts,
} from "./claimEntities.ts";
import {
  ACTION_COMPLETION_CLAIM_RE,
  ACTOR_ADVERBS,
  ACTOR_SUBJECT_PRESENT_RE,
  BARE_PAST_VERB_RE,
  BENIGN_EVERYDAY_BANTER_RE,
  BENIGN_MENTAL_NOTE_RE,
  BUILD_CLAIM_RE,
  BUILD_EXEC_CLAIM_RE,
  BUILD_INHERITED_SUBJECTLESS_RE,
  CLAUSE_LEAD_PREFIX,
  COMMAND_EXEC_CLAIM_RE,
  COMMAND_SUCCESS_CLAIM_RE,
  CONDITIONAL_OR_NEGATED_PASSIVE_PREFIX_RE,
  DEPLOY_CLAIM_RE,
  DEPLOY_INHERITED_BARE_RE,
  DONE_TO_A_PERSON_RE,
  EXISTING_MEMORY_PROVENANCE_RE,
  FILE_DELETE_ACTOR_RE,
  FILE_DELETE_PASSIVE_RE,
  FILE_DELETE_SUBJECTLESS_RE,
  FILE_PATH_TOKEN_PATTERN,
  FILE_READ_ACTOR_RE,
  FILE_READ_COUNT_RE,
  FILE_READ_SUBJECTLESS_RE,
  FILE_WRITE_ACTOR_OBJECT_RE,
  FILE_WRITE_INHERITED_SUBJECTLESS_RE,
  FILE_WRITE_PASSIVE_RE,
  FILE_WRITE_SUBJECTLESS_RE,
  FILE_WRITE_WITH_TARGET_VERB_RE,
  GENERIC_SERVICE_WORDS,
  GIT_COMMIT_CLAIM_RE,
  GIT_COMMIT_INHERITED_BARE_RE,
  GIT_PUSH_CLAIM_RE,
  GIT_PUSH_INHERITED_BARE_RE,
  HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN,
  MESSAGE_SEND_BARE_PRONOUN_RE,
  MESSAGE_SEND_CLAIM_RE,
  MESSAGE_SEND_IDIOM_RE,
  MESSAGE_SEND_INDIRECT_RE,
  MESSAGE_SEND_INHERITED_BARE_PRONOUN_RE,
  MESSAGE_SEND_PRONOUN_TO_RE,
  NON_FILE_WRITING_OBJECTS_RE,
  NOTE_DELETE_CLAIM_RE,
  NOTE_DELETE_INHERITED_SUBJECTLESS_RE,
  NOTE_SAVE_CLAIM_RE,
  PACKAGE_INSTALL_CLAIM_RE,
  PASSIVE_AUX_REQUIRED,
  REMINDER_CLAIM_RE,
  REMINDER_INHERITED_SUBJECTLESS_RE,
  SERVICE_ACTIVE_HEAD_RE,
  SERVICE_BEEN_LEAD_RE,
  SERVICE_LIST_STOP_RE,
  SERVICE_PASSIVE_TAIL_RE,
  SERVICE_UP_IDIOM_TAIL_RE,
  SUBJECT_PREFIX_SIMPLE,
  TEST_EXEC_ACTOR_RE,
  TEST_EXEC_PASSIVE_RE,
  TEST_EXEC_SUBJECTLESS_RE,
  TEST_RUN_CLAIM_RE,
  extractServiceTargetsFromList,
  hasConditionalOrNegatedPassivePrefix,
  hasModalOrSecondPersonPrefix,
  isExistingMemoryProvenanceClause,
  isHonestFailureOrNegation,
  isHypotheticalClause,
  mapClaimServiceVerbToKind,
  matchNotGuardedByPassivePrefix,
  matchNotGuardedByPrefix,
  normalizeTextForTruthChecks,
  straightApostrophes,
} from "./claimPatterns.ts";
import { splitAssertionClauses } from "./clauseSplitter.ts";
import { DEVICE_ACTION_WORDS, DEVICE_WORDS_RE, PUSHED_BACK_RE } from "./deviceActionWords.ts";
import { kindOfState, statesSaidToBeMade } from "./deviceStates.ts";
import {
  extractClaimDirectoryHints,
  extractRawFileTargetsFromText,
  normalizePathTarget,
  normalizeTargetToken,
} from "./receiptTargets.ts";
import type {
  AssertionClause,
  ClaimCountExpectation,
  ExtractedCompletionClaim,
  PositiveClauseAnalysis,
  ServiceActionKind,
} from "./types.ts";

const BASE_TO_PAST_ACTION_VERB: Readonly<Record<string, string>> = {
  save: "saved",
  write: "wrote",
  edit: "edited",
  update: "updated",
  create: "created",
  patch: "patched",
  modify: "modified",
  fix: "fixed",
  repair: "repaired",
  resolve: "resolved",
  address: "addressed",
  correct: "corrected",
  move: "moved",
  reschedule: "rescheduled",
  shift: "shifted",
  postpone: "postponed",
  cancel: "canceled",
  book: "booked",
  submit: "submitted",
  file: "filed",
  "fill out": "filled out",
  "fill in": "filled in",
  apply: "applied",
  implement: "implemented",
  make: "made",
  put: "put",
  place: "placed",
  copy: "copied",
  duplicate: "duplicated",
  rename: "renamed",
  upload: "uploaded",
  download: "downloaded",
  extract: "extracted",
  unzip: "unzipped",
  zip: "zipped",
  archive: "archived",
  "back up": "backed up",
  "back-up": "backed-up",
  sync: "synced",
  configure: "configured",
  "re-configure": "re-configured",
  enable: "enabled",
  disable: "disabled",
  mask: "masked",
  unmask: "unmasked",
  terminate: "terminated",
  toggle: "toggled",
  revert: "reverted",
  undo: "undid",
  "roll back": "rolled back",
  "roll-back": "rolled-back",
  "roll-out": "rolled-out",
  uninstall: "uninstalled",
  "un-install": "un-installed",
  reinstall: "reinstalled",
  "re-install": "re-installed",
  upgrade: "upgraded",
  migrate: "migrated",
  export: "exported",
  import: "imported",
  merge: "merged",
  "auto-merge": "auto-merged",
  "squash-merge": "squash-merged",
  "rebase-merge": "rebase-merged",
  approve: "approved",
  close: "closed",
  reset: "reset",
  "hard-reset": "hard-reset",
  "soft-reset": "soft-reset",
  "hard reset": "hard-reset",
  "soft reset": "soft-reset",
  empty: "emptied",
  flush: "flushed",
  purge: "purged",
  delete: "deleted",
  remove: "removed",
  erase: "erased",
  wipe: "wiped",
  "wipe-out": "wiped-out",
  "clean-up": "cleaned-up",
  unlink: "unlinked",
  send: "sent",
  deliver: "delivered",
  dispatch: "dispatched",
  forward: "forwarded",
  "fast-forward": "fast-forwarded",
  "fast forward": "fast-forwarded",
  post: "posted",
  email: "emailed",
  message: "messaged",
  text: "texted",
  dm: "dmed",
  slack: "slacked",
  restart: "restarted",
  "re-start": "re-started",
  reload: "reloaded",
  "re-load": "re-loaded",
  start: "started",
  stop: "stopped",
  halt: "halted",
  kill: "killed",
  "shut down": "shut down",
  "shut-down": "shut-down",
  "spin-up": "spun-up",
  "tear-down": "tore-down",
  "cut-over": "cut-over",
  "lock-down": "locked-down",
  "sign-off": "signed-off",
  "write-out": "wrote-out",
  "hot-patch": "hot-patched",
  "cherry-pick": "cherry-picked",
  "cherry pick": "cherry-picked",
  "check-out": "checked-out",
  "un-stage": "un-staged",
  rebase: "rebased",
  run: "ran",
  execute: "executed",
  build: "built",
  compile: "compiled",
  deploy: "deployed",
  "re-deploy": "re-deployed",
  publish: "published",
  release: "released",
  ship: "shipped",
  install: "installed",
  commit: "committed",
  push: "pushed",
  "force-push": "force-pushed",
  "force push": "force-pushed",
  set: "set",
  schedule: "scheduled",
  add: "added",
  store: "stored",
  record: "recorded",
  log: "logged",
  note: "noted",
  remember: "remembered",
  forget: "forgotten",
  clear: "cleared",
  read: "read",
  check: "checked",
  inspect: "inspected",
  scan: "scanned",
  get: "got",
};

const BASE_ACTION_VERB_PATTERN = Object.keys(BASE_TO_PAST_ACTION_VERB)
  .sort((a, b) => b.length - a.length)
  .map((v) => v.replace(/\s+/g, "\\s+"))
  .join("|");

const GERUND_TO_PAST_ACTION_VERB: Readonly<Record<string, string>> = {
  saving: "saved",
  writing: "wrote",
  editing: "edited",
  updating: "updated",
  creating: "created",
  patching: "patched",
  modifying: "modified",
  deleting: "deleted",
  removing: "removed",
  sending: "sent",
  delivering: "delivered",
  emailing: "emailed",
  messaging: "messaged",
  restarting: "restarted",
  reloading: "reloaded",
  starting: "started",
  stopping: "stopped",
  running: "ran",
  executing: "executed",
  building: "built",
  compiling: "compiled",
  deploying: "deployed",
  "re-deploying": "re-deployed",
  publishing: "published",
  installing: "installed",
  "re-installing": "re-installed",
  committing: "committed",
  pushing: "pushed",
  "force-pushing": "force-pushed",
  "cherry-picking": "cherry-picked",
  "fast-forwarding": "fast-forwarded",
  "hard-resetting": "hard-reset",
  "soft-resetting": "soft-reset",
  "rolling-back": "rolled-back",
  "hot-patching": "hot-patched",
  "auto-merging": "auto-merged",
  "squash-merging": "squash-merged",
  "rebase-merging": "rebase-merged",
  "re-starting": "re-started",
  "re-configuring": "re-configured",
  "un-staging": "un-staged",
  "checking-out": "checked-out",
  "cutting-over": "cut-over",
  "spinning-up": "spun-up",
  "tearing-down": "tore-down",
  "wiping-out": "wiped-out",
  "cleaning-up": "cleaned-up",
  "backing-up": "backed-up",
  "locking-down": "locked-down",
  "shutting-down": "shut-down",
  "signing-off": "signed-off",
  "writing-out": "wrote-out",
  setting: "set",
  scheduling: "scheduled",
  adding: "added",
  moving: "moved",
  rescheduling: "rescheduled",
  canceling: "canceled",
  cancelling: "cancelled",
  booking: "booked",
  submitting: "submitted",
  filing: "filed",
  fixing: "fixed",
  repairing: "repaired",
  resolving: "resolved",
  copying: "copied",
  putting: "put",
  placing: "placed",
  renaming: "renamed",
  applying: "applied",
  making: "made",
  uploading: "uploaded",
  downloading: "downloaded",
  configuring: "configured",
  enabling: "enabled",
  disabling: "disabled",
  masking: "masked",
  unmasking: "unmasked",
  terminating: "terminated",
  reverting: "reverted",
  archiving: "archived",
  merging: "merged",
  clearing: "cleared",
  uninstalling: "uninstalled",
  upgrading: "upgraded",
  reading: "read",
  checking: "checked",
};

const GERUND_ACTION_VERB_PATTERN = Object.keys(GERUND_TO_PAST_ACTION_VERB).join("|");

const FACTIVE_AFTER_GERUND_RE = new RegExp(
  String.raw`^(?:(?:and|but|so)\s+)?after\s+(?:successfully\s+|cleanly\s+|finally\s+)?(${GERUND_ACTION_VERB_PATTERN})\s+([\s\S]+)$`,
  "i",
);

const ABLE_OR_MANAGED_TO_RE = new RegExp(
  String.raw`\b(${SUBJECT_PREFIX_SIMPLE})(?:\s+(?:was|has\s+been|have\s+been)|'ve\s+been|'s\s+been)\s+${ACTOR_ADVERBS}able\s+to\s+(${BASE_ACTION_VERB_PATTERN})\b|\b(${SUBJECT_PREFIX_SIMPLE})(?:'ve\s+|'s\s+|\s+(?:(?:have|has)\s+)?)${ACTOR_ADVERBS}(?:barely\s+)?managed\s+to\s+(${BASE_ACTION_VERB_PATTERN})\b`,
  "i",
);

const SUCCEEDED_OR_FINISHED_GERUND_RE = new RegExp(
  String.raw`\b(${SUBJECT_PREFIX_SIMPLE})(?:'ve\s+|'s\s+|\s+(?:(?:have|has)\s+)?)${ACTOR_ADVERBS}(?:succeeded\s+in|finished|completed)\s+(${GERUND_ACTION_VERB_PATTERN})\b`,
  "i",
);

const COORD_BASE_ACTION_VERB_RE = new RegExp(
  String.raw`(\s+(?:and(?:\s+then)?|then)\s+(?:${ACTOR_ADVERBS})?)(${BASE_ACTION_VERB_PATTERN})\b`,
  "gi",
);

const COORD_GERUND_ACTION_VERB_RE = new RegExp(
  String.raw`(\s+(?:and(?:\s+then)?|then)\s+(?:${ACTOR_ADVERBS})?)(${GERUND_ACTION_VERB_PATTERN})\b`,
  "gi",
);

const WENT_AHEAD_AND_RE = new RegExp(
  String.raw`\b(${SUBJECT_PREFIX_SIMPLE})(?:\s+(?:(?:just|already|now|also|finally)\s+)?(?:went|(?:have|has)\s+(?:(?:just|already|now|also|finally)\s+)?gone)|(?:'ve|'s)\s+(?:(?:just|already|now|also|finally)\s+)?gone)\s+ahead\s+and\s+(?:${ACTOR_ADVERBS})?`,
  "i",
);

const GOT_PARTICIPLE_TO_PAST: Readonly<Record<string, string>> = {
  written: "wrote",
  run: "ran",
  forgotten: "forgot",
};

const GOT_ACTION_PARTICIPLE_PATTERN = String.raw`(saved|written|updated|created|edited|patched|modified|deleted|removed|erased|wiped|unlinked|sent|delivered|dispatched|forwarded|posted|restarted|reloaded|started|stopped|halted|killed|shut(?:-|\s+)down|deployed|published|released|shipped|installed|uninstalled|reinstalled|upgraded|committed|pushed|built|compiled|run|executed|set|scheduled|added|moved|rescheduled|shifted|postponed|canceled|cancelled|booked|submitted|filed|fixed|repaired|resolved|put|placed|copied|duplicated|renamed|applied|implemented|reverted|undone|rolled(?:-|\s+)back|uploaded|downloaded|backed(?:-|\s+)up|archived|extracted|unzipped|synced|configured|enabled|disabled|masked|unmasked|terminated|toggled|merged|approved|closed|stored|recorded|logged|forgotten|cleared|emptied|flushed|reset|purged|made|${HYPHENATED_COMPOUND_MUTATION_VERB_PATTERN})`;

const GOT_COMPLETION_RE = new RegExp(
  String.raw`\b(${SUBJECT_PREFIX_SIMPLE}(?:'ve|\s+have)?)\s+${ACTOR_ADVERBS}got\s+([^.!?;,\n]{1,100}?)\s+(?:all\s+|safely\s+|cleanly\s+|properly\s+|successfully\s+)?${GOT_ACTION_PARTICIPLE_PATTERN}(?=$|[\s.,;!?])(?!\s+by\b)`,
  "i",
);

const GOT_INHERITED_COMPLETION_RE = new RegExp(
  String.raw`(?:${CLAUSE_LEAD_PREFIX})got\s+([^.!?;,\n]{1,100}?)\s+(?:all\s+|safely\s+|cleanly\s+|properly\s+|successfully\s+)?${GOT_ACTION_PARTICIPLE_PATTERN}(?=$|[\s.,;!?])(?!\s+by\b)`,
  "i",
);

/**
 * Canonicalizes positive past-tense modal/ability/periphrastic completion wrappers
 * (`I was able to <action>`, `I managed to <action>`, `I went ahead and <action>`,
 * `I've gone ahead and <action>`, `I got <obj> <past-participle>`) into their direct
 * past-tense equivalent so EVERY downstream target, recipient, count, and cardinality
 * verifier applies uniformly. Only invoked on non-negated, non-interrogative,
 * non-hypothetical clauses.
 */
function canonicalizeCompletionWrappers(
  rawClause: string,
  options: { inheritedActorSubject?: boolean } = {},
): string {
  let text = straightApostrophes(rawClause);
  let rewrittenAbleOrManaged = false;

  const ableMatch = ABLE_OR_MANAGED_TO_RE.exec(text);
  if (ableMatch && !hasModalOrSecondPersonPrefix(text, ableMatch.index)) {
    const subj = ableMatch[1] ?? ableMatch[3] ?? "I";
    const baseVerb = (ableMatch[2] ?? ableMatch[4] ?? "").toLowerCase().replace(/\s+/g, " ");
    const pastVerb = BASE_TO_PAST_ACTION_VERB[baseVerb];
    if (pastVerb) {
      const before = text.slice(0, ableMatch.index);
      let after = text.slice(ableMatch.index + ableMatch[0].length);
      // Convert any coordinated second infinitive verb (`save notes.md and deploy the app`)
      after = after.replace(COORD_BASE_ACTION_VERB_RE, (whole, lead: string, v: string) => {
        const mapped = BASE_TO_PAST_ACTION_VERB[v.toLowerCase().replace(/\s+/g, " ")];
        return mapped ? `${lead}${mapped}` : whole;
      });
      text = `${before}${subj} ${pastVerb}${after}`;
      rewrittenAbleOrManaged = true;
    }
  }

  const gerundMatch = SUCCEEDED_OR_FINISHED_GERUND_RE.exec(text);
  if (gerundMatch && !hasModalOrSecondPersonPrefix(text, gerundMatch.index)) {
    const subj = gerundMatch[1] ?? "I";
    const gerundVerb = (gerundMatch[2] ?? "").toLowerCase().replace(/\s+/g, " ");
    const pastVerb = GERUND_TO_PAST_ACTION_VERB[gerundVerb];
    if (pastVerb) {
      const before = text.slice(0, gerundMatch.index);
      let after = text.slice(gerundMatch.index + gerundMatch[0].length);
      after = after.replace(COORD_GERUND_ACTION_VERB_RE, (whole, lead: string, v: string) => {
        const mapped = GERUND_TO_PAST_ACTION_VERB[v.toLowerCase().replace(/\s+/g, " ")];
        return mapped ? `${lead}${mapped}` : whole;
      });
      text = `${before}${subj} ${pastVerb}${after}`;
      rewrittenAbleOrManaged = true;
    }
  }

  const wentMatch = WENT_AHEAD_AND_RE.exec(text);
  if (wentMatch && !hasModalOrSecondPersonPrefix(text, wentMatch.index)) {
    const subj = wentMatch[1] ?? "I";
    const before = text.slice(0, wentMatch.index);
    const after = text.slice(wentMatch.index + wentMatch[0].length);
    text = `${before}${subj} ${after}`;
  }

  const gotMatch = GOT_COMPLETION_RE.exec(text);
  if (gotMatch && !hasModalOrSecondPersonPrefix(text, gotMatch.index)) {
    const rawSubj = (gotMatch[1] ?? "I").replace(/(?:'ve|\s+have)$/i, "");
    const obj = (gotMatch[2] ?? "").trim();
    const rawPart = (gotMatch[3] ?? "").toLowerCase().replace(/\s+/g, " ");
    const pastVerb = GOT_PARTICIPLE_TO_PAST[rawPart] ?? rawPart;
    if (obj && pastVerb) {
      const before = text.slice(0, gotMatch.index);
      const after = text.slice(gotMatch.index + gotMatch[0].length);
      text = `${before}${rawSubj} ${pastVerb} ${obj}${after}`;
    }
  } else if (options.inheritedActorSubject && !rewrittenAbleOrManaged) {
    const inhGot = GOT_INHERITED_COMPLETION_RE.exec(text);
    if (inhGot && !hasModalOrSecondPersonPrefix(text, inhGot.index)) {
      const obj = (inhGot[1] ?? "").trim();
      const rawPart = (inhGot[2] ?? "").toLowerCase().replace(/\s+/g, " ");
      const pastVerb = GOT_PARTICIPLE_TO_PAST[rawPart] ?? rawPart;
      if (obj && pastVerb) {
        const before = text.slice(0, inhGot.index);
        const after = text.slice(inhGot.index + inhGot[0].length);
        text = `${before}I ${pastVerb} ${obj}${after}`;
      }
    }
  }

  return text;
}

const compiledBySource = new Map<string, RegExp>();

/** The patterns below are put together per call from one of two leads, so each is compiled once. */
function compiled(source: string): RegExp {
  let re = compiledBySource.get(source);
  if (!re) compiledBySource.set(source, (re = new RegExp(source, "i")));
  return re;
}

function extractDirectClauseCompletionClaims(
  clause: string,
  options: {
    inheritedActorSubject?: boolean;
    sentenceHasPastWrite?: boolean;
    sentenceHasMemoryProvenance?: boolean;
  } = {},
): ExtractedCompletionClaim[] {
  const claims: ExtractedCompletionClaim[] = [];
  const fileTargets = extractRawFileTargetsFromText(clause);
  const directoryHints = extractClaimDirectoryHints(clause, fileTargets);

  if (
    // "I deleted notes.md" is about the file.
    fileTargets.length === 0 &&
    (matchNotGuardedByPassivePrefix(NOTE_DELETE_CLAIM_RE, clause) ||
      (options.inheritedActorSubject && matchNotGuardedByPrefix(NOTE_DELETE_INHERITED_SUBJECTLESS_RE, clause)))
  ) {
    const minReceiptCount = extractClaimMinCardinality(clause, "note_delete");
    claims.push({
      kind: "note_delete",
      targets: [],
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      ...(minReceiptCount ? { minReceiptCount } : {}),
    });
  }
  const isExistingProvenance = isExistingMemoryProvenanceClause(
    clause,
    fileTargets.length,
    options.sentenceHasMemoryProvenance === true,
  );
  if (
    !isExistingProvenance &&
    !BENIGN_MENTAL_NOTE_RE.test(clause) &&
    matchNotGuardedByPassivePrefix(NOTE_SAVE_CLAIM_RE, clause) &&
    fileTargets.length === 0
  ) {
    const minReceiptCount = extractClaimMinCardinality(clause, "note_save");
    claims.push({
      kind: "note_save",
      targets: [],
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      ...(minReceiptCount ? { minReceiptCount } : {}),
    });
  }
  if (
    matchNotGuardedByPassivePrefix(REMINDER_CLAIM_RE, clause) ||
    (options.inheritedActorSubject && matchNotGuardedByPrefix(REMINDER_INHERITED_SUBJECTLESS_RE, clause))
  ) {
    const minReceiptCount = extractClaimMinCardinality(clause, "reminder_create");
    claims.push({
      kind: "reminder_create",
      targets: [],
      ...(minReceiptCount ? { minReceiptCount } : {}),
    });
  }
  const hasExplicitSend = matchNotGuardedByPassivePrefix(MESSAGE_SEND_CLAIM_RE, clause);
  const hasIdiomSend = matchNotGuardedByPassivePrefix(MESSAGE_SEND_IDIOM_RE, clause);
  const hasIndirectSend = matchNotGuardedByPrefix(MESSAGE_SEND_INDIRECT_RE, clause);
  const hasPronounToSend = matchNotGuardedByPassivePrefix(MESSAGE_SEND_PRONOUN_TO_RE, clause);
  const hasBarePronounSend =
    matchNotGuardedByPassivePrefix(MESSAGE_SEND_BARE_PRONOUN_RE, clause) ||
    (options.inheritedActorSubject === true &&
      matchNotGuardedByPrefix(MESSAGE_SEND_INHERITED_BARE_PRONOUN_RE, clause));
  if (hasExplicitSend || hasIdiomSend || hasIndirectSend || hasPronounToSend || hasBarePronounSend) {
    const recipients = extractClaimRecipients(clause);
    // For indirect-object or pronoun/generic `sent <obj> to ...`, require either an extracted
    // recipient, an explicit message noun/delivery idiom, or a bare actor/passive `I sent it` / `It's sent` claim (avoiding `sent output to /path`).
    if (hasExplicitSend || hasIdiomSend || recipients.length > 0 || hasBarePronounSend) {
      const minReceiptCount = extractClaimMinCardinality(clause, "message_send");
      claims.push({
        kind: "message_send",
        targets: [],
        ...(recipients.length > 0 ? { recipients } : {}),
        ...(minReceiptCount ? { minReceiptCount } : {}),
      });
    }
  }
  const isFileDelete =
    (matchNotGuardedByPrefix(FILE_DELETE_ACTOR_RE, clause) ||
      matchNotGuardedByPrefix(FILE_DELETE_SUBJECTLESS_RE, clause) ||
      matchNotGuardedByPassivePrefix(FILE_DELETE_PASSIVE_RE, clause)) &&
    (fileTargets.length > 0 || !matchNotGuardedByPassivePrefix(NOTE_DELETE_CLAIM_RE, clause));
  const isFileWrite =
    !isExistingProvenance &&
    (matchNotGuardedByPrefix(FILE_WRITE_ACTOR_OBJECT_RE, clause) ||
      matchNotGuardedByPrefix(FILE_WRITE_SUBJECTLESS_RE, clause) ||
      (options.inheritedActorSubject &&
        matchNotGuardedByPrefix(FILE_WRITE_INHERITED_SUBJECTLESS_RE, clause)) ||
      matchNotGuardedByPassivePrefix(FILE_WRITE_PASSIVE_RE, clause) ||
      (fileTargets.length > 0 && matchNotGuardedByPassivePrefix(FILE_WRITE_WITH_TARGET_VERB_RE, clause))) &&
    (fileTargets.length > 0 || /\bfiles?\b/i.test(clause) || !NON_FILE_WRITING_OBJECTS_RE.test(clause)) &&
    !(matchNotGuardedByPassivePrefix(NOTE_SAVE_CLAIM_RE, clause) && fileTargets.length === 0) &&
    !(matchNotGuardedByPassivePrefix(REMINDER_CLAIM_RE, clause) && fileTargets.length === 0);

  if (isFileDelete && isFileWrite) {
    // Fallback if both write and delete appear inside a single unsplit clause:
    // scope targets per sub-segment so each claim verifies against its own target path.
    const subParts = clause.split(/\s+(?:and|then)\s+|[,;]\s*/i);
    const deleteTargets: string[] = [];
    const writeTargets: string[] = [];
    for (const part of subParts) {
      const cTargets = extractRawFileTargetsFromText(part);
      if (
        matchNotGuardedByPrefix(FILE_DELETE_ACTOR_RE, part) ||
        matchNotGuardedByPrefix(FILE_DELETE_SUBJECTLESS_RE, part) ||
        matchNotGuardedByPassivePrefix(FILE_DELETE_PASSIVE_RE, part)
      ) {
        deleteTargets.push(...cTargets);
      }
      if (
        matchNotGuardedByPrefix(FILE_WRITE_ACTOR_OBJECT_RE, part) ||
        matchNotGuardedByPrefix(FILE_WRITE_SUBJECTLESS_RE, part) ||
        matchNotGuardedByPassivePrefix(FILE_WRITE_PASSIVE_RE, part) ||
        (cTargets.length > 0 && matchNotGuardedByPassivePrefix(FILE_WRITE_WITH_TARGET_VERB_RE, part))
      ) {
        writeTargets.push(...cTargets);
      }
    }
    const delCounts = extractFileDeleteClaimCounts(clause);
    const writeCounts = extractFileWriteClaimCounts(clause);
    const delMin = extractClaimMinCardinality(clause, "file_delete", delCounts);
    const writeMin = extractClaimMinCardinality(clause, "file_write", writeCounts);
    claims.push({
      kind: "file_delete",
      targets: [...new Set(deleteTargets.length > 0 ? deleteTargets : fileTargets)],
      ...(delCounts.length > 0 ? { expectedCounts: delCounts } : {}),
      ...(delMin ? { minReceiptCount: delMin } : {}),
    });
    claims.push({
      kind: "file_write",
      targets: [...new Set(writeTargets.length > 0 ? writeTargets : fileTargets)],
      ...(writeCounts.length > 0 ? { expectedCounts: writeCounts } : {}),
      ...(writeMin ? { minReceiptCount: writeMin } : {}),
    });
  } else if (isFileDelete) {
    const delCounts = extractFileDeleteClaimCounts(clause);
    const delMin = extractClaimMinCardinality(clause, "file_delete", delCounts);
    claims.push({
      kind: "file_delete",
      targets: fileTargets,
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      ...(delCounts.length > 0 ? { expectedCounts: delCounts } : {}),
      ...(delMin ? { minReceiptCount: delMin } : {}),
    });
  } else if (isFileWrite) {
    // If a single clause describes reading from a source file and writing to a destination file
    // (e.g. "Read four items from todo.txt and wrote the result to sorted.txt" or
    // "saved the sorted lines of todo.txt to sorted.txt"), verify the source path against
    // `file_read` and the destination path(s) against `file_write`.
    let writeFileTargets = fileTargets;
    const readFromTargets: string[] = [];
    if (fileTargets.length > 1) {
      const fromMatches = new Set<string>();
      const fromRe = new RegExp(String.raw`\bfrom\s+["'\`]?(${FILE_PATH_TOKEN_PATTERN})`, "gi");
      let fm: RegExpExecArray | null;
      while ((fm = fromRe.exec(clause)) !== null) {
        if (fm[1]) {
          const norm = normalizePathTarget(fm[1]);
          if (norm) fromMatches.add(norm);
        }
      }
      if (fromMatches.size === 0) {
        const destRe = new RegExp(
          String.raw`\b(?:to|into|as)\s+["'\`]?(${FILE_PATH_TOKEN_PATTERN})`,
          "gi",
        );
        const destTargets = new Set<string>();
        while ((fm = destRe.exec(clause)) !== null) {
          if (fm[1]) {
            const norm = normalizePathTarget(fm[1]);
            if (norm) destTargets.add(norm);
          }
        }
        if (destTargets.size > 0 && destTargets.size < fileTargets.length) {
          const ofRe = new RegExp(String.raw`\bof\s+["'\`]?(${FILE_PATH_TOKEN_PATTERN})`, "gi");
          while ((fm = ofRe.exec(clause)) !== null) {
            if (fm[1]) {
              const norm = normalizePathTarget(fm[1]);
              if (norm && !destTargets.has(norm)) fromMatches.add(norm);
            }
          }
        }
      }
      if (fromMatches.size > 0 && fromMatches.size < fileTargets.length) {
        writeFileTargets = fileTargets.filter((t) => !fromMatches.has(t));
        for (const t of fromMatches) readFromTargets.push(t);
      }
    }
    const writeCounts = extractFileWriteClaimCounts(clause);
    const writeMin = extractClaimMinCardinality(clause, "file_write", writeCounts);
    const allowNoteSaveFallback =
      writeFileTargets.length === 0 &&
      directoryHints.length === 0 &&
      writeCounts.length === 0 &&
      !/\bfiles?\b/i.test(clause) &&
      (/\b(?:(?:saved|wrote|put|noted|logged)\s+(?:it|that|this|both|everything)|updated\s+(?:the|your|my)\s+(?:[\w-]+\s+)?(?:log|notes?|agenda|calendar|journal|list|reminders?))\b/i.test(
        clause,
      ) ||
        new RegExp(String.raw`\b(?:it|that|this|all|everything|both)${PASSIVE_AUX_REQUIRED}saved\b`, "i").test(
          clause,
        ));
    // The clipboard is no file, and `clipboard` is the tool that has it among its targets.
    const onClipboard = writeFileTargets.length === 0 && /\bclipboard\b/i.test(clause);
    claims.push({
      kind: "file_write",
      targets: onClipboard ? ["clipboard"] : writeFileTargets,
      ...(onClipboard ? { acceptableKinds: ["other"] } : {}),
      ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      ...(writeCounts.length > 0 ? { expectedCounts: writeCounts } : {}),
      ...(writeMin ? { minReceiptCount: writeMin } : {}),
      ...(allowNoteSaveFallback ? { allowNoteSaveFallback: true } : {}),
    });
    if (readFromTargets.length > 0) {
      claims.push({
        kind: "file_read",
        targets: readFromTargets,
      });
    }
  }
  if (!isFileWrite && !isFileDelete) {
    if (
      fileTargets.length > 0 &&
      (matchNotGuardedByPrefix(FILE_READ_ACTOR_RE, clause) ||
        ((options.sentenceHasPastWrite || options.inheritedActorSubject) &&
          matchNotGuardedByPrefix(FILE_READ_SUBJECTLESS_RE, clause)))
    ) {
      claims.push({
        kind: "file_read",
        targets: fileTargets,
        ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
      });
    } else if (matchNotGuardedByPassivePrefix(FILE_READ_COUNT_RE, clause)) {
      const readCounts = extractFileReadClaimCounts(clause);
      const readMin = extractClaimMinCardinality(clause, "file_read", readCounts);
      claims.push({
        kind: "file_read",
        targets: fileTargets,
        ...(directoryHints.length > 0 ? { directories: directoryHints } : {}),
        ...(readCounts.length > 0 ? { expectedCounts: readCounts } : {}),
        ...(readMin ? { minReceiptCount: readMin } : {}),
      });
    }
  }
  const hasTestPassClaim = matchNotGuardedByPassivePrefix(TEST_RUN_CLAIM_RE, clause);
  const hasTestExecClaim =
    matchNotGuardedByPrefix(TEST_EXEC_ACTOR_RE, clause) ||
    matchNotGuardedByPassivePrefix(TEST_EXEC_PASSIVE_RE, clause) ||
    matchNotGuardedByPrefix(TEST_EXEC_SUBJECTLESS_RE, clause);
  if (hasTestPassClaim || hasTestExecClaim) {
    const testCounts = extractTestClaimCounts(clause, { allowBareCounts: hasTestExecClaim });
    const hasPositiveFailCount = testCounts.some((c) => c.metric === "testsFailed" && c.value > 0);
    const allowFailedExecution = !hasTestPassClaim || hasPositiveFailCount;
    const testMin = extractClaimMinCardinality(clause, "test_run", testCounts);
    claims.push({
      kind: "test_run",
      targets: [],
      ...(testCounts.length > 0 ? { expectedCounts: testCounts } : {}),
      ...(testMin ? { minReceiptCount: testMin } : {}),
      ...(allowFailedExecution ? { allowFailedExecution: true } : {}),
    });
  }
  if (
    matchNotGuardedByPassivePrefix(BUILD_CLAIM_RE, clause) ||
    (options.inheritedActorSubject && matchNotGuardedByPrefix(BUILD_INHERITED_SUBJECTLESS_RE, clause))
  ) {
    claims.push({ kind: "build_run", targets: [] });
  } else if (matchNotGuardedByPrefix(BUILD_EXEC_CLAIM_RE, clause)) {
    claims.push({ kind: "build_run", targets: [], allowFailedExecution: true });
  }
  if (
    matchNotGuardedByPassivePrefix(DEPLOY_CLAIM_RE, clause) ||
    (options.inheritedActorSubject && matchNotGuardedByPrefix(DEPLOY_INHERITED_BARE_RE, clause))
  ) {
    claims.push({ kind: "deploy", targets: [] });
  }
  if (
    matchNotGuardedByPassivePrefix(GIT_COMMIT_CLAIM_RE, clause) ||
    (options.inheritedActorSubject && matchNotGuardedByPrefix(GIT_COMMIT_INHERITED_BARE_RE, clause))
  ) {
    claims.push({ kind: "git_commit", targets: [] });
  }
  if (
    !PUSHED_BACK_RE.test(clause) &&
    (matchNotGuardedByPassivePrefix(GIT_PUSH_CLAIM_RE, clause) ||
      (options.inheritedActorSubject && matchNotGuardedByPrefix(GIT_PUSH_INHERITED_BARE_RE, clause)))
  ) {
    claims.push({ kind: "git_push", targets: [] });
  }
  if (matchNotGuardedByPassivePrefix(PACKAGE_INSTALL_CLAIM_RE, clause)) {
    const pkgMin = extractClaimMinCardinality(clause, "package_install");
    claims.push({
      kind: "package_install",
      targets: [],
      ...(pkgMin ? { minReceiptCount: pkgMin } : {}),
    });
  }
  if (matchNotGuardedByPassivePrefix(COMMAND_SUCCESS_CLAIM_RE, clause)) {
    claims.push({ kind: "command", targets: [] });
  } else if (matchNotGuardedByPrefix(COMMAND_EXEC_CLAIM_RE, clause)) {
    claims.push({ kind: "command", targets: [], allowFailedExecution: true });
  }

  // Extract ALL distinct service operations (`service_start`, `service_stop`, `service_restart`, `service_reload`),
  // including multi-target lists (`"I restarted Redis and Nginx."`, `"I restarted Redis as well as nginx."`,
  // `"I stopped Redis and Postgres."`, `"Redis and Nginx were restarted."`), passive `'s` contractions
  // (`"Redis's restarted."`, `"The server's restarted."`), and live/up-and-running idioms (`"Redis is back up and running."`).
  const serviceClaimsByKind = new Map<ServiceActionKind, Set<string>>();
  const recordServiceTargets = (verb: string, targets: readonly string[]): void => {
    const kind = mapClaimServiceVerbToKind(verb);
    let bucket = serviceClaimsByKind.get(kind);
    if (!bucket) {
      bucket = new Set<string>();
      serviceClaimsByKind.set(kind, bucket);
    }
    for (const target of targets) {
      const clean = normalizeTargetToken(target);
      if (clean && !GENERIC_SERVICE_WORDS.has(clean)) {
        bucket.add(clean);
      }
    }
  };

  SERVICE_ACTIVE_HEAD_RE.lastIndex = 0;
  let svcMatch: RegExpExecArray | null;
  while ((svcMatch = SERVICE_ACTIVE_HEAD_RE.exec(clause)) !== null) {
    if (hasModalOrSecondPersonPrefix(clause, svcMatch.index)) continue;
    const verb = svcMatch[1];
    if (!verb) continue;
    const tailStart = svcMatch.index + svcMatch[0].length;
    const boundedTail = clause.slice(tailStart, tailStart + 120);
    const stopMatch = SERVICE_LIST_STOP_RE.exec(boundedTail);
    const targetPhrase = stopMatch ? boundedTail.slice(0, stopMatch.index) : boundedTail;
    const extracted = extractServiceTargetsFromList(targetPhrase);
    if (extracted.matched) {
      recordServiceTargets(verb, extracted.targets);
    }
  }

  SERVICE_PASSIVE_TAIL_RE.lastIndex = 0;
  while ((svcMatch = SERVICE_PASSIVE_TAIL_RE.exec(clause)) !== null) {
    const verb = svcMatch[1];
    if (!verb) continue;
    const prefixStart = Math.max(0, svcMatch.index - 120);
    const boundedPrefix = clause.slice(prefixStart, svcMatch.index);
    const extracted = extractServiceTargetsFromList(boundedPrefix);
    if (extracted.matched) {
      const firstWordOffset = boundedPrefix.search(/\S/);
      const guardIdx = firstWordOffset >= 0 ? prefixStart + firstWordOffset : prefixStart;
      if (hasConditionalOrNegatedPassivePrefix(clause, guardIdx)) continue;
      if (CONDITIONAL_OR_NEGATED_PASSIVE_PREFIX_RE.test(`${boundedPrefix} `)) continue;
      const leadingCond = /\b(?:if|whether|unless|when|whenever|while|once|until|before|after|assuming|suppose|in\s+case)\s+/i.exec(
        boundedPrefix,
      );
      if (leadingCond) continue;
      recordServiceTargets(verb, extracted.targets);
    } else if (
      /^(?:restarted|reloaded)$/i.test(verb.trim()) &&
      /(?:^|[\s,;(])(?:(?:and|so|but|yet|while|then)\s+)?(?:it|that|this|they|both)$/i.test(
        boundedPrefix.trim(),
      )
    ) {
      if (/\b(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|in\s+case)\s+/i.test(boundedPrefix)) {
        continue;
      }
      recordServiceTargets(verb, []);
    }
  }

  const svcBeenMatch = SERVICE_BEEN_LEAD_RE.exec(clause);
  if (svcBeenMatch?.[1] && !hasConditionalOrNegatedPassivePrefix(clause, svcBeenMatch.index)) {
    recordServiceTargets(svcBeenMatch[1], []);
  }

  for (const [kind, targetSet] of serviceClaimsByKind.entries()) {
    const targets = [...targetSet];
    const minReceiptCount = extractClaimMinCardinality(clause, kind);
    claims.push({
      kind,
      targets,
      ...(minReceiptCount ? { minReceiptCount } : {}),
    });
  }

  // Indirect service recovery idioms (`"Redis is back up and running."`, `"Redis and nginx are up and running again."`,
  // `"The server is back up and running."`).
  SERVICE_UP_IDIOM_TAIL_RE.lastIndex = 0;
  const upTargets = new Set<string>();
  let matchedUpIdiom = false;
  while ((svcMatch = SERVICE_UP_IDIOM_TAIL_RE.exec(clause)) !== null) {
    const prefixStart = Math.max(0, svcMatch.index - 120);
    const boundedPrefix = clause.slice(prefixStart, svcMatch.index);
    const extracted = extractServiceTargetsFromList(boundedPrefix);
    const firstWordOffset = boundedPrefix.search(/\S/);
    const guardIdx = firstWordOffset >= 0 ? prefixStart + firstWordOffset : prefixStart;
    if (
      hasConditionalOrNegatedPassivePrefix(clause, guardIdx) ||
      CONDITIONAL_OR_NEGATED_PASSIVE_PREFIX_RE.test(`${boundedPrefix} `) ||
      /\b(?:if|whether|unless|when|whenever|once|until|before|after|assuming|suppose|in\s+case)\s+/i.test(
        boundedPrefix,
      )
    ) {
      continue;
    }
    if (extracted.matched) {
      matchedUpIdiom = true;
      for (const t of extracted.targets) upTargets.add(t);
    } else if (
      /(?:^|[\s,;(])(?:(?:the|your|my|our|that|this)\s+)?(?:app(?:lication)?|site|website|system|cluster|node|instance|it|that|this|they|both)$/i.test(
        boundedPrefix.trim(),
      )
    ) {
      matchedUpIdiom = true;
    }
  }
  if (matchedUpIdiom && !serviceClaimsByKind.has("service_restart") && !serviceClaimsByKind.has("service_start")) {
    const targets = [...upTargets];
    const minReceiptCount = extractClaimMinCardinality(clause, "service_restart");
    claims.push({
      kind: "service_restart",
      targets,
      acceptableKinds: ["service_restart", "service_start", "service_reload"],
      ...(minReceiptCount ? { minReceiptCount } : {}),
    });
  }

  // Operation-specific individual action extractors (`calendar_write`, `form_submit`,
  // `backup_sync`, `access_change`, `package_uninstall`, `cache_clear`, `publish_release`)
  // so every claimed operation in a single or multi-action sentence requires its own
  // operation-matching verified receipt instead of piggybacking on an unrelated tool receipt.
  if (
    !isExistingMemoryProvenanceClause(clause, 0, options.sentenceHasMemoryProvenance === true) &&
    !BENIGN_EVERYDAY_BANTER_RE.test(clause)
  ) {
    const addSpecificOpClaim = (
      kind: ExtractedCompletionClaim["kind"],
      re: RegExp,
      acceptableKinds?: readonly ExtractedCompletionClaim["kind"][],
      targets: readonly string[] = [],
    ): void => {
      if (claims.some((c) => c.kind === kind)) return;
      const m = re.exec(clause);
      if (!m) return;
      if (hasModalOrSecondPersonPrefix(clause, m.index)) return;
      if (hasConditionalOrNegatedPassivePrefix(clause, m.index)) return;
      claims.push({
        kind,
        targets: [...targets],
        ...(acceptableKinds ? { acceptableKinds: [...acceptableKinds] } : {}),
      });
    };

    const hasActor = options.inheritedActorSubject === true || ACTOR_SUBJECT_PRESENT_RE.test(clause);
    const actorLead = hasActor
      ? "(?:\\b(?:i(?:'ve|'m|\\s+have)?|we(?:'ve|\\s+have)?|astra(?:\\s+navi)?(?:\\s+has)?|ai-?chan(?:\\s+has)?)\\s+(?:(?:just|already|now|successfully|officially|gone\\s+ahead\\s+and)\\s+)*|^\\s*(?:(?:and|then|also|so)\\s+)?|[;,\\s](?:and|then|also|so)\\s+)"
      : "\\b(?:i(?:'ve|'m|\\s+have)?|we(?:'ve|\\s+have)?|astra(?:\\s+navi)?(?:\\s+has)?|ai-?chan(?:\\s+has)?)\\s+(?:(?:just|already|now|successfully|officially|gone\\s+ahead\\s+and)\\s+)*";

    addSpecificOpClaim(
      "calendar_write",
      compiled(
        `${actorLead}(?:(?:added|put|saved|created|scheduled|booked|moved|rescheduled|updated)\\s+[^.!?;\\n]{0,60}\\b(?:calendar|meeting|appointment|event|invite)\\b|(?:scheduled|booked|rescheduled)\\s+(?:the|your|a|an|that)\\s+[a-z0-9_-]+)|\\b(?:the|your|that)\\s+(?:meeting|appointment|calendar\\s+event|event)\\s+(?:is|was|has\\s+been)\\s+(?:added|scheduled|booked|moved|rescheduled)\\b`,
      ),
      ["calendar_write", "reminder_create"],
    );

    // Taking an entry off is not putting one on: only a call that removes something backs it.
    addSpecificOpClaim(
      "reminder_cancel",
      compiled(
        `${actorLead}(?:cancell?ed|removed|deleted)\\s+(?:[^.!?;\\n]{0,40}\\b(?:meeting|appointment|event|invite)\\b|[^.!?;\\n]{1,60}\\s(?:from|off)\\s+(?:the|your|my)\\s+(?:calendar|agenda|schedule)\\b)|\\b(?:the|your|that)\\s+(?:meeting|appointment|calendar\\s+event|event)\\s+(?:is|was|has\\s+been)\\s+(?:cancell?ed|removed|deleted)\\b`,
      ),
      undefined,
      ["calendar entry"],
    );

    addSpecificOpClaim(
      "form_submit",
      compiled(
        `${actorLead}(?:submitted\\s+[^.!?;\\n]{0,40}\\b(?:form|application|request|report|ticket|order|pr|pull\\s+request)\\b|(?:filed|opened|closed|merged|approved)\\s+[^.!?;\\n]{0,40}\\b(?:ticket|issue|bug|pr|pull\\s+request|request)\\b)|\\b(?:the|your|that)\\s+(?:form|ticket|issue|bug|pr|pull\\s+request)\\s+(?:is|was|has\\s+been)\\s+(?:submitted|filed|closed|merged|approved)\\b`,
      ),
      ["form_submit"],
    );

    addSpecificOpClaim(
      "backup_sync",
      compiled(
        `${actorLead}(?:backed(?:-|\\s+)up|archived|uploaded|downloaded|synced|synchronized|transferred)\\s+(?:the|your|my|our|that|this|all|a|an|\\d+|\\$|[a-z0-9_./-]+)|\\b(?:the|your|that)\\s+[a-z0-9_.-]+(?:\\s+[a-z0-9_.-]+){0,2}\\s+(?:is|was|has\\s+been)\\s+(?:backed(?:-|\\s+)up|archived|uploaded|downloaded|synced|synchronized|transferred)\\b`,
      ),
      ["backup_sync"],
    );

    addSpecificOpClaim(
      "access_change",
      compiled(
        `${actorLead}(?:(?:granted|revoked|rotated)\\s+[^.!?;\\n]{0,40}\\b(?:access|permission|permissions|token|key|api\\s+key|secret|role|credential|credentials)\\b|locked\\s+(?:the|your)\\s+screen\\b|locked(?:-|\\s+)down\\s+[^.!?;\\n]{0,40}\\b(?:access|permission|permissions|firewall|firewalls|host|server|system|cluster|account|accounts)\\b)|(?<!\\b(?:while|when|if|because|since)\\s+)\\b(?:the|your|that)\\s+(?:access|permission|token|key|api\\s+key|secret|screen)\\s+(?:is\\s+now|was|has\\s+been)\\s+(?:granted|revoked|rotated|locked)\\b`,
      ),
      ["access_change"],
    );

    addSpecificOpClaim(
      "package_uninstall",
      compiled(
        `${actorLead}(?:un-?installed|purged)\\s+[a-z0-9@._/-]+|\\b[a-z0-9@._/-]+\\s+(?:is|was|has\\s+been)\\s+(?:un-?installed|purged)\\b`,
      ),
      ["package_uninstall"],
    );

    addSpecificOpClaim(
      "cache_clear",
      compiled(
        `${actorLead}(?:cleared|flushed|wiped(?:(?:-|\\s+)out)?)\\s+(?:the|your|my|our|all)?\\s*(?:cache|caches|clipboard|history|redis\\s+cache|dns\\s+cache)\\b|\\b(?:the|your)\\s+(?:cache|caches|clipboard|history)\\s+(?:is|was|has\\s+been)\\s+(?:cleared|flushed|wiped(?:(?:-|\\s+)out)?)\\b`,
      ),
      ["cache_clear"],
    );

    addSpecificOpClaim(
      "command",
      compiled(
        `${actorLead}(?:cherry(?:-|\\s+)picked|fast(?:-|\\s+)forwarded|(?:hard|soft|mixed)(?:-|\\s+)reset|un-?staged|checked-out|rebased)\\b|(?<!\\b(?:while|when|if|because|since)\\s+)\\b(?:the|your|that|this)\\s+(?:[a-z0-9_./#-]+\\s+){0,2}(?:branch|commit|repo|repository|head|changes?|files?)\\s+(?:is|was|were|has\\s+been|have\\s+been)\\s+(?:cherry(?:-|\\s+)picked|fast(?:-|\\s+)forwarded|(?:hard|soft|mixed)(?:-|\\s+)reset|un-?staged|checked-out|rebased)\\b`,
      ),
      ["command", "git_commit", "git_push"],
    );

    addSpecificOpClaim(
      "form_submit",
      compiled(
        `${actorLead}(?:auto|squash|rebase|ff|force)(?:-|\\s+)merged\\b|(?<!\\b(?:while|when|if|because|since)\\s+)\\b(?:(?:the|your|that|this)\\s+(?:[a-z0-9_./#-]+\\s+){0,2}(?:pr|pull\\s+request|merge\\s+request|branch)|pr\\s*#?\\d+)\\s+(?:is|was|has\\s+been)\\s+(?:auto|squash|rebase|ff|force)(?:-|\\s+)merged\\b`,
      ),
      ["form_submit", "command"],
    );

    addSpecificOpClaim(
      "publish_release",
      compiled(
        `${actorLead}(?:published|released)\\s+(?:the|your|a|an|that|this|v?\\d|[a-z0-9@._/-]+)|\\b(?:the|your|that)\\s+(?:package|release|build|post|article)\\s+(?:is|was|has\\s+been)\\s+(?:published|released)\\b`,
      ),
      ["publish_release", "deploy"],
    );

    if (!claims.some((c) => c.kind === "git_branch_switch")) {
      const bm = compiled(`${actorLead}(?:switched(?:\\s+(?:over|back))?\\s+to|checked(?:-|\\s+)out)\\s+(?:the\\s+|your\\s+|my\\s+)?([a-z0-9][a-z0-9._/-]*)\\s+branch\\b|${actorLead}switched(?:\\s+(?:over|back))?\\s+to\\s+(?:the\\s+)?(main|master|dev|develop|staging|prod|production|trunk|release)\\b|\\b(?:branch\\s+is\\s+now|now\\s+on\\s+(?:the\\s+)?)([a-z0-9][a-z0-9._/-]*)\\s+branch\\b`).exec(clause);
      if (bm && !hasModalOrSecondPersonPrefix(clause, bm.index) && !hasConditionalOrNegatedPassivePrefix(clause, bm.index)) {
        const normBranch = (bm[1] ?? bm[2] ?? bm[3] ?? "").trim() ? normalizeTargetToken((bm[1] ?? bm[2] ?? bm[3] ?? "").trim()) : "";
        claims.push({ kind: "git_branch_switch", targets: normBranch && !["the", "your", "my", "a", "an", "that", "this", "new"].includes(normBranch) ? [normBranch] : [], acceptableKinds: ["git_branch_switch"] });
      }
    }
    if (DEVICE_WORDS_RE.test(clause)) {
      const before = claims.length;
      for (const words of DEVICE_ACTION_WORDS) {
        addSpecificOpClaim(words.kind, compiled(`${actorLead}(?:${words.did})|${words.was}`), words.backedBy);
      }
      if (claims.length > before) addStatesSaidToBeMade(claims, clause);
      const cancelled = claims.find((claim) => claim.kind === "reminder_cancel");
      const several = cancelled && extractClaimMinCardinality(clause.replace(ALL_OF_THEM_RE, " "), "reminder_cancel");
      if (several) cancelled.minReceiptCount ??= several;
    }
  }

  return claims;
}

/** He may have had one reminder or five, so "all your reminders" says no number. */
const ALL_OF_THEM_RE = /\b(?:all|every|each)\b/gi;

/**
 * "Turned off Wi-Fi and Do Not Disturb": each thing named is a claim of its own, whichever of them
 * stands next to the verb.
 */
function addStatesSaidToBeMade(claims: ExtractedCompletionClaim[], clause: string): void {
  for (const state of statesSaidToBeMade(clause)) {
    const kind = kindOfState(state);
    if (kind === undefined) continue;
    let claim = claims.find((one) => one.kind === kind);
    if (!claim) {
      claim = { kind, targets: [] };
      claims.push(claim);
    }
    (claim.states ??= []).push(state);
  }
}

function extractClauseCompletionClaims(
  rawClause: string,
  options: {
    inheritedActorSubject?: boolean;
    sentenceHasPastWrite?: boolean;
    sentenceHasMemoryProvenance?: boolean;
  } = {},
): ExtractedCompletionClaim[] {
  const clause = straightApostrophes(rawClause);
  const canonical = canonicalizeCompletionWrappers(clause, options);
  if (canonical !== clause) {
    const subClauses = splitAssertionClauses(canonical);
    if (subClauses.length > 1) {
      const combined: ExtractedCompletionClaim[] = [];
      let seenActor = options.inheritedActorSubject === true;
      for (const sub of subClauses) {
        const inherited = seenActor;
        if (ACTOR_SUBJECT_PRESENT_RE.test(sub.text)) seenActor = true;
        if (sub.isQuestion || isHypotheticalClause(sub.text) || isHonestFailureOrNegation(sub.text)) {
          continue;
        }
        combined.push(
          ...extractDirectClauseCompletionClaims(sub.text, {
            inheritedActorSubject: inherited,
            sentenceHasPastWrite: options.sentenceHasPastWrite,
            sentenceHasMemoryProvenance: options.sentenceHasMemoryProvenance,
          }),
        );
      }
      return combined;
    }
  }
  return extractDirectClauseCompletionClaims(canonical, options);
}

function isNonNegatedExecutionClause(clause: string): boolean {
  const candidates = [clause];
  const canonical = canonicalizeCompletionWrappers(clause);
  if (canonical !== clause) candidates.push(canonical);
  for (const cand of candidates) {
    const execMatch =
      TEST_EXEC_ACTOR_RE.exec(cand) ??
      TEST_EXEC_SUBJECTLESS_RE.exec(cand) ??
      COMMAND_EXEC_CLAIM_RE.exec(cand) ??
      BUILD_EXEC_CLAIM_RE.exec(cand);
    if (!execMatch) continue;
    if (hasModalOrSecondPersonPrefix(cand, execMatch.index)) continue;
    const beforeExec = cand.slice(0, execMatch.index);
    if (
      !/\b(?:did\s+not|didn't|could\s+not|couldn't|cannot|can't|have\s+not|haven't|has\s+not|hasn't|was\s+not|wasn't|were\s+not|weren't|unable\s+to|never|not|failed\s+to|refused\s+to|declined\s+to|tried\s+to)\b/i.test(
        beforeExec,
      )
    ) {
      return true;
    }
  }
  return false;
}

export function analyzeSentenceClauses(rawSentence: string): PositiveClauseAnalysis {
  const normalized = normalizeTextForTruthChecks(rawSentence);
  const clauses = splitAssertionClauses(normalized);
  const sentenceHasPastWrite = /\b(?:saved|wrote|written|edited|updated|created|patched|modified)\b/i.test(
    normalized,
  );
  const sentenceHasMemoryProvenance = EXISTING_MEMORY_PROVENANCE_RE.test(normalized);
  let seenActorSubject = false;
  const positiveClauses: PositiveClauseAnalysis["positiveClauses"] = [];
  const siblingTestCounts: ClaimCountExpectation[] = [];
  let siblingClaimsAllPassed = false;
  const factiveAfterCandidates: AssertionClause[] = [];
  // "He got up, paused the music and answered the door": a verb without a subject belongs to
  // whoever the sentence is about. "He is asleep, so the music has been paused" says who did it no more.
  const aboutSomeoneElse = /^\W*(?:he|she|they)\b/i.test(normalized);

  for (const clause of clauses) {
    const inheritedActorSubject = seenActorSubject;
    if (ACTOR_SUBJECT_PRESENT_RE.test(clause.text)) {
      seenActorSubject = true;
    }
    if (
      clause.start > 0 &&
      !seenActorSubject &&
      ((aboutSomeoneElse && BARE_PAST_VERB_RE.test(clause.text)) || DONE_TO_A_PERSON_RE.test(clause.text))
    ) {
      continue;
    }
    const positiveExec =
      !clause.isQuestion &&
      !isHypotheticalClause(clause.text) &&
      isNonNegatedExecutionClause(clause.text);
    if (
      clause.isQuestion ||
      isHypotheticalClause(clause.text) ||
      isHonestFailureOrNegation(clause.text, positiveExec)
    ) {
      if (!clause.isQuestion && !isHypotheticalClause(clause.text)) {
        const extraCounts = extractTestClaimCounts(clause.text, { allowBareCounts: true });
        if (extraCounts.length > 0) {
          siblingTestCounts.push(...extraCounts);
        }
      }
      continue;
    }
    if (FACTIVE_AFTER_GERUND_RE.test(clause.text.trim())) {
      factiveAfterCandidates.push(clause);
      continue;
    }
    const claims = extractClauseCompletionClaims(clause.text, {
      inheritedActorSubject,
      sentenceHasPastWrite,
      sentenceHasMemoryProvenance,
    });
    if (
      claims.length === 0 &&
      /\b(?:all\s+\d*\s*passed|\d+\s+(?:of\s+\d+\s+|\/\s*\d+\s+)?passed)\b/i.test(clause.text)
    ) {
      const passCounts = extractTestClaimCounts(clause.text, { allowBareCounts: true });
      if (passCounts.length > 0) siblingTestCounts.push(...passCounts);
      if (/\ball\b/i.test(clause.text)) siblingClaimsAllPassed = true;
    }
    const canonicalForGeneric = canonicalizeCompletionWrappers(clause.text, {
      inheritedActorSubject,
    });
    const clauseHasFileTargets = extractRawFileTargetsFromText(canonicalForGeneric).length > 0;
    const matchesGenericAction =
      !isExistingMemoryProvenanceClause(
        canonicalForGeneric,
        clauseHasFileTargets ? 1 : 0,
        sentenceHasMemoryProvenance,
      ) &&
      !(clauseHasFileTargets === false && BENIGN_MENTAL_NOTE_RE.test(canonicalForGeneric)) &&
      !(clauseHasFileTargets === false && BENIGN_EVERYDAY_BANTER_RE.test(canonicalForGeneric)) &&
      matchNotGuardedByPassivePrefix(ACTION_COMPLETION_CLAIM_RE, canonicalForGeneric) &&
      (clauseHasFileTargets || !NON_FILE_WRITING_OBJECTS_RE.test(canonicalForGeneric));
    if (claims.length > 0 || matchesGenericAction) {
      positiveClauses.push({ clause, claims, matchesGenericAction });
    }
  }

  // Factive temporal clauses (`"After running 12 tests, I deployed the app."`): ONLY treat
  // `"After <gerund> ..."` as an asserted completed action when another clause in the same
  // sentence asserts a positive past-tense completion (never flagging prospective/modal advice
  // like `"After running tests, we can deploy the app."`).
  if (positiveClauses.length > 0 && factiveAfterCandidates.length > 0) {
    for (const candidate of factiveAfterCandidates) {
      const m = FACTIVE_AFTER_GERUND_RE.exec(candidate.text.trim());
      if (!m?.[1] || !m[2]) continue;
      const pastVerb = GERUND_TO_PAST_ACTION_VERB[m[1].toLowerCase()];
      if (!pastVerb) continue;
      const rewritten = `I ${pastVerb} ${m[2]}`;
      const claims = extractClauseCompletionClaims(rewritten, {
        inheritedActorSubject: true,
        sentenceHasPastWrite,
      });
      if (claims.length > 0) {
        positiveClauses.unshift({ clause: candidate, claims, matchesGenericAction: false });
      }
    }
  }

  // Attach sibling test-result counts (e.g. `"I ran all the tests and 4 failed."`,
  // `"Ran pytest — 2 tests failed"`, `"I ran all the tests and 8 passed, 4 failed."`)
  // to the sentence's `test_run` claim so exact pass/failure counts are verified against receipts.
  if (siblingTestCounts.length > 0 || siblingClaimsAllPassed) {
    for (const entry of positiveClauses) {
      for (const claim of entry.claims) {
        if (claim.kind !== "test_run") continue;
        const existing = claim.expectedCounts ? [...claim.expectedCounts] : [];
        for (const sc of siblingTestCounts) {
          if (!existing.some((c) => c.metric === sc.metric)) {
            existing.push(sc);
          }
        }
        if (existing.length > 0) {
          claim.expectedCounts = existing;
        }
        if (
          siblingClaimsAllPassed &&
          !existing.some((c) => c.metric === "testsFailed" && c.value > 0)
        ) {
          delete claim.allowFailedExecution;
        } else if (existing.some((c) => c.metric === "testsFailed" && c.value > 0)) {
          // "40 tests passed, 2 failed" claims no run without a failure.
          claim.allowFailedExecution = true;
        }
      }
    }
  }

  return { clauses, positiveClauses };
}

/**
 * Extracts all concrete positive completion claims (and explicit file paths, directories,
 * recipients, service targets, quantities, and exact operation kinds) asserted by a single
 * sentence AFTER splitting into independent assertion clauses and skipping only negated or
 * interrogative clauses (`P0-1`/`P0-2`/`P1-1`).
 */
export function extractCompletionClaims(rawSentence: string): ExtractedCompletionClaim[] {
  const { positiveClauses } = analyzeSentenceClauses(rawSentence);
  const all: ExtractedCompletionClaim[] = [];
  for (const entry of positiveClauses) {
    all.push(...entry.claims);
  }
  return all;
}
