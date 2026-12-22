import type {
  VoiceCommandDispatchOptions,
  VoiceCommandDispatchResult,
  VoiceCommandHandlers,
} from "./types.ts";

interface SimpleVoiceCommandRule {
  pattern: RegExp;
  command: string;
  preview: string;
  isConfigured: (handlers: VoiceCommandHandlers) => boolean;
  run: (handlers: VoiceCommandHandlers) => Promise<unknown> | unknown;
}

const SIMPLE_VOICE_COMMAND_RULES: readonly SimpleVoiceCommandRule[] = [
  {
    pattern: /^(?:next step|coach next)$/,
    command: "coach.nextStep",
    preview: "[Dry-run preview] Would advance Guided Coach to the next step.",
    isConfigured: (h) => Boolean(h.coachNext),
    run: (h) => h.coachNext?.(),
  },
  {
    pattern: /^(?:previous step|prev step|coach back)$/,
    command: "coach.prevStep",
    preview: "[Dry-run preview] Would return Guided Coach to the previous step.",
    isConfigured: (h) => Boolean(h.coachPrev),
    run: (h) => h.coachPrev?.(),
  },
  {
    pattern: /^(?:repeat step|repeat coaching)$/,
    command: "coach.repeatStep",
    preview: "[Dry-run preview] Would repeat the current Guided Coach step.",
    isConfigured: (h) => Boolean(h.coachRepeat),
    run: (h) => h.coachRepeat?.(),
  },
  {
    pattern: /^(?:stop coaching|exit coaching|end coaching)$/,
    command: "coach.stop",
    preview: "[Dry-run preview] Would stop the active Guided Coach session.",
    isConfigured: (h) => Boolean(h.coachStop),
    run: (h) => h.coachStop?.(),
  },
  {
    pattern: /^(?:hands off|enable hands off)$/,
    command: "handsOff.on",
    preview: "[Dry-run preview] Would enable hands-off mode.",
    isConfigured: (h) => Boolean(h.setHandsOff),
    run: (h) => h.setHandsOff?.(true),
  },
  {
    pattern: /^(?:resume hands|hands on|disable hands off)$/,
    command: "handsOff.off",
    preview: "[Dry-run preview] Would disable hands-off mode.",
    isConfigured: (h) => Boolean(h.setHandsOff),
    run: (h) => h.setHandsOff?.(false),
  },
  {
    pattern: /^(?:mute|stop listening|go to sleep)$/,
    command: "voice.mute",
    preview: "[Dry-run preview] Would stop listening.",
    isConfigured: (h) => Boolean(h.stopListening),
    run: (h) => h.stopListening?.(),
  },
  {
    pattern: /^(?:open workbench|show workbench)$/,
    command: "ui.workbench",
    preview: "[Dry-run preview] Would open the workbench.",
    isConfigured: (h) => Boolean(h.openWorkbench),
    run: (h) => h.openWorkbench?.(),
  },
  {
    pattern: /^(?:open settings|show settings)$/,
    command: "ui.settings",
    preview: "[Dry-run preview] Would open Settings.",
    isConfigured: (h) => Boolean(h.openSettings),
    run: (h) => h.openSettings?.(),
  },
  {
    pattern: /^(?:forget last turn|forget that)$/,
    command: "chat.forgetLast",
    preview: "[Dry-run preview] Would forget the last conversation turn.",
    isConfigured: (h) => Boolean(h.forgetLastTurn),
    run: (h) => h.forgetLastTurn?.(),
  },
];

export async function matchAndDispatchVoiceCommand(
  utterance: string,
  handlers: VoiceCommandHandlers,
  options: VoiceCommandDispatchOptions = {},
): Promise<VoiceCommandDispatchResult> {
  const dryRun = options.dryRun === true;
  const clean = utterance.trim();
  if (!clean) return { matched: false, handled: false };
  const lower = clean
    .toLowerCase()
    .replace(/(?<![.!?])[.!?]+$/g, "")
    .trim();

  const showMeMatch = /^show me how(?:\s+to)?\s+(.+)$/i.exec(lower);
  if (showMeMatch?.[1]) {
    const task = clean.slice(clean.toLowerCase().indexOf(showMeMatch[1])).trim();
    if (handlers.coachStart) {
      if (dryRun) {
        return {
          matched: true,
          handled: true,
          dryRun: true,
          command: "coach.start",
          detail: `[Dry-run preview] Would start coaching: ${task}`,
        };
      }
      await handlers.coachStart(task);
      return {
        matched: true,
        handled: true,
        command: "coach.start",
        detail: `Started coaching: ${task}`,
      };
    }
    return { matched: true, handled: false, command: "coach.start" };
  }

  for (const rule of SIMPLE_VOICE_COMMAND_RULES) {
    if (!rule.pattern.test(lower)) continue;
    if (rule.isConfigured(handlers)) {
      if (dryRun) {
        return {
          matched: true,
          handled: true,
          dryRun: true,
          command: rule.command,
          detail: rule.preview,
        };
      }
      await rule.run(handlers);
      return { matched: true, handled: true, command: rule.command };
    }
    return { matched: true, handled: false, command: rule.command };
  }

  return { matched: false, handled: false };
}
