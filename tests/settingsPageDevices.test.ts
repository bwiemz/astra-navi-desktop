import { execFile, spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:https";
import { createConnection, createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { HTMLButtonElement, HTMLElement, HTMLInputElement } from "happy-dom";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { buildPairingUri, encodeQrMatrix } from "../src/core/qrCode.ts";
import type { SettingsBridge, StationView } from "../src/shared/settings.ts";
import {
  loopbackStationReach,
  openSettingsPage,
  readableFilesHolding,
  submitButton,
  type SettingsPage,
  type SettingsPageOptions,
} from "./helpers/rendererHarness.ts";
import { findSshTools, requireSshd, shouldRunRealSsh } from "./helpers/sshd.ts";
import { trustedOn, trustStation } from "./helpers/stationTrust.ts";
import { testLimit } from "./helpers/testLimit.ts";

vi.mock("electron", async () => (await import("./helpers/electronStandIn.ts")).electronStandIn());

/**
 * "Your other devices" and "Your other machines" in Settings, driven on the real page
 * (`tests/helpers/rendererHarness.ts`). The station is the real one, listening on 127.0.0.1
 * only, and a device pairs with it over HTTPS as a phone does. The machine is a real `sshd`
 * of this user's own, on 127.0.0.1 only, as in `tests/fleet.test.ts`.
 */

let page: SettingsPage | null = null;

async function open(options?: SettingsPageOptions): Promise<SettingsPage> {
  page = await openSettingsPage(options);
  return page;
}

afterEach(async () => {
  const closing = page;
  page = null;
  await closing?.close();
});

async function comeBackToTheWindow(settings: SettingsPage): Promise<void> {
  settings.window.dispatchEvent(new settings.window.Event("focus"));
  await settings.settle();
}

/** The one row of a list on the page that shows this text. */
function row(settings: SettingsPage, list: string, text: string): HTMLElement {
  const rows = settings
    .queryAll<HTMLElement>(`#${list} > li`)
    .filter((each) => (each.textContent ?? "").includes(text));
  if (rows.length !== 1) throw new Error(`${rows.length} rows of #${list} show "${text}".`);
  return rows[0] as HTMLElement;
}

/** A request to the station as a phone makes it: HTTPS to 127.0.0.1, its own certificate. */
function askStation(
  port: number,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify(body);
    const outgoing = request(
      {
        host: "127.0.0.1",
        port,
        method: "POST",
        path,
        ...trustedOn(port),
        agent: false,
        headers: { "Content-Type": "application/json", ...headers },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("end", () => {
          let json: Record<string, unknown> = {};
          try {
            json = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
          } catch {
            // not every answer is JSON
          }
          resolve({ status: response.statusCode ?? 0, json });
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end(payload);
  });
}

/** Trusts the certificate whose fingerprint the page gives, and says the station's port. */
async function trustShownStation(settings: SettingsPage): Promise<number> {
  const { addresses, fingerprint } = settings.controller.settingsView().station;
  const port = Number(new URL(addresses[0] ?? "").port);
  await trustStation({ port, fingerprint: () => fingerprint ?? null });
  return port;
}

describe("Settings: the station for your other devices", () => {
  /**
   * Settings on a daemon, as in the app, with the station kept on 127.0.0.1 and given the
   * daemon's key: what it keeps (its certificate, the devices, the account) is sealed.
   */
  async function stationPage(): Promise<SettingsPage> {
    return open({
      daemon: true,
      deps: async ({ dataDir, daemon }) => {
        const { reach } = await loopbackStationReach({
          dir: join(dataDir, "station"),
          encryptedStore: daemon?.getEncryptedStore() ?? null,
        });
        return { reach };
      },
    });
  }

  it("is off until switched on, then shows where to open it, a pairing code and its QR, and the device that pairs", async () => {
    const settings = await stationPage();
    expect(settings.input("station").checked).toBe(false);
    expect(settings.text("station-note")).toBe("Off. Nothing outside this PC can reach her.");
    expect(settings.isShown("station-pairing")).toBe(false);
    expect(settings.isShown("station-devices")).toBe(false);

    settings.setChecked("station", true);
    await settings.until(() => settings.stamp().text === "Saved", "the station to open", 30_000);
    expect(settings.config.value.devices.station).toBe(true);
    expect((await settings.savedConfig())["devices"]).toMatchObject({ station: true });
    const view = settings.controller.settingsView();
    const address = view.station.addresses[0] ?? "";
    expect(address).toMatch(/^https:\/\/127\.0\.0\.1:\d+$/);
    expect(settings.text("station-note")).toBe("On. Only devices you pair here can use her.");
    expect(settings.isShown("station-pairing")).toBe(true);
    expect(settings.isShown("pair-qr")).toBe(false);
    // The address and the certificate's print, for typing instead of scanning.
    settings.query("#pair-other").setAttribute("open", "");
    expect(settings.text("pair-address")).toContain(`Open ${address} in the browser`);
    expect(settings.text("pair-fingerprint")).toContain(
      `fingerprint ends in ${view.station.fingerprint?.slice(-47) ?? "?"}`,
    );
    // Without a name and password nobody could use her from there: said first.
    expect(settings.isShown("pair-needs-signin")).toBe(true);
    settings.click("pair-open-signin");
    expect(settings.document.activeElement).toBe(settings.input("signin-name"));

    // Three steps, and one code: the same one in the number and in the picture.
    const steps = (): string[] =>
      settings.queryAll("#pair-steps li").map((step) => settings.text(step));
    expect(steps()).toHaveLength(3);
    expect(steps()[0]).toMatch(/^Open the Astra app on your phone\./);
    settings.click("pair");
    await settings.settle();
    const shown = /^(\d{3}) (\d{3})$/.exec(settings.text("pair-code"));
    if (!shown) throw new Error(`No pairing code in "${settings.text("pair-code")}".`);
    const code = `${shown[1] ?? ""}${shown[2] ?? ""}`;
    expect(settings.text("pair-code-until")).toMatch(/^It works once, until .+\.$/);
    expect(settings.isShown("pair-qr")).toBe(true);
    const picture = (): string => settings.query("#pair-qr-svg svg path").getAttribute("d") ?? "";
    const pictureOf = (text: string): string => {
      const { size, modules } = encodeQrMatrix(text);
      const parts: string[] = [];
      for (let y = 0; y < size; y += 1) {
        for (let x = 0; x < size; x += 1) {
          if (modules[y]?.[x]) parts.push(`M${x + 4},${y + 4}h1v1h-1z`);
        }
      }
      return parts.join("");
    };
    const fingerprint = view.station.fingerprint ?? "";
    expect(picture()).toBe(pictureOf(buildPairingUri({ address, fingerprint, code })));

    // For an iPhone, or any browser: other steps, and the page's own address with the code
    // behind the "#", which a browser sends to nobody. It is the same code, not a second one.
    // The app checks her certificate itself; in a browser the user has to, so what it must end
    // in stands in the step that speaks of the warning, not under a fold.
    expect(settings.isShown("pair-print")).toBe(false);
    settings.click(settings.query('#pair-kind input[value="browser"]'));
    expect(settings.isShown("pair-print")).toBe(true);
    expect(settings.text("pair-print")).toBe(fingerprint.slice(-47));
    expect(steps()[1]).toContain(
      `Go on only if it is hers: its SHA-256 fingerprint ends in ${fingerprint.slice(-47)}`,
    );
    expect(steps()[1]).toMatch(/If it ends differently, close the page/);
    expect(picture()).toBe(pictureOf(`${address}/#pair=${code}`));
    expect(settings.text("pair-code")).toBe(`${code.slice(0, 3)} ${code.slice(3)}`);
    expect(settings.calls("settings:pair-device")).toHaveLength(1);

    // A phone types the code it was shown: it is paired, and listed when the window is back.
    const port = await trustShownStation(settings);
    const paired = await askStation(port, "/pair", { code, name: "Test phone" });
    expect(paired.status).toBe(200);
    await comeBackToTheWindow(settings);
    // It arrived: said by name, and the used code leaves the page.
    expect(settings.stamp()).toMatchObject({ text: "Test phone is connected", failed: false });
    expect(settings.isShown("pair-qr")).toBe(false);
    expect(settings.text("pair-code")).toBe("");
    expect(settings.isShown("station-devices")).toBe(true);
    expect(settings.text(row(settings, "devices", "Test phone"))).toMatch(
      /^Test phone \(paired .+, (?:not seen yet|last seen .+)\) Remove$/,
    );

    // The firewall command is the page's own text, copied as it stands.
    settings.query<HTMLElement>("#pair-firewall-help").setAttribute("open", "");
    expect(settings.text("pair-firewall-cmd")).toContain(String(view.station.port));
    settings.click("pair-firewall-copy");
    await settings.settle();
    expect(settings.stamp().text).toBe("Copied");
    expect(await settings.window.navigator.clipboard.readText()).toBe(
      settings.text("pair-firewall-cmd"),
    );

    // Removing a device that cannot be removed is said; removing it takes it off the list.
    settings.failNext("settings:forget-device", "The station is busy.");
    settings.click(settings.button("Remove", row(settings, "devices", "Test phone")));
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "The station is busy.", failed: true });
    expect(settings.controller.settingsView().station.devices).toHaveLength(1);
    settings.click(settings.button("Remove", row(settings, "devices", "Test phone")));
    await settings.settle();
    expect(settings.stamp().text).toBe("Removed");
    expect(settings.isShown("station-devices")).toBe(false);
    expect(settings.controller.settingsView().station.devices).toEqual([]);
    // The code it paired with cannot be used again.
    expect((await askStation(port, "/pair", { code, name: "Second phone" })).status).not.toBe(200);

    // Switched off: closed, and the pairing code is taken off the page.
    settings.setChecked("station", false);
    await settings.until(() => !settings.config.value.devices.station, "the station to close");
    await settings.settle();
    expect(settings.text("station-note")).toBe("Off. Nothing outside this PC can reach her.");
    expect(settings.isShown("station-pairing")).toBe(false);
    expect(settings.text("pair-code")).toBe("");
    await expect(askStation(port, "/pair", { code, name: "Late phone" })).rejects.toMatchObject({ code: "ECONNREFUSED" });
    expect(settings.strayErrors).toEqual([]);
  }, 60_000);

  it("leaves the keyboard on a device's button while the list is read again, and when it grows", async () => {
    const settings = await open();
    const { ipcMain } = await import("electron");
    const paired = (id: string, name: string): StationView["devices"][number] => ({
      id,
      name,
      pairedAt: "2026-01-05T10:00:00Z",
      lastSeenAt: null,
      talksSince: null,
    });
    let devices = [paired("d1", "Test phone")];
    ipcMain.removeHandler("settings:load");
    ipcMain.handle("settings:load", () => {
      const view = settings.controller.settingsView();
      return { ...view, station: { ...view.station, on: true, devices } };
    });
    await comeBackToTheWindow(settings);
    const remove = (name: string): HTMLButtonElement =>
      settings.button("Remove", row(settings, "devices", name));
    const first = remove("Test phone");
    first.focus();
    await comeBackToTheWindow(settings);
    expect(remove("Test phone")).toBe(first);
    expect(settings.document.activeElement).toBe(first);

    devices = [paired("d0", "Tablet"), ...devices];
    await comeBackToTheWindow(settings);
    expect(row(settings, "devices", "Tablet")).toBeDefined();
    expect(settings.document.activeElement).toBe(remove("Test phone"));

    // Its own device gone, the keyboard is not put on another one's button.
    devices = [paired("d0", "Tablet")];
    await comeBackToTheWindow(settings);
    expect(settings.document.activeElement).not.toBe(remove("Tablet"));
  }, 60_000);

  it("says which watch may talk to her since when, and ends that without removing the watch", async () => {
    const settings = await stationPage();
    settings.setChecked("station", true);
    await settings.until(() => settings.stamp().text === "Saved", "the station to open", 30_000);
    const port = await trustShownStation(settings);
    const bridge = settings.electron.exposed.get("aichanSettings") as SettingsBridge;
    const pair = async (name: string): Promise<{ Authorization: string }> => {
      const { code } = await bridge.pairDevice();
      const { json } = await askStation(port, "/pair", { code, name });
      return { Authorization: `Bearer ${String(json["token"])}` };
    };
    const watch = await pair("Test watch");
    const phone = await pair("Test phone");
    settings.fill("signin-name", "captain");
    settings.fill("signin-password", "correct horse battery");
    settings.fill("signin-again", "correct horse battery");
    settings.click(submitButton(settings.byId("signin-form")));
    await settings.until(() => settings.text("signin-note") !== "", "the account", 30_000);
    await comeBackToTheWindow(settings);
    expect(row(settings, "devices", "Test watch").textContent).not.toContain("May talk");

    const signedIn = await askStation(
      port,
      "/sign-in",
      { username: "captain", password: "correct horse battery" },
      phone,
    );
    const asked = await askStation(port, "/api/watch/talk/ask", {}, watch);
    const id = settings.controller.settingsView().station.devices.find(
      ({ name }) => name === "Test watch",
    )?.id;
    const allowed = await askStation(
      port,
      "/api/watch/talk/allow",
      { device: id, code: asked.json["code"] },
      { ...phone, "X-Session": String(signedIn.json["session"]) },
    );
    expect(allowed.status).toBe(200);
    const got = await askStation(port, "/api/watch/talk/collect", { ask: asked.json["ask"] }, watch);
    const talk = { ...watch, "X-Session": String(got.json["session"]) };
    // Taken, without waiting for her answer.
    const say = { text: "hello", waitForReplyMs: 0 };
    expect((await askStation(port, "/api/companion/ptt", say, talk)).status).toBe(202);

    await comeBackToTheWindow(settings);
    expect(settings.text(row(settings, "devices", "Test watch"))).toMatch(
      /May talk to her since .+\. You allowed that on your phone\. End talking Remove$/,
    );
    expect(row(settings, "devices", "Test phone").textContent).not.toContain("May talk");

    settings.failNext("settings:end-device-talk", "The station is busy.");
    settings.click(settings.button("End talking", row(settings, "devices", "Test watch")));
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "The station is busy.", failed: true });
    settings.click(settings.button("End talking", row(settings, "devices", "Test watch")));
    await settings.settle();
    expect(settings.stamp().text).toBe("Ended");
    expect(row(settings, "devices", "Test watch").textContent).not.toContain("May talk");
    expect((await askStation(port, "/api/companion/ptt", say, talk)).status).toBe(401);
  }, 60_000);

  it("asks for a pairing code only while the station is open", async () => {
    const settings = await stationPage();
    // The button is not on screen while it is off; the call itself is refused too.
    expect(settings.isShown("pair")).toBe(false);
    const bridge = settings.electron.exposed.get("aichanSettings") as SettingsBridge;
    await expect(bridge.pairDevice()).rejects.toThrow(/Switch the station on first/);
  });

  it("sets the sign-in name and password from the form, and keeps the password off the page and out of the file", async () => {
    const settings = await stationPage();
    const form = settings.byId("signin-form");
    expect(settings.text("signin-state")).toBe(
      "Not chosen yet. Until then, a paired phone cannot use her.",
    );
    expect(settings.text(submitButton(form))).toBe("Save name and password");

    settings.fill("signin-name", "captain");
    settings.fill("signin-password", "correct horse battery");
    settings.fill("signin-again", "correct horse batterx");
    settings.click(submitButton(form));
    await settings.settle();
    expect(settings.text("signin-note")).toBe("The two passwords are not the same.");
    expect(settings.calls("settings:set-station-account")).toEqual([]);

    // A password the account refuses: its reason is shown, and nothing is set.
    settings.fill("signin-password", "captain");
    settings.fill("signin-again", "captain");
    settings.click(submitButton(form));
    await settings.settle();
    expect(settings.text("signin-note")).not.toBe("");
    expect(settings.text("signin-note")).not.toContain("Saved.");
    expect(settings.controller.settingsView().stationAccount.set).toBe(false);

    settings.fill("signin-password", "correct horse battery");
    settings.fill("signin-again", "correct horse battery");
    settings.click(submitButton(form));
    await settings.until(
      () => settings.stamp().text === "Saved",
      "the account to be saved",
      30_000,
    );
    expect(settings.text("signin-note")).toBe(
      "Saved. Every device has been signed out and signs in with these.",
    );
    expect(settings.text("signin-state")).toMatch(
      /^Set\. The name is captain; the password was last changed /,
    );
    expect(settings.text(submitButton(form))).toBe("Change name and password");
    expect(settings.input("signin-password").value).toBe("");
    expect(settings.input("signin-again").value).toBe("");
    expect(settings.controller.settingsView().stationAccount).toMatchObject({
      set: true,
      username: "captain",
    });
    // The account is sealed with the rest of her: the station's own folder is not made, no
    // file anyone could read holds the password or the name, and the settings do not either.
    expect(existsSync(join(settings.dataDir, "station"))).toBe(false);
    expect(await readableFilesHolding(settings.dataDir, "correct horse battery")).toEqual([]);
    expect(await readableFilesHolding(settings.dataDir, "captain")).toEqual([]);
    expect(JSON.stringify(await settings.savedConfig())).not.toContain("correct horse battery");
  }, 60_000);

  it("refuses to set the sign-in while her data is locked, and writes nothing", async () => {
    // Settings on its stores alone: there is no key to seal the account with.
    const settings = await open({
      deps: async ({ dataDir }) => {
        const { reach } = await loopbackStationReach({ dir: join(dataDir, "station") });
        return { reach };
      },
    });
    const form = settings.byId("signin-form");
    settings.fill("signin-name", "captain");
    settings.fill("signin-password", "correct horse battery");
    settings.fill("signin-again", "correct horse battery");
    settings.click(submitButton(form));
    await settings.until(() => settings.text("signin-note") !== "", "the refusal", 30_000);
    expect(settings.text("signin-note")).toBe(
      "Her data is locked, so the name and password cannot be saved yet.",
    );
    expect(settings.text(submitButton(form))).toBe("Save name and password");
    expect(settings.controller.settingsView().stationAccount.set).toBe(false);
    expect(await readableFilesHolding(settings.dataDir, "correct horse battery")).toEqual([]);
    expect(existsSync(join(settings.dataDir, "station"))).toBe(false);
  });

  it("shows that a device asked for a password reset, and takes the notice down from Dismiss", async () => {
    const settings = await stationPage();
    expect(settings.isShown("reset-asked")).toBe(false);
    settings.controller.noteResetAsked({ name: "Test phone", pairedAt: "2026-01-05T10:00:00Z" });
    await comeBackToTheWindow(settings);
    expect(settings.isShown("reset-asked")).toBe(true);
    expect(settings.text("reset-asked-text")).toMatch(
      /^Test phone, paired .+ asked for the sign-in password to be reset at .+\. If that was you, set a new one below\. If it was not, remove that device\.$/,
    );

    settings.failNext("settings:dismiss-reset", "The notice could not be cleared.");
    settings.click("reset-dismiss");
    await settings.settle();
    expect(settings.stamp()).toMatchObject({
      text: "The notice could not be cleared.",
      failed: true,
    });
    expect(settings.isShown("reset-asked")).toBe(true);

    settings.click("reset-dismiss");
    await settings.settle();
    expect(settings.isShown("reset-asked")).toBe(false);
    expect(settings.controller.settingsView().stationAccount.resetAsked).toBeNull();
    expect(settings.strayErrors).toEqual([]);
  });
});

