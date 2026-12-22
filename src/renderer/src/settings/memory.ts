import type { MemoryKind } from "../../../core/memory.ts";
import type {
  MemoryManagerEntry,
  MemoryManagerSnapshot,
  MemorySetAsideEntry,
  ProjectWatchEntryView,
  ProjectWatchListSnapshotView,
  SettingsView,
} from "../../../shared/settings.ts";
import { bridge, element, stamp } from "./dom.ts";

let currentSnapshot: MemoryManagerSnapshot | null = null;
let currentProjectWatch: ProjectWatchListSnapshotView | null = null;
let projectWatchMount: {
  section: HTMLElement;
  list: HTMLUListElement;
  status: HTMLElement;
} | null = null;
let editingProjectId: string | null = null;
const expandedWhy = new Set<string>();
let editingId: string | null = null;
let searchQuery = "";
let filterKind = "all";

function stripIpcError(error: unknown, fallback: string): string {
  if (!(error instanceof Error)) return fallback;
  return error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "") || fallback;
}

function sourceLabel(source: MemoryManagerEntry["source"]): string {
  switch (source) {
    case "learned":
      return "Auto-learned";
    case "user-edited":
      return "Edited by you";
    case "imported":
      return "Imported";
    default:
      return "Saved in chat";
  }
}

/** How a set-aside note came to be set aside, in the words the list shows. */
function setAsideLabel(entry: MemorySetAsideEntry): string {
  const until = entry.keptUntil.slice(0, 10);
  if (entry.by === "dreaming") return `Set aside by dreaming — kept until ${until}`;
  if (entry.by === "conversation" || entry.by === "owner_edit") {
    return `Set aside when you corrected it — kept until ${until}`;
  }
  return `Set aside when you kept another note — kept until ${until}`;
}

/** The notes set aside (by dreaming, or by "Keep this one"), each with a Restore button. */
function renderSetAside(onView: (fresh: SettingsView) => void): void {
  const block = element("memory-set-aside-block");
  const list = element("memory-set-aside");
  const statusEl = element("memory-status");
  const entries = currentSnapshot?.setAside ?? [];
  block.hidden = entries.length === 0;
  list.replaceChildren(
    ...entries.map((entry) => {
      const item = document.createElement("li");
      const head = document.createElement("div");
      head.className = "mcp-head";
      const label = document.createElement("span");
      label.className = "why";
      label.textContent = `${setAsideLabel(entry)} · [${entry.id}]`;
      const restoreBtn = document.createElement("button");
      restoreBtn.type = "button";
      restoreBtn.className = "quiet";
      restoreBtn.textContent = "Restore";
      restoreBtn.addEventListener("click", () => {
        restoreBtn.disabled = true;
        void bridge
          .restoreSetAsideMemory(entry.id)
          .then((res) => {
            if (res.ok) {
              currentSnapshot = res.snapshot;
              onView(res.view);
              renderList(onView);
              stamp("Note restored");
            } else {
              statusEl.textContent = res.error;
              stamp("Could not restore note", true);
            }
          })
          .catch((err: unknown) => {
            statusEl.textContent = stripIpcError(err, "Could not restore note.");
          })
          // After a failure this button is still the one on the page: let it be tried again.
          .finally(() => {
            restoreBtn.disabled = false;
          });
      });
      head.append(label, restoreBtn);
      const body = document.createElement("div");
      body.textContent = entry.text;
      item.append(head, body);
      return item;
    }),
  );
}

