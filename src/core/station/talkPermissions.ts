import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { StationEvent } from "./types.ts";

/**
 * Letting a paired watch talk to her without signing in on it: a permission of its own, given by
 * the owner on a signed-in phone, that opens nothing but talking.
 *
 * - The watch asks, and is given a long secret for itself and a short code to show. The owner
 *   types that code on the phone. So the yes belongs to the watch he is looking at, whichever
 *   device asked last, and the phone never holds anything that opens the way.
 * - The watch then collects its token, once. Only a hash of it is held here, in memory: closing
 *   her ends every permission, as it ends every session.
 * - It is not a session. What asks for one refuses this token without knowing about it; talking
 *   is the one place that takes it (`requireSessionOrTalk`).
 */

/** A question from a watch, and a yes that has not been collected, are good for this long. */
export const TALK_ASK_MS = 5 * 60_000;
/** Wrong codes after which the watch has to ask again. */
export const TALK_WRONG_CODES = 5;
/** Nothing said for this long ends the permission. */
export const TALK_IDLE_MS = 12 * 60 * 60_000;
/** However much it is used, it ends after this long. */
export const TALK_MOST_MS = 7 * 24 * 60 * 60_000;

const TOKEN = /^[A-Za-z0-9_-]{40,50}$/;
const HASH = /^[a-f0-9]{64}$/;
const hashOf = (text: string): string => createHash("sha256").update(text).digest("hex");
const same = (offered: string, known: string): boolean =>
  timingSafeEqual(Buffer.from(hashOf(offered), "hex"), Buffer.from(hashOf(known), "hex"));

interface Ask {
  secretHash: string;
  code: string;
  expiresAt: number;
  wrong: number;
  /** The phone the yes was given on, and when. */
  yes: { by: string; at: number } | null;
}

interface Grant {
  tokenHash: string;
  since: number;
  usedAt: number;
  by: string;
}

export interface TalkWaiting {
  deviceId: string;
  /** How long it still waits: a phone's clock may be another one. */
  seconds: number;
}

export interface TalkAllowed {
  deviceId: string;
  since: number;
  /** The device it was allowed on. */
  by: string;
}

export class TalkPermissions {
  private readonly now: () => number;
  /** By the id of the device that asks, or that may talk: one of each at most. */
  private readonly asks = new Map<string, Ask>();
  private readonly grants = new Map<string, Grant>();
  /** Called when a list below may have changed. */
  onChanged: (() => void) | null = null;

  constructor(now: () => number) {
    this.now = now;
  }

  /** `device` asks to be allowed. The question before this one is void. */
  ask(device: string): { secret: string; code: string; expiresAt: number } {
    const secret = randomBytes(32).toString("base64url");
    const code = String(randomInt(0, 10_000)).padStart(4, "0");
    const expiresAt = this.now() + TALK_ASK_MS;
    this.asks.set(device, { secretHash: hashOf(secret), code, expiresAt, wrong: 0, yes: null });
    this.onChanged?.();
    return { secret, code, expiresAt };
  }

  /** The question of this device that is still good, or null. */
  private live(device: string): Ask | null {
    const ask = this.asks.get(device);
    if (!ask) return null;
    if (ask.expiresAt > this.now()) return ask;
    this.asks.delete(device);
    return null;
  }

  /** The owner's yes on the phone `by`, with the code he reads off the device `device`. */
  allow(by: string, device: string, code: string): "allowed" | "wrong-code" | "not-asking" {
    const ask = this.live(device);
    if (!ask || ask.yes) return "not-asking";
    if (!same(code, ask.code)) {
      ask.wrong += 1;
      if (ask.wrong < TALK_WRONG_CODES) return "wrong-code";
      this.asks.delete(device);
      this.onChanged?.();
      return "not-asking";
    }
    const at = this.now();
    ask.yes = { by, at };
    ask.expiresAt = at + TALK_ASK_MS;
    this.onChanged?.();
    return "allowed";
  }

  /** The device asks how its question stands. The token is handed over once, after the yes. */
  collect(device: string, secret: string): { state: "waiting" | "over" } | { token: string } {
    const ask = this.live(device);
    if (!ask || !TOKEN.test(secret) || !same(hashOf(secret), ask.secretHash)) {
      return { state: "over" };
    }
    if (!ask.yes) return { state: "waiting" };
    this.asks.delete(device);
    const token = randomBytes(32).toString("base64url");
    this.grants.set(device, {
      tokenHash: hashOf(token),
      since: ask.yes.at,
      usedAt: this.now(),
      by: ask.yes.by,
    });
    this.onChanged?.();
    return { token };
  }

