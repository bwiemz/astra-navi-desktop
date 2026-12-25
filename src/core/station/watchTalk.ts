import type { IncomingMessage, ServerResponse } from "node:http";
import type { StationAccount } from "../stationAccount.ts";
import { requireFreshAuth, requireSession } from "./authAndStreams.ts";
import { field, publicView, readJson, Refusal, sendJson, type Tally } from "./httpShared.ts";
import {
  NO_ACCOUNT,
  NOT_ASKING,
  WRONG_TALK_CODE,
  type StationDeps,
  type StoredDevice,
} from "./types.ts";

export interface WatchTalkHost {
  readonly deps: StationDeps;
  readonly account: StationAccount;
  readonly asksAMinute: Tally;
  readonly asksAnHour: Tally;
  readonly collects: Tally;
  readonly yeses: Tally;
  now(): number;
  getStoredDevices(): StoredDevice[];
  requireOwnerRole(device: StoredDevice): void;
}

const SLOW_DOWN = "That was asked too often. Wait a little.";

function countOrRefuse(device: StoredDevice, now: number, ...tallies: readonly Tally[]): void {
  if (tallies.some((tally) => tally.over(device.id, now))) throw new Refusal(429, SLOW_DOWN);
  for (const tally of tallies) tally.add(device.id, now);
}

/**
 * The routes by which a watch gets to talk to her (see talkPermissions.ts). `device` is paired;
 * what else each of them needs is asked for here.
 */
export async function handleWatchTalkRoute(
  host: WatchTalkHost,
  route: string,
  request: IncomingMessage,
  response: ServerResponse,
  device: StoredDevice,
): Promise<void> {
  const { talk } = host.account;
  if (route === "POST /api/watch/talk/ask") {
    if (!host.account.exists) throw new Refusal(403, NO_ACCOUNT, "account");
    countOrRefuse(device, host.now(), host.asksAMinute, host.asksAnHour);
    await readJson(request);
    const { secret, code, expiresAt } = talk.ask(device.id);
    // Not the time it ends: the watch's clock may be another one.
    const seconds = Math.ceil((expiresAt - host.now()) / 1000);
    return sendJson(response, 200, { ask: secret, code, seconds });
  }
  if (route === "POST /api/watch/talk/collect") {
    countOrRefuse(device, host.now(), host.collects);
    const body = await readJson(request);
    const secret = String(field(body, "ask") ?? "");
    if (field(body, "stop") === true) talk.takeBack(device.id, secret);
    const got = talk.collect(device.id, secret);
    return sendJson(
      response,
      200,
      "token" in got ? { state: "allowed", session: got.token } : { state: got.state },
    );
  }
  // The rest is the owner's, on a device he is signed in on.
  requireSession(host, request, device);
  host.requireOwnerRole(device);
  if (route === "POST /api/watch/talk/allow") {
    requireFreshAuth(host, request, device);
    countOrRefuse(device, host.now(), host.yeses);
  }
  const body = await readJson(request);
  const id = String(field(body, "device") ?? "");
  if (route === "POST /api/watch/talk/end") {
    return sendJson(response, 200, { ok: true, ended: talk.end(id) });
  }
  if (id === device.id) {
    throw new Refusal(400, "This device signs in. Only another one can be allowed to talk.");
  }
  const watch = host.getStoredDevices().find((known) => known.id === id);
  const answer = watch ? talk.allow(device.id, id, String(field(body, "code") ?? "")) : "not-asking";
  if (!watch || answer === "not-asking") throw new Refusal(404, NOT_ASKING, "ask");
  if (answer === "wrong-code") throw new Refusal(403, WRONG_TALK_CODE, "code");
  host.deps.onTalkAllowed?.(publicView(watch), publicView(device));
  sendJson(response, 200, { ok: true, name: watch.name });
}