function renderList(onView: (fresh: SettingsView) => void): void {
  const list = element("memory-list");
  const pathEl = element("memory-ownership-path");
  const statusEl = element("memory-status");

  renderSetAside(onView);
  if (!currentSnapshot) {
    list.replaceChildren();
    return;
  }

  pathEl.textContent = `Local file: ${currentSnapshot.memoryFile} · ${currentSnapshot.stats.pinned} pinned · ${currentSnapshot.stats.alwaysInPrompt} always in prompt`;

  const q = searchQuery.trim().toLowerCase();
  const visible = currentSnapshot.entries.filter((entry) => {
    if (filterKind === "pinned" && !entry.pinned) return false;
    if (filterKind === "review" && !entry.needsReview) return false;
    if (
      filterKind !== "all" &&
      filterKind !== "pinned" &&
      filterKind !== "review" &&
      entry.kind !== filterKind
    ) {
      return false;
    }
    if (!q) return true;
    return (
      entry.text.toLowerCase().includes(q) ||
      entry.id.toLowerCase().includes(q) ||
      entry.kind.toLowerCase().includes(q) ||
      entry.points.some((p) => p.toLowerCase().includes(q)) ||
      entry.whyRemembered.toLowerCase().includes(q)
    );
  });

  if (visible.length === 0) {
    const empty = document.createElement("li");
    const msg = document.createElement("span");
    msg.className = "why";
    msg.textContent =
      currentSnapshot.entries.length === 0
        ? "Nothing remembered yet. Notes she learns or you add will appear here."
        : "No memories match this filter.";
    empty.append(msg);
    list.replaceChildren(empty);
    return;
  }

  list.replaceChildren(
    ...visible.map((entry) => {
      const item = document.createElement("li");

      const head = document.createElement("div");
      head.className = "mcp-head";

      const badgeGroup = document.createElement("div");
      badgeGroup.className = "backup-actions";

      const kindBadge = document.createElement("span");
      kindBadge.className = "mcp-badge mcp-badge-off";
      kindBadge.textContent = entry.kind;
      badgeGroup.append(kindBadge);

      if (entry.pinned) {
        const pinBadge = document.createElement("span");
        pinBadge.className = "mcp-badge mcp-badge-ok";
        pinBadge.textContent = "Pinned";
        badgeGroup.append(pinBadge);
      }

      if (entry.needsReview) {
        const reviewBadge = document.createElement("span");
        reviewBadge.className = "mcp-badge mcp-badge-off";
        reviewBadge.textContent = "Needs your review";
        reviewBadge.title = `${entry.needsReview.question} (disagrees with ${entry.needsReview.conflictsWith.join(", ")})`;
        badgeGroup.append(reviewBadge);
      }

      const srcBadge = document.createElement("span");
      srcBadge.className = "why";
      srcBadge.textContent = `${sourceLabel(entry.source)} · [${entry.id}] · ${entry.updatedAt.slice(0, 10)}`;
      badgeGroup.append(srcBadge);

      head.append(badgeGroup);

      const actions = document.createElement("div");
      actions.className = "machine-actions";

      const pinBtn = document.createElement("button");
      pinBtn.type = "button";
      pinBtn.className = "quiet";
      pinBtn.textContent = entry.pinned ? "Unpin" : "Pin";
      pinBtn.addEventListener("click", () => {
        pinBtn.disabled = true;
        void bridge
          .pinMemory(entry.id, !entry.pinned)
          .then((res) => {
            if (res.ok) {
              currentSnapshot = res.snapshot;
              onView(res.view);
              renderList(onView);
              stamp(entry.pinned ? "Unpinned" : "Pinned to prompt");
            } else {
              statusEl.textContent = res.error;
              stamp("Could not update pin", true);
            }
          })
          .catch((err: unknown) => {
            statusEl.textContent = stripIpcError(err, "Could not update pin.");
          })
          // After a failure this button is still the one on the page: let it be tried again.
          .finally(() => {
            pinBtn.disabled = false;
          });
      });

      const whyBtn = document.createElement("button");
      whyBtn.type = "button";
      whyBtn.className = "quiet";
      whyBtn.textContent = expandedWhy.has(entry.id) ? "Hide why" : "Why?";
      whyBtn.addEventListener("click", () => {
        if (expandedWhy.has(entry.id)) expandedWhy.delete(entry.id);
        else expandedWhy.add(entry.id);
        renderList(onView);
      });

      const editBtn = document.createElement("button");
      editBtn.type = "button";
      editBtn.className = "quiet";
      editBtn.textContent = editingId === entry.id ? "Cancel edit" : "Correct";
      editBtn.addEventListener("click", () => {
        editingId = editingId === entry.id ? null : entry.id;
        renderList(onView);
      });

      const forgetBtn = document.createElement("button");
      forgetBtn.type = "button";
      forgetBtn.className = "danger";
      forgetBtn.textContent = "Forget";
      forgetBtn.addEventListener("click", () => {
        forgetBtn.disabled = true;
        void bridge
          .forgetMemory(entry.id)
          .then((res) => {
            if (res.ok) {
              expandedWhy.delete(entry.id);
              if (editingId === entry.id) editingId = null;
              currentSnapshot = res.snapshot;
              onView(res.view);
              renderList(onView);
              stamp("Memory forgotten");
            } else {
              statusEl.textContent = res.error;
              stamp("Could not forget note", true);
            }
          })
          .catch((err: unknown) => {
            statusEl.textContent = stripIpcError(err, "Could not forget memory.");
          })
          .finally(() => {
            forgetBtn.disabled = false;
          });
      });

      // A flagged note is settled by keeping it, keeping both, or correcting it ("Correct").
      const settleButtons = entry.needsReview
        ? (["keep", "both"] as const).map((choice) => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "quiet";
            btn.textContent = choice === "keep" ? "Keep this one" : "Keep both";
            btn.title =
              choice === "keep"
                ? "This note stands; the notes it disagrees with are set aside."
                : "Both stand; you won't be asked about them again unless one is edited.";
            btn.addEventListener("click", () => {
              btn.disabled = true;
              void bridge
                .resolveMemoryReview({ id: entry.id, choice })
                .then((res) => {
                  if (res.ok) {
                    currentSnapshot = res.snapshot;
                    onView(res.view);
                    renderList(onView);
                    stamp(choice === "keep" ? "Kept this note" : "Kept both notes");
                  } else {
                    statusEl.textContent = res.error;
                    stamp("Could not settle the review", true);
                  }
                })
                .catch((err: unknown) => {
                  statusEl.textContent = stripIpcError(err, "Could not settle the review.");
                })
                .finally(() => {
                  btn.disabled = false;
                });
            });
            return btn;
          })
        : [];

      actions.append(pinBtn, whyBtn, ...settleButtons, editBtn, forgetBtn);
      head.append(actions);
      item.append(head);

      if (editingId === entry.id) {
        const textArea = document.createElement("textarea");
        textArea.rows = 2;
        textArea.setAttribute("aria-label", "Memory note text");
        textArea.value = entry.text;

        let pointsArea: HTMLTextAreaElement | null = null;
        if (entry.kind === "topic" || entry.kind === "skill" || entry.points.length > 0) {
          pointsArea = document.createElement("textarea");
          pointsArea.rows = Math.min(6, Math.max(2, entry.points.length + 1));
          pointsArea.placeholder = "One key point or step per line";
          pointsArea.setAttribute("aria-label", "Key points or steps, one per line");
          pointsArea.value = entry.points.join("\n");
        }

        const saveRow = document.createElement("div");
        saveRow.className = "machine-actions";
        const saveBtn = document.createElement("button");
        saveBtn.type = "button";
        saveBtn.textContent = "Save correction";
        saveBtn.addEventListener("click", () => {
          const nextText = textArea.value.trim();
          if (!nextText) {
            statusEl.textContent = "Memory text cannot be empty.";
            return;
          }
          saveBtn.disabled = true;
          const nextPoints = pointsArea
            ? pointsArea.value
                .split(/\r?\n/)
                .map((line) => line.trim())
                .filter(Boolean)
            : undefined;
          void bridge
            .updateMemory({
              id: entry.id,
              text: nextText,
              ...(nextPoints !== undefined ? { points: nextPoints } : {}),
            })
            .then((res) => {
              if (res.ok) {
                editingId = null;
                currentSnapshot = res.snapshot;
                onView(res.view);
                renderList(onView);
                stamp("Memory updated");
              } else {
                statusEl.textContent = res.error;
                stamp("Update failed", true);
              }
            })
            .catch((err: unknown) => {
              statusEl.textContent = stripIpcError(err, "Could not update memory.");
            })
            .finally(() => {
              saveBtn.disabled = false;
            });
        });
        saveRow.append(saveBtn);
        item.append(textArea);
        if (pointsArea) item.append(pointsArea);
        item.append(saveRow);
      } else {
        const body = document.createElement("div");
        body.textContent = entry.text;
        item.append(body);

        if (entry.points.length > 0) {
          const pts = document.createElement("ul");
          pts.className = "mcp-tool-list";
          for (const point of entry.points) {
            const li = document.createElement("li");
            li.textContent = point;
            pts.append(li);
          }
          item.append(pts);
        }
      }

      if (expandedWhy.has(entry.id)) {
        const whyBox = document.createElement("p");
        whyBox.className = "why";
        whyBox.textContent = `Why she remembers this: ${entry.whyRemembered}`;
        item.append(whyBox);
      }

      return item;
    }),
  );
}