  /** The device takes its question back: a yes to it does not count any more. */
  takeBack(device: string, secret: string): void {
    const ask = this.live(device);
    if (!ask || !same(hashOf(secret), ask.secretHash)) return;
    this.asks.delete(device);
    this.onChanged?.();
  }

  private grantOf(device: string): Grant | null {
    const grant = this.grants.get(device);
    if (!grant) return null;
    const now = this.now();
    if (now - grant.usedAt <= TALK_IDLE_MS && now - grant.since <= TALK_MOST_MS) return grant;
    this.grants.delete(device);
    return null;
  }

  private find(device: string, token: string | undefined): Grant | null {
    if (!token || !TOKEN.test(token)) return null;
    const grant = this.grantOf(device);
    return grant && same(hashOf(token), grant.tokenHash) ? grant : null;
  }

  /** True when this token lets this device talk; it counts as use, for something that was said. */
  check(device: string, token: string | undefined): boolean {
    const grant = this.find(device, token);
    if (!grant) return false;
    grant.usedAt = this.now();
    return true;
  }

  /** The same without counting as use, for a device that only looks. */
  alive(device: string, token: string | undefined): boolean {
    return this.find(device, token) !== null;
  }

  /**
   * True when some device may talk that has the token of this hash. For words a phone passes on for
   * its watch: the watch tells it the hash, which says whose words they are and opens nothing.
   */
  carries(tokenHash: string): boolean {
    if (!HASH.test(tokenHash)) return false;
    for (const device of [...this.grants.keys()]) {
      const grant = this.grantOf(device);
      if (!grant || grant.tokenHash !== tokenHash) continue;
      grant.usedAt = this.now();
      return true;
    }
    return false;
  }

  /** The devices whose question waits for the owner. */
  waiting(): TalkWaiting[] {
    return [...this.asks.keys()].flatMap((deviceId) => {
      const ask = this.live(deviceId);
      if (!ask || ask.yes) return [];
      return [{ deviceId, seconds: Math.ceil((ask.expiresAt - this.now()) / 1000) }];
    });
  }

  /** The devices that may talk, with those that have a yes and have not collected it yet. */
  allowed(): TalkAllowed[] {
    const all = new Map<string, TalkAllowed>();
    for (const deviceId of [...this.grants.keys()]) {
      const grant = this.grantOf(deviceId);
      if (grant) all.set(deviceId, { deviceId, since: grant.since, by: grant.by });
    }
    for (const deviceId of [...this.asks.keys()]) {
      const yes = this.live(deviceId)?.yes;
      if (yes) all.set(deviceId, { deviceId, since: yes.at, by: yes.by });
    }
    return [...all.values()];
  }

  private drop(gone: (device: string, by: string | undefined) => boolean): boolean {
    let any = false;
    for (const [device, ask] of this.asks) {
      if (gone(device, ask.yes?.by)) any = this.asks.delete(device) || any;
    }
    for (const [device, grant] of this.grants) {
      if (gone(device, grant.by)) any = this.grants.delete(device) || any;
    }
    if (any) this.onChanged?.();
    return any;
  }

  /** Takes a device's permission, or its question, away. True when there was one. */
  end(device: string): boolean {
    return this.drop((id) => id === device);
  }

  /** The device gives its own permission back. */
  signOut(token: string | undefined): void {
    if (!token) return;
    const hash = hashOf(token);
    for (const [device, grant] of this.grants) {
      if (grant.tokenHash === hash) this.end(device);
    }
  }

  /** For a device whose access has ended: its own permission, and those that were given on it. */
  forget(device: string): void {
    this.drop((id, by) => id === device || by === device);
  }

  endAll(): void {
    this.drop(() => true);
  }
}

/** The two lists as a signed-in phone is told them: names, and never a code. */
export function watchTalkEvent(
  talk: TalkPermissions,
  devices: readonly { id: string; name: string }[],
): Extract<StationEvent, { type: "watch-talk" }> {
  const named = <T extends { deviceId: string }>(list: readonly T[]): (T & { name: string })[] =>
    list.flatMap((entry) => {
      const device = devices.find(({ id }) => id === entry.deviceId);
      return device ? [{ ...entry, name: device.name }] : [];
    });
  return {
    type: "watch-talk",
    waiting: named(talk.waiting()).map(({ deviceId, name, seconds }) => ({
      id: deviceId,
      name,
      seconds,
    })),
    allowed: named(talk.allowed()).map(({ deviceId, name, since }) => ({
      id: deviceId,
      name,
      since,
    })),
  };
}
