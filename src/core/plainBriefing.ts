import type { Occurrence } from "./agenda.ts";
import { excerpt } from "./standingOrders.ts";
import type { Alert, ShipStatus } from "./status.ts";

/** How many of a day's reminders, and of its agenda, are named one by one. */
const NAMED = 6;

export interface BriefingFacts {
  now: Date;
  /** How he likes to be called; empty for no name. */
  address: string;
  status: Pick<ShipStatus, "memory" | "disks">;
  alerts: readonly Alert[];
  /** Null when this PC cannot say. */
  updates: number | null;
  reminders: readonly { dueAt: string; text: string }[];
  agenda: { items: readonly Occurrence[]; unread: readonly string[] };
  /** The newest entries of her log, oldest first. */
  log: readonly string[];
}

const clock = (at: Date): string =>
  at.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });

/** One line of someone else's words: a title or a note cannot start a paragraph of its own. */
const oneLine = (text: string): string => excerpt(text.replace(/\s+/gu, " "));

function greeting(hour: number): string {
  if (hour >= 5 && hour < 12) return "Good morning";
  return hour >= 12 && hour < 18 ? "Good afternoon" : "Good evening";
}

function listed(lead: string, lines: readonly string[]): string {
  const more = lines.length - NAMED;
  return [
    lead,
    ...lines.slice(0, NAMED).map((line) => `- ${line}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ].join("\n");
}

function shipLine({ memory, disks }: BriefingFacts["status"]): string {
  const [disk] = disks;
  const room = disk ? `, and ${disk.freeGb} GB is free on the disk` : "";
  return `The ship is in good order: ${memory.usedPercent}% of the memory is in use${room}.`;
}

/**
 * The morning briefing in words of the app's own, for when her brain is asleep: the same facts in
 * the same order (what needs attention, the ship, what is planned), without the unremarkable.
 */
export function plainBriefing(facts: BriefingFacts): string {
  const address = facts.address.trim();
  const hello = `${greeting(facts.now.getHours())}${address ? `, ${address}` : ""}.`;
  const parts = [
    facts.alerts.length > 0
      ? `${hello} ${facts.alerts.map((alert) => alert.text).join(" ")}`
      : `${hello} ${shipLine(facts.status)}`,
  ];
  if (facts.updates !== null && facts.updates > 0) {
    parts.push(
      facts.updates === 1
        ? "One software update is waiting."
        : `${facts.updates} software updates are waiting.`,
    );
  }
  if (facts.reminders.length > 0) {
    parts.push(
      listed(
        "Reminders for today:",
        facts.reminders.map((one) => `${clock(new Date(one.dueAt))} ${oneLine(one.text)}`),
      ),
    );
  }
  const { items, unread } = facts.agenda;
  if (items.length > 0) {
    parts.push(
      listed(
        "On the agenda today:",
        items.map(
          (item) =>
            `${item.allDay ? "All day" : clock(item.start)} ${oneLine(item.title)}` +
            (item.location ? ` (${oneLine(item.location)})` : ""),
        ),
      ),
    );
  }
  if (unread.length > 0) {
    parts.push(`The agenda may be incomplete. Not read: ${unread.map(oneLine).join("; ")}.`);
  }
  const last = facts.log.at(-1);
  if (last) parts.push(`Last in the Deck Log: ${oneLine(last.replace(/^\s*[-*]\s+/u, ""))}`);
  return parts.join("\n\n");
}