export function showDreamingStatus(view: SettingsView): void {
  const toggle = element<HTMLInputElement>("nightlyHygiene");
  const statusEl = element("dreaming-status");
  const enabled = view.dreaming?.enabled ?? view.tier10.nightlyHygiene === true;
  toggle.checked = enabled;
  const lastReport = view.dreaming?.lastReport;
  if (!enabled) {
    statusEl.textContent = "Off · local-only";
  } else if (view.dreaming?.running) {
    statusEl.textContent = "Running local memory consolidation…";
  } else if (lastReport) {
    statusEl.textContent = lastReport.ran
      ? `Last ran ${view.dreaming?.lastCheckedAt?.slice(0, 16) ?? "recently"} · merged ${lastReport.mergedGroups.length}, consolidated ${lastReport.edgesConsolidated} edge(s)`
      : `Enabled · ${lastReport.reason}`;
  } else {
    statusEl.textContent = "Enabled · waiting for idle AC window (local-only)";
  }
}

/** Says whether her notes are found by meaning or by their words, and offers the download. */
export function showRecallModelStatus(view: SettingsView): void {
  const statusEl = element("recall-model-status");
  const button = element<HTMLButtonElement>("recall-model-download");
  const state = view.semanticRoutingStatus ?? "unavailable";
  const failure = state === "unavailable" ? (view.recallModelFailure ?? null) : null;
  statusEl.textContent =
    state === "ready"
      ? "Ready · notes are found by meaning (multilingual-e5-small, on this computer)."
      : state === "downloading"
        ? "Loading (the first time, downloading) · notes are found by their words meanwhile."
        : state === "not-downloaded"
          ? "Not downloaded · notes are found by their words only. Nothing is fetched until you allow it."
          : view.recallModelDownloadAllowed === true
            ? "Not loaded yet · it loads (or downloads) the next time she looks something up."
            : "On this computer · it loads the next time she looks something up.";
  if (failure !== null) {
    statusEl.textContent = `Could not load it (${failure}) · notes are found by their words. Try again below.`;
  }
  button.hidden = state !== "not-downloaded" && failure === null;
  // The size asked about is the model's pinned size, as the helper-model list shows it.
  const recall = view.helperModels?.find((model) => model.key === "recall");
  if (recall) {
    button.textContent = `Download recall model (about ${recall.sizeMb} MB from Hugging Face)`;
  }
}

