import type { Lesson } from "../../../core/lessonTypes.ts";
import type { LessonDraft } from "../../../core/lessons.ts";
import { bridge, element, ipcErrorText, stamp } from "./dom.ts";

/**
 * The Lessons section: what he wrote, how each went, and the editor. Saving is the review:
 * "Save" runs every check a save runs and shows the lesson as it would be stored (its text
 * cleaned, its folder the real one), or the refusal; "Save this lesson" stores what was shown.
 * Everything he typed is set as text, never as markup.
 */

interface StepFields {
  id?: string;
  title: string;
  instruction: string;
  control: string;
}

const NO_CHECK_LINE = "She won't be able to check the result, so she will ask you";

let steps: StepFields[] = [];
let editingId: string | null = null;
let pending: LessonDraft | null = null;

/** The last part of a folder path, as she names it aloud. */
function lastPart(folder: string): string {
  const parts = folder.split(/[\\/]+/).filter((part) => part !== "");
  return parts[parts.length - 1] ?? folder;
}

/**
 * How it went, from the last attempt that ran to its end. His "yes" is his word, not a check,
 * so it reads "not checked". A practice he stopped part-way counts toward nothing.
 */
export function lessonRecordLine(lesson: Lesson): string {
  const done = lesson.attempts.filter((attempt) => attempt.ended === "done");
  const last = done[done.length - 1];
  if (!last) return "not practised yet";
  const result =
    last.check === "passed"
      ? "it worked"
      : last.check === "failed" || last.check === "said-no"
        ? "it didn't"
        : "not checked";
  return `${done.length} ${done.length === 1 ? "practice" : "practices"} · last: ${result}`;
}

function lessonDetailLine(lesson: Lesson): string {
  const count = `${lesson.steps.length} ${lesson.steps.length === 1 ? "step" : "steps"}`;
  const check = lesson.outcome
    ? `checks for ${lesson.outcome.pattern} in ${lastPart(lesson.outcome.folder)}`
    : "no check";
  return `${count} · ${check}`;
}

function button(text: string, className: string, label?: string): HTMLButtonElement {
  const made = document.createElement("button");
  made.type = "button";
  made.className = className;
  made.textContent = text;
  if (label) made.setAttribute("aria-label", label);
  return made;
}

const note = (): HTMLElement => element("lessons-note");

function renderList(lessons: Lesson[]): void {
  element("lessons-list").replaceChildren(
    ...lessons.map((lesson) => {
      const item = document.createElement("li");
      const what = document.createElement("span");
      what.textContent = `${lesson.name} · ${lessonDetailLine(lesson)}`;
      const record = document.createElement("span");
      record.className = "why";
      record.textContent = lessonRecordLine(lesson);
      const practise = button("Practise", "", `Practise ${lesson.name}`);
      practise.addEventListener("click", () => {
        note().textContent = "";
        // One start per press: a double click would start a second practice over the first.
        practise.disabled = true;
        void bridge
          .practiseLesson(lesson.id)
          .then(
            (reply) => {
              note().textContent = reply.started ? "Practice started." : reply.reason;
            },
            (error: unknown) => {
              note().textContent = ipcErrorText(error, "The practice did not start.");
            },
          )
          .finally(() => {
            practise.disabled = false;
          });
      });
      const edit = button("Edit", "quiet", `Edit ${lesson.name}`);
      edit.addEventListener("click", () => openForm(lesson));
      const reset = button("Reset", "quiet", `Reset ${lesson.name}`);
      reset.addEventListener("click", () => changeList(bridge.resetLesson(lesson.id)));
      const remove = button("Delete", "danger", `Delete ${lesson.name}`);
      remove.addEventListener("click", () => changeList(bridge.deleteLesson(lesson.id)));
      item.append(what, record, practise, edit, reset, remove);
      return item;
    }),
  );
  element<HTMLButtonElement>("lessons-delete-all").hidden = lessons.length === 0;
}

function changeList(change: Promise<Lesson[]>): void {
  note().textContent = "";
  void change.then(renderList, (error: unknown) => {
    note().textContent = ipcErrorText(error, "That did not work.");
  });
}

/** Draws the lessons as they now are; called whenever the page is redrawn. */
export function showLessons(): void {
  void bridge.listLessons().then(renderList, (error: unknown) => {
    note().textContent = ipcErrorText(error, "Lessons could not be read.");
  });
}

function stepField(
  className: string,
  value: string,
  max: number,
  placeholder: string,
  onChange: (text: string) => void,
): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "text";
  input.className = className;
  input.maxLength = max;
  input.placeholder = placeholder;
  input.setAttribute("aria-label", placeholder || "Lesson text");
  input.value = value;
  input.addEventListener("input", () => onChange(input.value));
  input.addEventListener("change", () => onChange(input.value));
  return input;
}

function renderSteps(): void {
  element("lesson-steps").replaceChildren(
    ...steps.map((step, index) => {
      const item = document.createElement("li");
      const up = button("Up", "quiet lesson-step-up", `Move step ${index + 1} up`);
      up.disabled = index === 0;
      up.addEventListener("click", () => moveStep(index, -1));
      const down = button("Down", "quiet lesson-step-down", `Move step ${index + 1} down`);
      down.disabled = index === steps.length - 1;
      down.addEventListener("click", () => moveStep(index, 1));
      const remove = button("Remove", "quiet lesson-step-remove", `Remove step ${index + 1}`);
      remove.addEventListener("click", () => {
        steps.splice(index, 1);
        renderSteps();
      });
      item.append(
        stepField("lesson-step-title", step.title, 80, "Small hint, such as: Open File", (text) => {
          step.title = text;
        }),
        stepField("lesson-step-instruction", step.instruction, 280, "The full help", (text) => {
          step.instruction = text;
        }),
        stepField("lesson-step-control", step.control, 80, "Control name (optional)", (text) => {
          step.control = text;
        }),
        up,
        down,
        remove,
      );
      return item;
    }),
  );
}

