import type { MemoryKind } from "../../../core/memory.ts";
import type {
  MemoryManagerEntry,
  MemoryManagerSnapshot,
  MemorySetAsideEntry,
  SettingsView,
} from "../../../shared/settings.ts";
import { bridge, element, stamp } from "./dom.ts";

let currentSnapshot: MemoryManagerSnapshot | null = null;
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
  return entry.by === "dreaming"
    ? `Set aside by dreaming — kept until ${until}`
    : `Set aside when you kept another note — kept until ${until}`;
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
        textArea.value = entry.text;

        let pointsArea: HTMLTextAreaElement | null = null;
        if (entry.kind === "topic" || entry.kind === "skill" || entry.points.length > 0) {
          pointsArea = document.createElement("textarea");
          pointsArea.rows = Math.min(6, Math.max(2, entry.points.length + 1));
          pointsArea.placeholder = "One key point or step per line";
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

  const syncStatusEl = document.getElementById("sync-summary-status");
  if (syncStatusEl && view.sync) {
    const listenerState = view.sync.listenerRunning
      ? `listener ${view.sync.listenerUrl ?? "on"}`
      : view.sync.listenerEnabled
        ? "listener enabled (stopped)"
        : "/sync listener off by default";
    const initLabel = view.sync.initialized
      ? `Active (${view.sync.nodeId ?? "local"})`
      : "Lazy (not initialized)";
    syncStatusEl.textContent = `${initLabel} · ${view.sync.pairedPeers} paired peer(s) · ${view.sync.recordCount} record(s) · ${listenerState}`;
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
