import { formatAttachedPrompt } from "../../../shared/dropPrompt.ts";
import type {
  AichanBridge,
  DroppedAttachment,
  Senses,
  VoiceEvent,
  VoiceState,
} from "../../../shared/ipc.ts";
import type { SaidWaiting } from "../conversation.ts";
import type { Stage } from "../stage.ts";
import type { FailureWords } from "../../../shared/plainWords.ts";
import type { UserAttention } from "../userAttention.ts";
import type { VoiceIO } from "../voice.ts";
import { giveFocus } from "./giveFocus.ts";

export interface InputAndDropController {
  growInput(): void;
  openAsk(): void;
  closeAsk(): void;
  /** Opens or folds the examples of what he can ask. */
  showIdeas(open: boolean): void;
  renderAttachments(): void;
  sendMessage(text: string): void;
  /** Says it to her as it stands, and leaves alone what he is writing. */
  say(message: string): void;
  renderChips(): void;
}

/** Her brain stays awake far longer than this once it is up. */
const MESSAGE_COMING_EVERY_MS = 30_000;

export function createInputAndDropController(ctx: {
  bridge: AichanBridge;
  askForm: HTMLFormElement;
  askInput: HTMLTextAreaElement;
  askAttach: HTMLButtonElement;
  askFiles: HTMLInputElement;
  attachmentsContainer: HTMLElement;
  chips: HTMLElement;
  ideasToggle: HTMLButtonElement;
  caution: HTMLElement;
  pendingAttachments: DroppedAttachment[];
  saidWaiting: SaidWaiting;
  userAttention: UserAttention;
  isLogOpen: () => boolean;
  isBalloonOpen: () => boolean;
  isBusy: () => boolean;
  hasPendingPermission: () => boolean;
  getSenses: () => Senses | null;
  getLastProactiveReplyAt: () => number | null;
  clearLastProactiveReplyAt: () => void;
  setLastTypedAt: (ms: number) => void;
  nextTypedSent: () => number;
  clearApprovalBudgetPaused: () => void;
  setHeard: (text: string | null, raw?: string) => void;
  setReply: (text: string, isError?: boolean) => void;
  showBalloon: () => void;
  hideBalloon: () => void;
  openLog: () => void;
  closeLog: () => void;
  answerPermission: (decision: "deny", via: "escape") => void;
  updateLayout: () => void;
  /** Takes the focus when the box closes and what had it before is gone. */
  focusAfter: HTMLElement;
}): InputAndDropController {
  const {
    bridge,
    askForm,
    askInput,
    askAttach,
    askFiles,
    attachmentsContainer,
    chips,
    ideasToggle,
    caution,
    pendingAttachments,
    saidWaiting,
    userAttention,
  } = ctx;
  const sentBefore: string[] = [];
  let recallIndex = -1;

  let measuredWidth = 0;
  function growInput(): void {
    measuredWidth = askInput.clientWidth;
    askInput.style.height = "auto";
    askInput.style.height = `${Math.min(askInput.scrollHeight, 116)}px`;
    askForm.dataset["typing"] = String(askInput.value.trim() !== "");
    ctx.updateLayout();
  }

  // Her window grows after the box opens: what took two rows may need one then.
  new ResizeObserver(() => {
    if (askInput.clientWidth !== measuredWidth) growInput();
  }).observe(askInput);

  /** What had the focus before he went to the message box. */
  let openedFrom: Element | null = null;

  function openAsk(): void {
    if (askForm.hidden) openedFrom = document.activeElement;
    // The examples are for a box that opens by itself, not under something he is reading.
    if (askForm.hidden) showIdeas(!ctx.isBalloonOpen());
    askForm.hidden = false;
    growInput();
    askInput.focus();
    ctx.updateLayout();
    messageComing();
  }

  let saidComingAt = Number.NEGATIVE_INFINITY;
  /** Tells the app a message is coming, at most every so often while he types. */
  function messageComing(): void {
    const now = performance.now();
    if (now - saidComingAt < MESSAGE_COMING_EVERY_MS) return;
    saidComingAt = now;
    bridge.messageComing?.();
  }

  function closeAsk(): void {
    if (ctx.isLogOpen()) return; // in the panel the box is always there
    const hadFocus = askForm.contains(document.activeElement);
    askForm.hidden = true;
    ctx.updateLayout();
    if (hadFocus) giveFocus(openedFrom, ctx.focusAfter);
  }

  function renderAttachments(): void {
    attachmentsContainer.hidden = pendingAttachments.length === 0;
    attachmentsContainer.replaceChildren(
      ...pendingAttachments.map((att, idx) => {
        const chip = document.createElement("span");
        chip.className = "attachment-chip";
        chip.title = att.path;
        const label = document.createElement("span");
        label.textContent = att.name;
        const rm = document.createElement("button");
        rm.type = "button";
        rm.className = "attachment-remove";
        rm.textContent = "×";
        rm.setAttribute("aria-label", `Remove ${att.name}`);
        rm.addEventListener("click", () => {
          pendingAttachments.splice(idx, 1);
          renderAttachments();
        });
        chip.append(label, rm);
        return chip;
      }),
    );
    ctx.updateLayout();
  }

  function sendMessage(text: string): void {
    const message =
      pendingAttachments.length > 0 ? formatAttachedPrompt(text, pendingAttachments) : text.trim();
    if (!message) return;
    pendingAttachments.length = 0;
    renderAttachments();
    if (sentBefore[sentBefore.length - 1] !== message) sentBefore.push(message);
    if (sentBefore.length > 50) sentBefore.shift();
    recallIndex = -1;
    askInput.value = "";
    growInput();
    say(message);
  }

  function say(message: string): void {
    ctx.setHeard(null);
    const typedSeq = ctx.nextTypedSent();
    saidWaiting.here.push({ text: message, at: Date.now(), typed: typedSeq });
    const lastProactive = ctx.getLastProactiveReplyAt();
    if (lastProactive !== null) {
      const delayMs = Math.max(0, Date.now() - lastProactive);
      if (delayMs <= 60_000) {
        bridge.reportProactiveReaction?.("reply", { delayMs });
      }
      ctx.clearLastProactiveReplyAt();
    }
    ctx.clearApprovalBudgetPaused();
    bridge.send(message);
  }

  askForm.addEventListener("submit", (event) => {
    event.preventDefault();
    sendMessage(askInput.value);
  });

  askInput.addEventListener("input", () => {
    ctx.setLastTypedAt(performance.now());
    recallIndex = -1;
    growInput();
    userAttention.typed();
    messageComing();
  });
  askInput.addEventListener("blur", () => userAttention.typingEnded());

  askInput.addEventListener("keydown", (event) => {
    if (event.key !== "Enter" && event.key !== "Escape") ctx.setLastTypedAt(performance.now());
    // Enter sends; Shift+Enter makes a new line. Composing text (Japanese, Chinese) is left alone.
    if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      sendMessage(askInput.value);
      return;
    }
    // Up and Down walk back and forth through what was sent before, while the box holds
    // nothing of its own or something recalled.
    const recalling = recallIndex !== -1 && askInput.value === sentBefore[recallIndex];
    if (event.key === "ArrowUp" && (askInput.value === "" || recalling) && sentBefore.length > 0) {
      event.preventDefault();
      recallIndex = recallIndex === -1 ? sentBefore.length - 1 : Math.max(0, recallIndex - 1);
      askInput.value = sentBefore[recallIndex] ?? "";
      growInput();
    } else if (event.key === "ArrowDown" && recalling) {
      event.preventDefault();
      recallIndex += 1;
      if (recallIndex >= sentBefore.length) recallIndex = -1;
      askInput.value = recallIndex === -1 ? "" : (sentBefore[recallIndex] ?? "");
      growInput();
    }
  });

  function showIdeas(open: boolean): void {
    chips.hidden = !open;
    ideasToggle.setAttribute("aria-expanded", String(open));
    ctx.updateLayout();
  }
  ideasToggle.addEventListener("click", () => showIdeas(chips.hidden !== false));

  /**
   * What works as things are: the first ones always, the others once what they need is set up.
   * Each is sent as it stands, or (ending in a space) put in the box to be finished.
   */
  function renderChips(): void {
    const now = ctx.getSenses();
    const machine = now?.handsOff === false ? now.machines[0] : undefined;
    const offered = [
      "How is my PC doing?",
      "What's on my screen?",
      "Explain what I just copied",
      "Remind me in 20 minutes to ",
      ...(now?.hasCalendar ? ["What's on my schedule today?"] : []),
      ...(now?.hearingPc ? ["What did they just say?"] : []),
      ...(machine ? [`How is ${machine} doing?`] : []),
    ];
    chips.replaceChildren(
      ...offered.map((text) => {
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "chip";
        chip.textContent = text.endsWith(" ") ? `${text.trim()}…` : text;
        chip.addEventListener("click", () => {
          showIdeas(false);
          if (text.endsWith(" ")) {
            askInput.value = text;
            growInput();
            askInput.focus();
            askInput.setSelectionRange(text.length, text.length);
          } else {
            sendMessage(text);
          }
        });
        return chip;
      }),
    );
  }

  // A file dropped on her window, chosen or pasted puts its path in the message box, ready to
  // be asked about. A character or a calendar is taken in at once.
  function carriesFiles(event: DragEvent): boolean {
    return event.dataTransfer?.types.includes("Files") ?? false;
  }
  window.addEventListener("dragover", (event) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    document.body.dataset["dropping"] = "true";
  });
  window.addEventListener("dragleave", (event) => {
    if (event.relatedTarget === null) delete document.body.dataset["dropping"];
  });
  window.addEventListener("drop", (event) => {
    delete document.body.dataset["dropping"];
    if (!carriesFiles(event)) return;
    event.preventDefault();
    takeFiles([...(event.dataTransfer?.files ?? [])]);
  });
  askAttach.addEventListener("click", () => askFiles.click());
  askFiles.addEventListener("change", () => {
    takeFiles([...(askFiles.files ?? [])]);
    askFiles.value = ""; // the same file can be chosen again
  });
  askInput.addEventListener("paste", (event) => {
    // Copied text comes with a picture of itself from some programs: the text is what counts.
    const pasted = event.clipboardData;
    if (!pasted || pasted.files.length === 0 || pasted.types.includes("text/plain")) return;
    event.preventDefault();
    if (takeFiles([...pasted.files])) return;
    caution.textContent = "A copied picture is not a file yet. Save it first, then add it here.";
    caution.hidden = false;
    ctx.showBalloon();
  });

  /** False when none of them is a file on this computer. */
  function takeFiles(files: readonly File[]): boolean {
    const paths = files
      .map((file) => bridge.pathForFile(file))
      .filter((path) => path !== "")
      .slice(0, 8);
    if (paths.length === 0) return false;
    void bridge.handleDroppedFiles(paths).then((res) => {
      for (const att of res.attachments) {
        if (
          !pendingAttachments.some((existing) => existing.path === att.path) &&
          pendingAttachments.length < 6
        ) {
          pendingAttachments.push(att);
        }
      }
      renderAttachments();
      if (res.attachments.length > 0) {
        openAsk();
        askInput.focus();
      }
      const notices: string[] = [];
      if (res.avatarsLoaded.length > 0) {
        notices.push(`New character: ${res.avatarsLoaded.join(", ")}.`);
      }
      if (res.calendarAdded.length > 0) {
        notices.push(`Added to your calendar: ${res.calendarAdded.join(", ")}.`);
      }
      if (res.notes.length > 0) {
        notices.push(...res.notes);
      }
      if (notices.length > 0) {
        if (ctx.isBusy() || ctx.hasPendingPermission()) {
          caution.textContent = notices.join(" ");
          caution.hidden = false;
          ctx.showBalloon();
        } else {
          ctx.setReply(notices.join("\n\n"));
        }
      }
    }).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      caution.textContent = `I couldn't take that file: ${msg}`;
      caution.hidden = false;
      ctx.showBalloon();
    });
    return true;
  }

  window.addEventListener("keydown", (event) => {
    if (event.key.toLowerCase() === "l" && event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      if (ctx.isLogOpen()) ctx.closeLog();
      else ctx.openLog();
      return;
    }
    if (event.key !== "Escape") return;
    // While text is being composed (Japanese, Chinese), Escape belongs to the composing: it
    // closes the list of candidates, and must not also turn down a question.
    if (event.isComposing || event.keyCode === 229) return;
    // One press, one step back. A key held down must not go on to turn down the next
    // question, or stop the reply that follows the one it was pressed for.
    if (event.repeat) return;
    // Escape always means "no" or "less": the question, then her reply, then whatever is open.
    if (ctx.hasPendingPermission()) ctx.answerPermission("deny", "escape");
    else if (ctx.isBusy()) bridge.interrupt();
    else if (ctx.isLogOpen()) ctx.closeLog();
    else if (!askForm.hidden) closeAsk();
    else ctx.hideBalloon();
  });

  return {
    growInput,
    openAsk,
    closeAsk,
    showIdeas,
    renderAttachments,
    sendMessage,
    say,
    renderChips,
  };
}

