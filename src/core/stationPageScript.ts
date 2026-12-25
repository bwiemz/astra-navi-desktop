/**
 * What the station's page does: the one script of `stationPage.ts`, carried in the page
 * itself and run in the visitor's browser or in the Android app's window, never here.
 * It is plain JavaScript in a string for that reason, and is tested by running it
 * against a pretend page (`tests/stationPageScript.test.ts`).
 *
 * Whatever she or anyone else wrote is put on the page as text, never as markup. What
 * says who is signed in is held in a variable of this script only, so that closing the
 * page ends it.
 */

import { STATION_SCRIPT_AR_DESK } from "./stationPageScript/arDesk.ts";
import { STATION_SCRIPT_AUTH_AND_PAIRING } from "./stationPageScript/authAndPairing.ts";
import { STATION_SCRIPT_AVATAR_RIG } from "./stationPageScript/avatarRig.ts";
import { STATION_SCRIPT_CAMERA_AND_CARDS } from "./stationPageScript/cameraAndCards.ts";
import { STATION_SCRIPT_COMMANDS_AND_INBOX } from "./stationPageScript/commandsAndInbox.ts";
import { STATION_SCRIPT_HANDOFF_AND_STREAM } from "./stationPageScript/handoffAndStream.ts";
import { STATION_SCRIPT_PREAMBLE } from "./stationPageScript/preamble.ts";
import { STATION_SCRIPT_RICH_TEXT } from "./stationPageScript/richText.ts";
import { STATION_SCRIPT_SHEETS } from "./stationPageScript/sheets.ts";
import { STATION_SCRIPT_THREAD } from "./stationPageScript/thread.ts";
import { STATION_SCRIPT_VOICE_AND_OUTBOX } from "./stationPageScript/voiceAndOutbox.ts";
import { STATION_SCRIPT_WATCH_TALK } from "./stationPageScript/watchTalk.ts";

export const STATION_SCRIPT = [
  "\n" + STATION_SCRIPT_PREAMBLE,
  STATION_SCRIPT_RICH_TEXT,
  STATION_SCRIPT_SHEETS,
  STATION_SCRIPT_THREAD,
  STATION_SCRIPT_AVATAR_RIG,
  STATION_SCRIPT_AR_DESK,
  STATION_SCRIPT_CAMERA_AND_CARDS,
  STATION_SCRIPT_COMMANDS_AND_INBOX,
  STATION_SCRIPT_HANDOFF_AND_STREAM,
  STATION_SCRIPT_AUTH_AND_PAIRING,
  STATION_SCRIPT_WATCH_TALK,
  STATION_SCRIPT_VOICE_AND_OUTBOX + "\n",
].join("\n");