export function refreshMemoryManager(onView: (fresh: SettingsView) => void): void {
  void bridge
    .listMemories()
    .then((snapshot) => {
      currentSnapshot = snapshot;
      renderList(onView);
    })
    .catch((error: unknown) => {
      element("memory-status").textContent = stripIpcError(error, "Could not load memories.");
    });
  refreshProjectWatch();
}

function ensureProjectWatchSection(): {
  section: HTMLElement;
  list: HTMLUListElement;
  status: HTMLElement;
} | null {
  if (
    projectWatchMount &&
    projectWatchMount.section.isConnected &&
    projectWatchMount.section.ownerDocument === document
  ) {
    return projectWatchMount;
  }

  const existing = document.querySelector<HTMLElement>('section[data-project-watch="true"]');
  if (existing) {
    const existingList = existing.querySelector<HTMLUListElement>(
      'ul[data-project-watch-list="true"]',
    );
    const existingStatus = existing.querySelector<HTMLElement>(
      'span[data-project-watch-status="true"]',
    );
    if (existingList && existingStatus) {
      projectWatchMount = { section: existing, list: existingList, status: existingStatus };
      return projectWatchMount;
    }
  }

  const anchor =
    document.getElementById("memory-set-aside-block") ?? document.getElementById("memory-list");
  const parent = anchor?.parentElement;
  if (!anchor || !parent) return null;

  const section = document.createElement("section");
  section.id = "project-watch-section";
  section.className = "project-watch-section";
  section.dataset["projectWatch"] = "true";

  const heading = document.createElement("h3");
  heading.textContent = "Tracked projects & build targets";
  const note = document.createElement("p");
  note.className = "note";
  note.textContent =
    "Inspect and edit which project path, git branch, commit, target, and build outcome Astra is tracking. Same-named workspaces stay separated by canonical path.";

  const addForm = document.createElement("form");
  addForm.id = "project-watch-add-form";
  addForm.className = "machine-form";
  addForm.autocomplete = "off";

  const formRow = document.createElement("div");
  formRow.className = "backup-actions";

  const pathInput = document.createElement("input");
  pathInput.id = "project-watch-path";
  pathInput.type = "text";
  pathInput.placeholder = "Canonical project path (e.g. /ws-a/OrionGame)";
  pathInput.setAttribute("aria-label", "Canonical project path");

  const branchInput = document.createElement("input");
  branchInput.id = "project-watch-branch";
  branchInput.type = "text";
  branchInput.placeholder = "Branch (e.g. main)";
  branchInput.setAttribute("aria-label", "Project branch");

  const targetInput = document.createElement("input");
  targetInput.id = "project-watch-target";
  targetInput.type = "text";
  targetInput.placeholder = "Target (e.g. Server)";
  targetInput.setAttribute("aria-label", "Project build target");

  const addBtn = document.createElement("button");
  addBtn.id = "project-watch-add-submit";
  addBtn.type = "submit";
  addBtn.textContent = "Track project";

  formRow.append(pathInput, branchInput, targetInput, addBtn);
  addForm.append(formRow);

  const status = document.createElement("span");
  status.id = "project-watch-status";
  status.className = "why";
  status.dataset["projectWatchStatus"] = "true";
  status.setAttribute("role", "status");
  status.setAttribute("aria-live", "polite");

  const list = document.createElement("ul");
  list.id = "project-watch-list";
  list.className = "machines";
  list.dataset["projectWatchList"] = "true";

  addForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const canonicalPath = pathInput.value.trim();
    if (!canonicalPath) {
      status.textContent = "Enter a project path before tracking.";
      return;
    }
    const pw = bridge.projectWatch;
    if (!pw) return;
    addBtn.disabled = true;
    void pw
      .select({
        canonicalPath,
        ...(branchInput.value.trim() ? { branch: branchInput.value.trim() } : {}),
        ...(targetInput.value.trim() ? { selectedTarget: targetInput.value.trim() } : {}),
      })
      .then((res) => {
        if (res.ok) {
          pathInput.value = "";
          branchInput.value = "";
          targetInput.value = "";
          status.textContent = "";
          stamp("Project tracked");
          refreshProjectWatch();
        } else {
          status.textContent = res.reason ?? "Could not track project.";
          stamp("Could not track project", true);
        }
      })
      .catch((err: unknown) => {
        status.textContent = stripIpcError(err, "Could not track project.");
      })
      .finally(() => {
        addBtn.disabled = false;
      });
  });

  section.append(heading, note, addForm, status, list);
  anchor.insertAdjacentElement("afterend", section);
  projectWatchMount = { section, list, status };
  return projectWatchMount;
}