const MIC_LABELS: Record<VoiceState, string> = {
  off: "Talk to her",
  starting: "Turning voice on",
  listening: "Listening. Click to stop",
  hearing: "Hearing you",
  transcribing: "Writing down what you said",
};

const NO_MICROPHONE: FailureWords = {
  name: "I can't hear you",
  sentence: "The microphone did not open.",
  suggestion: "Check that it is plugged in and that Astra Navi may use it, then try again.",
  button: "Try again",
};

export interface VoiceUiController {
  setVoiceState(state: VoiceState, forHer?: boolean): void;
  setVoice(on: boolean): Promise<void>;
  toggleVoice(): Promise<void>;
  onVoiceEvent(event: VoiceEvent): void;
}

export function createVoiceUiController(ctx: {
  setListening: (on: boolean) => void;
  micButton: HTMLButtonElement;
  voice: VoiceIO;
  userAttention: UserAttention;
  saidWaiting: SaidWaiting;
  getStage: () => Stage | null;
  getVoiceState: () => VoiceState;
  setVoiceStateVar: (state: VoiceState) => void;
  updateStatusPill: () => void;
  setHeard: (text: string | null, raw?: string) => void;
  /** Says what went wrong, with the button that helps; what the machine said is folded away. */
  showFailure: (words: FailureWords, detail: string, act: (() => void) | null) => void;
  markNotReadAloud: (replyId: string) => void;
}): VoiceUiController {
  const { setListening, micButton, voice, userAttention, saidWaiting } = ctx;
  let micSyncGen = 0;
  let micStartPromise: Promise<void> | null = null;

  function setVoiceState(state: VoiceState, forHer = false): void {
    ctx.setVoiceStateVar(state);
    micButton.dataset["state"] = state;
    micButton.title = MIC_LABELS[state];
    micButton.setAttribute("aria-label", MIC_LABELS[state]);
    micButton.setAttribute("aria-pressed", String(state !== "off"));
    // She leans in while someone is speaking to her, and looks at him when it is for her.
    ctx.getStage()?.setListening(state === "hearing");
    userAttention.voiceState(state, forHer);
    ctx.updateStatusPill();
  }

  /** Switches the microphone to the state asked for, if it is not already there. */
  async function setVoice(on: boolean): Promise<void> {
    if (on !== (ctx.getVoiceState() !== "off")) await toggleVoice();
  }

  async function toggleVoice(): Promise<void> {
    if (ctx.getVoiceState() !== "off") {
      micSyncGen += 1;
      micStartPromise = null;
      voice.stopMic();
      voice.stopPlayback();
      setListening(false);
      setVoiceState("off");
      return;
    }
    const gen = ++micSyncGen;
    let startPromise: Promise<void> | null = null;
    try {
      setVoiceState("starting");
      startPromise = voice.startMic();
      micStartPromise = startPromise;
      await startPromise;
      if (gen !== micSyncGen) {
        voice.stopMic();
        return;
      }
      setListening(true);
    } catch (error) {
      if (gen !== micSyncGen) return;
      voice.stopMic();
      setVoiceState("off");
      const reason = error instanceof Error ? error.message : String(error);
      ctx.showFailure(NO_MICROPHONE, reason, () => void setVoice(true));
    } finally {
      if (startPromise !== null && micStartPromise === startPromise) {
        micStartPromise = null;
      }
    }
  }

  micButton.addEventListener("click", () => void toggleVoice());

  /** What the app says about voice is written for him already; it is shown whole. */
  function voiceFailure(sentence: string): Parameters<typeof ctx.showFailure> {
    const off = ctx.getVoiceState() === "off";
    const words = { name: "Something is wrong with voice", sentence, suggestion: "" };
    return [{ ...words, button: "Try again" }, "", off ? () => void setVoice(true) : null];
  }

  function onVoiceEvent(event: VoiceEvent): void {
    const stage = ctx.getStage();
    switch (event.type) {
      case "state":
        // The app may switch voice off by itself, for example when it fails to start.
        if (event.state === "off") {
          micSyncGen += 1;
          micStartPromise = null;
          if (voice.micOn) voice.stopMic();
          setVoiceState("off", false);
          break;
        }
        setVoiceState(event.state, event.forHer === true);
        // Re-open the mic when main transitions back to active listening (e.g. unmute or voice rebuild).
        if (!voice.micOn && !micStartPromise) {
          const gen = ++micSyncGen;
          const startPromise = voice.startMic();
          micStartPromise = startPromise;
          startPromise.then(
            () => {
              if (micStartPromise === startPromise) micStartPromise = null;
              if (gen !== micSyncGen || ctx.getVoiceState() === "off") {
                voice.stopMic();
              }
            },
            (error: unknown) => {
              if (micStartPromise === startPromise) micStartPromise = null;
              if (gen !== micSyncGen) return;
              voice.stopMic();
              setListening(false);
              setVoiceState("off");
              const reason = error instanceof Error ? error.message : String(error);
              ctx.showFailure(NO_MICROPHONE, reason, () => void setVoice(true));
            },
          );
        }
        break;
      case "addressed":
        userAttention.addressed();
        break;
      case "hold-nod":
        stage?.play("nod");
        break;
      case "heard": {
        ctx.setHeard(event.from === undefined ? event.text : `${event.from}: ${event.text}`, event.raw);
        // Her name alone gets no reply, so it waits for none.
        if (event.noReply === true) {
          stage?.triggerEventReaction("wake-word");
        } else {
          const queue = event.from === undefined ? saidWaiting.here : saidWaiting.away;
          queue.push({
            text: event.text,
            at: Date.now(),
            ...(event.from === undefined ? {} : { from: event.from }),
            ...(event.raw === undefined ? {} : { raw: event.raw }),
          });
          if (queue.length > 24) queue.shift();
        }
        stage?.play("perk"); // she was spoken to: a small bounce of attention
        break;
      }
      case "audio": {
        const whisperTurn =
          typeof event.gainScale === "number" &&
          Number.isFinite(event.gainScale) &&
          event.gainScale > 0 &&
          event.gainScale <= 0.65;
        stage?.setWhisperPeek?.(whisperTurn);
        const scheduled = voice.play(event.samples, event.sampleRate, {
          ...(event.gainScale !== undefined ? { gainScale: event.gainScale } : {}),
          ...(event.chunkId !== undefined ? { chunkId: event.chunkId } : {}),
          ...(event.text ? { text: event.text } : {}),
          ...(event.streaming ? { streaming: true } : {}),
        });
        if (event.samples.length > 0 && typeof stage?.feedNeuralAudioChunk === "function") {
          void stage.feedNeuralAudioChunk(event.samples, event.sampleRate);
        }
        if (event.samples.length > 0 && typeof stage?.feedNeuralSpeechProsody === "function") {
          let sumSq = 0;
          const stride = Math.max(1, Math.floor(event.samples.length / 256));
          let count = 0;
          for (let i = 0; i < event.samples.length; i += stride) {
            const s = event.samples[i] ?? 0;
            sumSq += s * s;
            count += 1;
          }
          const level = count > 0 ? Math.min(1, Math.sqrt(sumSq / count) * 4.2) : 0.4;
          void stage.feedNeuralSpeechProsody({ speakingLevel: Math.max(0.15, level) });
        }
        if (
          scheduled &&
          ((event.visemes && event.visemes.length > 0) || (event.cues && event.cues.length > 0))
        ) {
          if (typeof stage?.enqueueVisemeChunk === "function") {
            stage.enqueueVisemeChunk({
              startAtSec: scheduled.startAtSec,
              durationSec: scheduled.durationSec,
              frames: event.visemes ?? [],
              cues: event.cues ?? [],
            });
          } else if (event.visemes && event.visemes.length > 0) {
            stage?.setVisemes?.(event.visemes, scheduled.startAtWallMs, event.cues);
          }
        }
        break;
      }
      case "stop":
        voice.stopPlayback();
        stage?.clearVisemes?.();
        stage?.setWhisperPeek?.(false);
        break;
      case "unspoken":
        ctx.markNotReadAloud(event.reply);
        break;
      case "error":
        ctx.showFailure(...voiceFailure(event.message));
        break;
    }
  }

  return { setVoiceState, setVoice, toggleVoice, onVoiceEvent };
}