// ---------- another machine, over a real SSH server on this computer ----------

const sshTools = findSshTools();

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.on("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

describe("Settings: a mission shared with your other devices", () => {
  it("pins a waiting mission from its row and unpins it, and says so when either is refused", async () => {
    const settings = await open({ daemon: true });
    const board = settings.daemon?.getMissionBoard();
    if (!board) throw new Error("expected the daemon's mission board");
    expect(settings.isShown("station-missions")).toBe(false);

    // A mission that is not due for an hour: it is listed, and never begun here.
    await board.add({
      id: "m-abc123",
      title: "Tidy the notes",
      goal: "List the notes folder",
      createdAt: new Date().toISOString(),
      state: "planned",
      steps: [
        {
          title: "List them",
          where: "here",
          whereName: "this PC",
          command: "true",
          state: "waiting",
          retries: 0,
          tried: 0,
          output: "",
          approved: null,
          finishedAt: null,
        },
      ],
      notBefore: new Date(Date.now() + 3_600_000).toISOString(),
      yieldToGames: true,
      note: null,
      finishedAt: null,
    });
    await comeBackToTheWindow(settings);
    expect(settings.text("pinned-mission-note")).toBe("None is shown on your phone.");
    expect(settings.text(row(settings, "pinned-missions", "Tidy the notes"))).toBe(
      "Tidy the notes (Not started yet) Show on my phone",
    );

    settings.failNext("settings:pin-mission", "The mission board is locked.");
    settings.click(settings.button("Show on my phone", "pinned-missions"));
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "The mission board is locked.", failed: true });
    expect(board.pinned()).toBeNull();

    settings.click(settings.button("Show on my phone", "pinned-missions"));
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "Pinned", failed: false });
    expect(board.pinned()?.id).toBe("m-abc123");
    expect(settings.text("pinned-mission-note")).toMatch(
      /^Your phone can follow "Tidy the notes" \(0 of 1 steps done\)\. /,
    );

    settings.failNext("settings:pin-mission", "The mission board is locked.");
    settings.click(settings.button("Stop showing", "pinned-missions"));
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "The mission board is locked.", failed: true });
    expect(board.pinned()?.id).toBe("m-abc123");

    settings.click(settings.button("Stop showing", "pinned-missions"));
    await settings.settle();
    expect(settings.stamp()).toMatchObject({ text: "Unpinned", failed: false });
    expect(board.pinned()).toBeNull();
    expect(settings.text("pinned-mission-note")).toBe("None is shown on your phone.");

    // Sharing it started nothing.
    expect(board.get("m-abc123")?.steps[0]?.state).toBe("waiting");
    await board.cancel("m-abc123");
  });
});