function renderProjectWatchItem(
  project: ProjectWatchEntryView,
  selectedProjectId: string | null,
  statusEl: HTMLElement,
): HTMLLIElement {
  const item = document.createElement("li");
  item.dataset["projectId"] = project.projectId;

  const head = document.createElement("div");
  head.className = "mcp-head";

  const badges = document.createElement("div");
  badges.className = "backup-actions";

  const nameBadge = document.createElement("strong");
  nameBadge.textContent = project.displayName;
  badges.append(nameBadge);

  if (project.projectId === selectedProjectId) {
    const activeBadge = document.createElement("span");
    activeBadge.className = "mcp-badge mcp-badge-ok";
    activeBadge.textContent = "Active";
    badges.append(activeBadge);
  }

  const meta = document.createElement("span");
  meta.className = "why";
  meta.textContent = `${project.canonicalPath} · branch: ${project.branch || "(unset)"} · commit: ${project.commitSha || "(unset)"} · target: ${project.selectedTarget || "(none)"} · ${project.quietDuringGame ? "quiet in game" : "alerts in game"}`;
  badges.append(meta);
  head.append(badges);

  const actions = document.createElement("div");
  actions.className = "machine-actions";
  const pw = bridge.projectWatch;

  if (project.projectId !== selectedProjectId && pw) {
    const selectBtn = document.createElement("button");
    selectBtn.type = "button";
    selectBtn.className = "quiet";
    selectBtn.textContent = "Select";
    selectBtn.addEventListener("click", () => {
      selectBtn.disabled = true;
      void pw
        .select({ projectId: project.projectId })
        .then(() => {
          stamp(`Selected ${project.displayName}`);
          refreshProjectWatch();
        })
        .catch((err: unknown) => {
          statusEl.textContent = stripIpcError(err, "Could not select project.");
        })
        .finally(() => {
          selectBtn.disabled = false;
        });
    });
    actions.append(selectBtn);
  }

  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "quiet";
  editBtn.textContent = editingProjectId === project.projectId ? "Cancel edit" : "Edit";
  editBtn.addEventListener("click", () => {
    editingProjectId = editingProjectId === project.projectId ? null : project.projectId;
    renderProjectWatchSection();
  });
  actions.append(editBtn);

  if (pw) {
    const forgetBtn = document.createElement("button");
    forgetBtn.type = "button";
    forgetBtn.className = "danger";
    forgetBtn.textContent = "Forget";
    forgetBtn.addEventListener("click", () => {
      forgetBtn.disabled = true;
      void pw
        .forget({ projectId: project.projectId })
        .then((res) => {
          if (res.ok) {
            if (editingProjectId === project.projectId) editingProjectId = null;
            stamp("Tracked project forgotten");
            refreshProjectWatch();
          } else {
            statusEl.textContent = res.reason ?? "Could not forget project.";
          }
        })
        .catch((err: unknown) => {
          statusEl.textContent = stripIpcError(err, "Could not forget project.");
        })
        .finally(() => {
          forgetBtn.disabled = false;
        });
    });
    actions.append(forgetBtn);
  }

  head.append(actions);
  item.append(head);

  if (project.userNotes) {
    const notesEl = document.createElement("p");
    notesEl.className = "why";
    notesEl.textContent = `Notes: ${project.userNotes}`;
    item.append(notesEl);
  }

  const targetEntries = Object.entries(project.targets);
  if (targetEntries.length > 0) {
    const targetList = document.createElement("ul");
    targetList.className = "mcp-tool-list";
    for (const [targetName, target] of targetEntries) {
      const li = document.createElement("li");
      const errLoc = target.firstError?.file
        ? `${target.firstError.file}:${target.firstError.line}`
        : "";
      const errDetail = target.firstError
        ? ` — ${errLoc ? `${errLoc} ` : ""}${target.firstError.message}`
        : "";
      const alertState = target.alertId
        ? target.alertRetired
          ? " [alert retired]"
          : " [alert active]"
        : "";
      li.textContent = `${targetName}: ${target.status} (rev ${target.buildRevision})${alertState} · ${target.outcome}${errDetail}`;
      if (target.status === "failed" && !target.alertRetired && target.alertId && pw) {
        const retireBtn = document.createElement("button");
        retireBtn.type = "button";
        retireBtn.className = "quiet";
        retireBtn.textContent = "Retire alert";
        retireBtn.addEventListener("click", () => {
          retireBtn.disabled = true;
          void pw
            .retireAlert({
              projectId: project.projectId,
              targetName,
              alertId: target.alertId ?? undefined,
            })
            .then(() => {
              stamp(`Retired ${targetName} alert`);
              refreshProjectWatch();
            })
            .catch((err: unknown) => {
              statusEl.textContent = stripIpcError(err, "Could not retire alert.");
            })
            .finally(() => {
              retireBtn.disabled = false;
            });
        });
        li.append(" ", retireBtn);
      }
      targetList.append(li);
    }
    item.append(targetList);
  }

  if (editingProjectId === project.projectId && pw) {
    const editBox = document.createElement("div");
    editBox.className = "backup-actions";

    const branchField = document.createElement("input");
    branchField.type = "text";
    branchField.placeholder = "Branch";
    branchField.setAttribute("aria-label", "Project branch");
    branchField.value = project.branch;

    const commitField = document.createElement("input");
    commitField.type = "text";
    commitField.placeholder = "Commit SHA";
    commitField.setAttribute("aria-label", "Project commit SHA");
    commitField.value = project.commitSha;

    const targetField = document.createElement("input");
    targetField.type = "text";
    targetField.placeholder = "Selected target";
    targetField.setAttribute("aria-label", "Selected project target");
    targetField.value = project.selectedTarget ?? "";

    const notesField = document.createElement("input");
    notesField.type = "text";
    notesField.placeholder = "User notes";
    notesField.value = project.userNotes;

    const quietLabel = document.createElement("label");
    quietLabel.className = "machine-look";
    const quietInput = document.createElement("input");
    quietInput.type = "checkbox";
    quietInput.checked = project.quietDuringGame;
    const quietText = document.createElement("span");
    quietText.textContent = "Quiet during game";
    quietLabel.append(quietInput, quietText);

    const saveBtn = document.createElement("button");
    saveBtn.type = "button";
    saveBtn.textContent = "Save project";
    saveBtn.addEventListener("click", () => {
      saveBtn.disabled = true;
      void pw
        .updateMemory({
          projectId: project.projectId,
          branch: branchField.value.trim(),
          commitSha: commitField.value.trim(),
          selectedTarget: targetField.value.trim() || null,
          quietDuringGame: quietInput.checked,
          userNotes: notesField.value.trim(),
        })
        .then((res) => {
          if (res.ok) {
            editingProjectId = null;
            stamp("Project memory updated");
            refreshProjectWatch();
          } else {
            statusEl.textContent = res.reason ?? "Could not update project memory.";
          }
        })
        .catch((err: unknown) => {
          statusEl.textContent = stripIpcError(err, "Could not update project memory.");
        })
        .finally(() => {
          saveBtn.disabled = false;
        });
    });

    editBox.append(branchField, commitField, targetField, notesField, quietLabel, saveBtn);
    item.append(editBox);
  }

  return item;
}