function moveStep(index: number, by: -1 | 1): void {
  const other = steps[index + by];
  const here = steps[index];
  if (!other || !here) return;
  steps[index] = other;
  steps[index + by] = here;
  renderSteps();
}

function syncCheckFields(): void {
  element("lesson-check-fields").hidden = !element<HTMLInputElement>("lesson-check").checked;
}

function showReview(show: boolean): void {
  element("lesson-review").hidden = !show;
  element("lesson-form").hidden = show;
}

function openForm(lesson: Lesson | null): void {
  editingId = lesson?.id ?? null;
  pending = null;
  steps = lesson
    ? lesson.steps.map((step) => ({
        id: step.id,
        title: step.title,
        instruction: step.instruction,
        control: step.control ?? "",
      }))
    : [{ title: "", instruction: "", control: "" }];
  element<HTMLInputElement>("lesson-name").value = lesson?.name ?? "";
  element<HTMLInputElement>("lesson-app").value = lesson?.app ?? "";
  element<HTMLInputElement>("lesson-check").checked = Boolean(lesson?.outcome);
  element<HTMLInputElement>("lesson-folder").value = lesson?.outcome?.folder ?? "";
  element<HTMLInputElement>("lesson-pattern").value = lesson?.outcome?.pattern ?? "";
  element("lesson-form-note").textContent = "";
  syncCheckFields();
  renderSteps();
  showReview(false);
  element("lesson-form").hidden = false;
}

function closeForm(): void {
  pending = null;
  editingId = null;
  element("lesson-form").hidden = true;
  element("lesson-review").hidden = true;
}

/** The lesson as typed. The store, not the page, decides whether it is acceptable. */
function draftFromForm(): LessonDraft {
  const app = element<HTMLInputElement>("lesson-app").value.trim();
  const checked = element<HTMLInputElement>("lesson-check").checked;
  return {
    name: element<HTMLInputElement>("lesson-name").value,
    ...(app ? { app } : {}),
    steps: steps.map((step) => ({
      ...(step.id ? { id: step.id } : {}),
      title: step.title,
      instruction: step.instruction,
      ...(step.control.trim() ? { control: step.control.trim() } : {}),
    })),
    outcome: checked
      ? {
          folder: element<HTMLInputElement>("lesson-folder").value.trim(),
          pattern: element<HTMLInputElement>("lesson-pattern").value.trim(),
        }
      : null,
  };
}

function renderReview(draft: LessonDraft): void {
  const heading = document.createElement("p");
  heading.textContent = draft.app ? `${draft.name} (in ${draft.app})` : draft.name;
  const list = document.createElement("ol");
  for (const step of draft.steps) {
    const item = document.createElement("li");
    const title = document.createElement("strong");
    title.textContent = step.title;
    const help = document.createElement("span");
    help.textContent = ` ${step.instruction}`;
    item.append(title, help);
    list.append(item);
  }
  const result = document.createElement("p");
  result.textContent = draft.outcome
    ? `She will look in ${draft.outcome.folder} for a new file matching ${draft.outcome.pattern}`
    : NO_CHECK_LINE;
  element("lesson-review-text").replaceChildren(heading, list, result);
}

/** Wires the list and its form, once their page is there. */
export function wireLessons(): void {
  element("lessons-new").addEventListener("click", () => openForm(null));
  element("lesson-cancel").addEventListener("click", closeForm);
  element("lesson-step-add").addEventListener("click", () => {
    steps.push({ title: "", instruction: "", control: "" });
    renderSteps();
  });
  element("lesson-check").addEventListener("change", syncCheckFields);
  element("lesson-folder-pick").addEventListener("click", () => {
    void bridge.pickLessonFolder().then(
      (picked) => {
        if (picked) element<HTMLInputElement>("lesson-folder").value = picked;
      },
      (error: unknown) => {
        element("lesson-form-note").textContent = ipcErrorText(error, "The folder was not picked.");
      },
    );
  });

  element<HTMLFormElement>("lesson-form").addEventListener("submit", (event) => {
    event.preventDefault();
    pending = null;
    element("lesson-form-note").textContent = "";
    const review = element<HTMLButtonElement>("lesson-review-btn");
    review.disabled = true;
    bridge
      .reviewLesson(draftFromForm(), editingId ?? undefined)
      .then(
        (cleaned) => {
          pending = cleaned;
          renderReview(cleaned);
          showReview(true);
        },
        (error: unknown) => {
          // Refused before the summary: what he typed stays, so he can mend it.
          element("lesson-form-note").textContent = ipcErrorText(error, "That did not work.");
        },
      )
      .finally(() => {
        review.disabled = false;
      });
  });

  element("lesson-review-back").addEventListener("click", () => showReview(false));

  element("lesson-save-confirm").addEventListener("click", () => {
    const draft = pending;
    if (!draft) return;
    const confirm = element<HTMLButtonElement>("lesson-save-confirm");
    confirm.disabled = true;
    bridge
      .saveLesson(draft, editingId ?? undefined)
      .then(
        (lessons) => {
          renderList(lessons);
          closeForm();
          stamp("Lesson saved");
        },
        (error: unknown) => {
          // What he typed stays, so he can mend it.
          showReview(false);
          element("lesson-form-note").textContent = ipcErrorText(error, "That did not work.");
        },
      )
      .finally(() => {
        confirm.disabled = false;
      });
  });

  element("lessons-delete-all").addEventListener("click", () => {
    changeList(bridge.deleteAllLessons());
  });
}