describe.skipIf(!shouldRunRealSsh(sshTools))("Settings: your other machines, over real SSH", () => {
  let base = "";
  let server: ChildProcess | null = null;
  let port = 0;
  let keysFile = "";
  const user = userInfo().username;

  beforeAll(async () => {
    // Here, not at the top: in CI a missing server fails these tests instead of skipping them.
    const sshd = requireSshd(sshTools);
    base = await mkdtemp(join(tmpdir(), "astra-renderer-fleet-"));
    const home = join(base, "home");
    await mkdir(join(home, ".ssh"), { recursive: true, mode: 0o700 });
    await mkdir(join(base, "files"));
    keysFile = join(home, ".ssh", "authorized_keys");
    await promisify(execFile)("ssh-keygen", [
      "-q",
      "-t",
      "ed25519",
      "-N",
      "",
      "-f",
      join(base, "hostkey"),
    ]);
    port = await freePort();
    // A server of this user's own, on this computer only, whose "home" is the test folder.
    await writeFile(
      join(base, "sshd_config"),
      [
        `Port ${port}`,
        "ListenAddress 127.0.0.1",
        `HostKey ${join(base, "hostkey")}`,
        `PidFile ${join(base, "pid")}`,
        `AuthorizedKeysFile ${keysFile}`,
        "PasswordAuthentication no",
        "KbdInteractiveAuthentication no",
        "UsePAM no",
        "StrictModes no",
        `SetEnv HOME=${home}`,
        "LogLevel ERROR",
        "",
      ].join("\n"),
    );
    server = spawn(sshd, ["-D", "-e", "-f", join(base, "sshd_config")], { stdio: "ignore" });
    // Wait until it takes connections.
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const up = await new Promise<boolean>((resolve) => {
        const socket = createConnection({ host: "127.0.0.1", port });
        socket.once("connect", () => {
          socket.destroy();
          resolve(true);
        });
        socket.once("error", () => resolve(false));
      });
      if (up) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`The test SSH server (${sshd}) did not answer on 127.0.0.1:${port}.`);
  }, testLimit(30_000));

  afterAll(async () => {
    // Waited for: a server still ending holds its folder, and outlives this file.
    const running = server;
    if (running && running.exitCode === null && running.signalCode === null) {
      const ended = new Promise((resolve) => running.once("exit", resolve));
      running.kill();
      await ended;
    }
    await rm(base, { recursive: true, force: true });
  });

  /** Fills the form with this machine and presses Find it. */
  async function find(settings: SettingsPage, name: string, atPort = port): Promise<void> {
    settings.fill("machine-name", name);
    settings.fill("machine-host", "127.0.0.1");
    settings.fill("machine-user", user);
    settings.fill("machine-port", String(atPort));
    settings.click(submitButton(settings.byId("machine-form")));
    await settings.until(
      () => settings.text("machine-note") !== "Looking for it…",
      "the machine to answer or not",
      20_000,
    );
  }

  it("finds a machine, adds it only after its fingerprint is confirmed, signs in once her key is let in, and forgets it", async () => {
    const settings = await open({ daemon: true });
    const machines = (): { id: string; name: string; lookWithoutAsking: boolean }[] =>
      settings.config.value.fleet.machines;
    settings.setChecked("advancedSettings", true);
    await settings.settle();
    expect(settings.isShown("sec-machines")).toBe(true);
    expect(settings.isShown("machine-confirm")).toBe(false);

    // Nothing listening there: said on the page, and the button can be pressed again.
    await find(settings, "nothing", await freePort());
    expect(settings.text("machine-note")).not.toBe("");
    expect(settings.text("machine-note")).not.toContain("It answered.");
    expect(settings.isShown("machine-confirm")).toBe(false);
    expect(settings.buttonById("machine-find").disabled).toBe(false);

    // Found: its fingerprint is shown, and Cancel adds nothing.
    await find(settings, "testbox");
    expect(settings.text("machine-note")).toBe(
      "It answered. Check below that it is the right one.",
    );
    expect(settings.isShown("machine-confirm")).toBe(true);
    expect(settings.text("machine-prints")).toMatch(/ED25519 SHA256:/);
    settings.click("machine-no");
    expect(settings.isShown("machine-confirm")).toBe(false);
    expect(machines()).toEqual([]);
    expect(settings.calls("fleet:add")).toEqual([]);

    // Found again and confirmed: on the list, with her checking it without asking off.
    await find(settings, "testbox");
    settings.click("machine-yes");
    await settings.until(() => machines().length === 1, "the machine to be added", 20_000);
    await settings.settle();
    expect(settings.text("machine-note")).toBe(
      "Added. Now let her key in: use one of the buttons beside it above.",
    );
    expect(settings.input("machine-name").value).toBe("");
    const testbox = (): HTMLElement => row(settings, "machines", "testbox");
    expect(settings.text(testbox())).toContain(`${user}@127.0.0.1, port ${port}`);
    expect(machines()[0]).toMatchObject({ name: "testbox", lookWithoutAsking: false });
    // The password window is offered only where one can be shown.
    expect(settings.text(testbox())).not.toContain("Let her in with its password");

    // Her key is not on the machine yet: Test says so.
    settings.click(settings.button("Test", testbox()));
    await settings.until(() => !settings.text(testbox()).includes("Trying…"), "the test", 20_000);
    expect(settings.text(testbox())).toContain("did not accept her key");

    // Copy her key: on the clipboard, and it is what lets her in.
    settings.click(settings.button("Copy her key", testbox()));
    await settings.until(() => settings.electron.clipboard.text !== "", "the key to be copied");
    await settings.settle();
    expect(settings.electron.clipboard.text).toMatch(/^ssh-ed25519 \S+ /);
    expect(settings.text(testbox())).toContain(
      `Copied. On testbox, add it as one line to ~/.ssh/authorized_keys for ${user}.`,
    );
    await writeFile(keysFile, settings.electron.clipboard.text, { mode: 0o600 });
    settings.click(settings.button("Test", testbox()));
    await settings.until(
      () => settings.text(testbox()).includes("She can sign in."),
      "her to sign in",
      20_000,
    );

    // She may look without asking only once its box is ticked.
    const look = testbox().querySelector('input[type="checkbox"]') as HTMLInputElement;
    expect(look.checked).toBe(false);
    settings.setChecked(look, true);
    await settings.settle();
    expect(machines()[0]?.lookWithoutAsking).toBe(true);

    // Backups: none yet; then a file she changes keeps its earlier copy, which is restored
    // only when the question is answered Restore backup.
    settings.click(settings.button("Backups", testbox()));
    await settings.until(
      () => settings.text(testbox()).includes("No backups kept on this machine yet."),
      "the empty list",
      20_000,
    );
    settings.click(settings.button("Backups", testbox()));
    expect(settings.text(testbox())).not.toContain("No backups kept");

    const fleet = settings.daemon?.getFleet();
    const machine = settings.config.value.fleet.machines[0];
    if (!fleet || !machine) throw new Error("expected the fleet and the machine");
    const file = join(base, "files", "notes.txt");
    await writeFile(file, "as it was\n");
    await fleet.writeFile(machine, file, "as she changed it\n");
    settings.click(settings.button("Backups", testbox()));
    await settings.until(() => settings.text(testbox()).includes(file), "the kept copy", 20_000);

    settings.click(settings.button("Restore", testbox()));
    await settings.until(
      () => settings.electron.dialog.calls.some((call) => call.kind === "message"),
      "the question",
      20_000,
    );
    await settings.settle();
    expect(settings.electron.dialog.calls.at(-1)).toMatchObject({
      kind: "message",
      options: { buttons: ["Restore backup", "Cancel"], message: `Put ${file} back on testbox?` },
    });
    expect(await readFile(file, "utf8")).toBe("as she changed it\n");

    settings.electron.dialog.message.push({ response: 0 });
    settings.click(settings.button("Restore", testbox()));
    await settings.until(
      () => settings.text(testbox()).includes(`Restored ${file}`),
      "the restore",
      20_000,
    );
    expect(await readFile(file, "utf8")).toBe("as it was\n");

    // Forget asks first; closed without an answer, the machine stays.
    settings.click(settings.button("Forget", testbox()));
    await settings.settle();
    expect(settings.electron.dialog.calls.at(-1)).toMatchObject({
      kind: "message",
      options: { buttons: ["Forget it", "Cancel"], message: "Forget testbox?" },
    });
    expect(machines()).toHaveLength(1);

    // Forget it: off the list, out of the settings, and her key taken off the machine.
    settings.electron.dialog.message.push({ response: 0 });
    settings.click(settings.button("Forget", testbox()));
    await settings.until(() => machines().length === 0, "the machine to be forgotten", 20_000);
    await settings.settle();
    expect(await readFile(keysFile, "utf8")).not.toContain("ssh-ed25519");
    expect(settings.queryAll("#machines > li")).toHaveLength(0);
    expect(existsSync(file)).toBe(true);
    expect(settings.strayErrors).toEqual([]);
  }, 120_000);

  it("offers the password window only where one can be shown", async () => {
    const settings = await open({
      daemon: true,
      seed: async ({ config }) => {
        await config.update({
          fleet: {
            ...config.value.fleet,
            machines: [
              {
                id: "a1b2c3d4",
                name: "testbox",
                host: "127.0.0.1",
                port,
                user,
                lookWithoutAsking: false,
              },
            ],
          },
        });
      },
      beforeLoad: ({ controller }) => controller.setCanAskPassword(true),
    });
    settings.setChecked("advancedSettings", true);
    await settings.settle();
    expect(settings.text(row(settings, "machines", "testbox"))).toContain(
      "Let her in with its password",
    );
  });
});