export function renderProjectWatchSection(snapshot?: ProjectWatchListSnapshotView | null): void {
  if (snapshot !== undefined) currentProjectWatch = snapshot;
  const mounted = ensureProjectWatchSection();
  if (!mounted) return;
  const { list, status } = mounted;
  const data = currentProjectWatch;
  if (!data || data.projects.length === 0) {
    const empty = document.createElement("li");
    const msg = document.createElement("span");
    msg.className = "why";
    msg.textContent =
      "No projects tracked yet. Watched Unreal/toolchain projects and their targets will appear here.";
    empty.append(msg);
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(
    ...data.projects.map((proj) => renderProjectWatchItem(proj, data.selectedProjectId, status)),
  );
}

export function refreshProjectWatch(): void {
  const pw = bridge.projectWatch;
  if (!pw) return;
  void pw
    .list()
    .then((snapshot) => {
      currentProjectWatch = snapshot;
      renderProjectWatchSection(snapshot);
    })
    .catch((error: unknown) => {
      const mounted = ensureProjectWatchSection();
      if (mounted) {
        mounted.status.textContent = stripIpcError(error, "Could not load tracked projects.");
      }
    });
}

export function wireMemoryManager(onView: (fresh: SettingsView) => void): void {
  const recallButton = element<HTMLButtonElement>("recall-model-download");
  recallButton.addEventListener("click", () => {
    recallButton.disabled = true;
    void bridge
      .allowRecallModel()
      .then((fresh) => {
        onView(fresh);
        stamp("Downloading the recall model");
      })
      .catch((err: unknown) => {
        element("recall-model-status").textContent = stripIpcError(
          err,
          "Could not start the recall model download.",
        );
      })
      .finally(() => {
        recallButton.disabled = false;
      });
  });

  const dreamToggle = element<HTMLInputElement>("nightlyHygiene");
  dreamToggle.addEventListener("change", () => {
    void bridge
      .save({ tier10: { nightlyHygiene: dreamToggle.checked } })
      .then((fresh) => {
        onView(fresh);
        stamp(dreamToggle.checked ? "Idle dreaming enabled" : "Idle dreaming disabled");
      })
      .catch((err: unknown) => {
        element("dreaming-status").textContent = stripIpcError(err, "Could not update dreaming setting.");
      });
  });

  const dreamRunBtn = element<HTMLButtonElement>("dreaming-run-btn");
  dreamRunBtn.addEventListener("click", () => {
    dreamRunBtn.disabled = true;
    void bridge
      .runDreamingNow()
      .then((res) => {
        if (res.ok) {
          onView(res.view);
          element("dreaming-status").textContent = res.report.ran
            ? `Ran local dreaming pass (merged ${res.report.mergedGroups.length}, edges ${res.report.edgesConsolidated}).`
            : res.report.reason;
          stamp(res.report.ran ? "Dreaming pass complete" : "Dreaming deferred");
        } else {
          element("dreaming-status").textContent = res.error;
          stamp("Dreaming check failed", true);
        }
      })
      .catch((err: unknown) => {
        element("dreaming-status").textContent = stripIpcError(err, "Could not run dreaming check.");
      })
      .finally(() => {
        dreamRunBtn.disabled = false;
      });
  });

  const searchInput = element<HTMLInputElement>("memory-search");
  searchInput.addEventListener("input", () => {
    searchQuery = searchInput.value;
    renderList(onView);
  });

  const filterSelect = element<HTMLSelectElement>("memory-filter-kind");
  filterSelect.addEventListener("change", () => {
    filterKind = filterSelect.value;
    renderList(onView);
  });

  const addForm = element<HTMLFormElement>("memory-add-form");
  addForm.addEventListener("submit", (event) => {
    event.preventDefault();
    const kind = element<HTMLSelectElement>("memory-add-kind").value as MemoryKind;
    const textInput = element<HTMLInputElement>("memory-add-text");
    const pinInput = element<HTMLInputElement>("memory-add-pin");
    const submitBtn = element<HTMLButtonElement>("memory-add-submit");
    const statusEl = element("memory-status");
    const text = textInput.value.trim();
    if (!text) {
      statusEl.textContent = "Type a note before saving.";
      return;
    }
    submitBtn.disabled = true;
    statusEl.textContent = "";
    void bridge
      .addMemory({ kind, text, pinned: pinInput.checked })
      .then((res) => {
        if (res.ok) {
          textInput.value = "";
          pinInput.checked = false;
          currentSnapshot = res.snapshot;
          onView(res.view);
          renderList(onView);
          stamp("Memory saved");
        } else {
          statusEl.textContent = res.error;
          stamp("Could not save note", true);
        }
      })
      .catch((err: unknown) => {
        statusEl.textContent = stripIpcError(err, "Could not save memory.");
      })
      .finally(() => {
        submitBtn.disabled = false;
      });
  });
}
