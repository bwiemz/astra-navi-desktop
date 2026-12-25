import type { QrMatrix } from "../../../core/qrCode.ts";
import { TASK_STATE_WORDS } from "../../../shared/plainWords.ts";
import type { PairingView, SettingsView } from "../../../shared/settings.ts";
import { buildPanelNode, type PanelNode } from "../settingsPanels/domBuilder.ts";
import { bridge, drawList, element, ipcErrorText, redrawFromSaved, stamp } from "./dom.ts";

/** True while the name field holds something the user typed and has not saved. */
let signInNameTouched = false;

type PairKind = "android" | "browser";

/** The code on the page, until it is used, runs out, or the station closes. */
let shown: { view: PairingView; known: ReadonlySet<string> } | null = null;
let clock = 0;
/** How often the page looks whether the phone has arrived while a code is shown. */
const LOOK_FOR_PHONE_MS = 4000;

const STEPS: Readonly<Record<PairKind, readonly [string, string, string]>> = {
  android: [
    "Open the Astra app on your phone. It is astra-navi.apk on her download page.",
    "Show the code here and scan it in the app.",
    "Sign in with your name and password.",
  ],
  browser: [
    "Show the code here and point the phone's camera at it, or scan it in any browser.",
    "The browser warns you, because she made her certificate herself, on this PC. Go on only if it is hers: its SHA-256 fingerprint ends in",
    "Sign in with your name and password.",
  ],
};

/** Under the second step for a browser: the app checks her certificate by itself. */
const HER_PRINT: PanelNode = [
  "div",
  { id: "pair-print-box", class: "pair-print", hidden: "" },
  [
    ["code", { id: "pair-print" }],
    [
      "span",
      { class: "why" },
      [
        'To see it on an iPhone, tap Show Details and view the certificate. In other browsers, tap "Not secure" beside the address. If it ends differently, close the page: something else has answered.',
      ],
    ],
  ],
];

const CAPTIONS: Readonly<Record<PairKind, string>> = {
  android: "Scan this in the Astra app, or type the number.",
  browser: "Scan this with the camera, or type the number on her page.",
};

function pairKind(): PairKind {
  const chosen = [...element("pair-kind").querySelectorAll<HTMLInputElement>("input")].find(
    (choice) => choice.checked,
  );
  return chosen?.value === "browser" ? "browser" : "android";
}

function drawPairing(): void {
  const kind = pairKind();
  STEPS[kind].forEach((step, at) => {
    element(`pair-step-${at + 1}`).textContent = step;
  });
  element("pair-print-box").hidden = kind !== "browser";
  element("pair-qr").hidden = shown === null;
  element("pair").textContent = shown ? "Show a new code" : "Show a pairing code";
  if (!shown) {
    element("pair-code").textContent = "";
    element("pair-qr-svg").replaceChildren();
    return;
  }
  const { view } = shown;
  const until = new Date(view.expiresAt).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  element("pair-code").textContent = `${view.code.slice(0, 3)} ${view.code.slice(3)}`;
  element("pair-code-until").textContent = `It works once, until ${until}.`;
  element("pair-qr-caption").textContent = CAPTIONS[kind];
  renderQrSvg(
    element("pair-qr-svg"),
    kind === "browser" ? view.browserQrMatrix : view.qrMatrix,
  );
}

function forgetCode(): void {
  window.clearTimeout(clock);
  shown = null;
  drawPairing();
}

/** Once the phone has used the code, the code is gone and its name is said. */
function noticeNewDevice(devices: SettingsView["station"]["devices"]): void {
  const arrived = shown ? devices.find((device) => !shown?.known.has(device.id)) : undefined;
  if (!arrived) return;
  forgetCode();
  stamp(`${arrived.name} is connected`);
}

function watchForPhone(onView: (fresh: SettingsView) => void): void {
  window.clearTimeout(clock);
  clock = window.setTimeout(() => {
    if (!shown) return;
    if (Date.now() >= shown.view.expiresAt) {
      forgetCode();
      stamp("The code has run out. Show a new one.", true);
      return;
    }
    redrawFromSaved(onView);
    watchForPhone(onView);
  }, LOOK_FOR_PHONE_MS);
}

function renderQrSvg(container: HTMLElement, matrix: QrMatrix): void {
  const svgNs = "http://www.w3.org/2000/svg";
  const quiet = 4;
  const total = matrix.size + quiet * 2;
  const svg = document.createElementNS(svgNs, "svg");
  svg.setAttribute("viewBox", `0 0 ${total} ${total}`);
  svg.setAttribute("shape-rendering", "crispEdges");
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", "QR code with the pairing code");

  const bg = document.createElementNS(svgNs, "rect");
  bg.setAttribute("width", String(total));
  bg.setAttribute("height", String(total));
  bg.setAttribute("fill", "#ffffff");
  svg.append(bg);

  const parts: string[] = [];
  for (let r = 0; r < matrix.size; r += 1) {
    const row = matrix.modules[r];
    if (!row) continue;
    for (let c = 0; c < matrix.size; c += 1) {
      if (row[c]) parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`);
    }
  }
  const path = document.createElementNS(svgNs, "path");
  path.setAttribute("d", parts.join(""));
  path.setAttribute("fill", "#11162a");
  svg.append(path);
  container.replaceChildren(svg);
}

export function showSignIn(view: SettingsView): void {
  const account = view.stationAccount;
  const state = element("signin-state");
  state.classList.toggle("unset", !account.set);
  state.textContent = account.set
    ? `Set. The name is ${account.username ?? "?"}${
        account.changedAt
          ? `; the password was last changed ${new Date(account.changedAt).toLocaleString()}`
          : ""
      }.`
    : "Not chosen yet. Until then, a paired phone cannot use her.";
  const name = element<HTMLInputElement>("signin-name");
  if (!signInNameTouched && document.activeElement !== name) name.value = account.username ?? "";
  element<HTMLButtonElement>("signin-save").textContent = account.set
    ? "Change name and password"
    : "Save name and password";
  const asked = account.resetAsked;
  element("reset-asked").hidden = asked === null;
  element("reset-asked-text").textContent = asked
    ? `${asked.device.slice(0, 70)} asked for the sign-in password to be reset at ${new Date(
        asked.at,
      ).toLocaleTimeString([], {
        hour: "2-digit",
        minute: "2-digit",
      })}. If that was you, set a new one below. If it was not, remove that device.`
    : "";
}

export function showStation(view: SettingsView, onView: (fresh: SettingsView) => void): void {
  const { station } = view;
  showSignIn(view);
  element<HTMLInputElement>("station").checked = station.on;
  const open = station.on && station.addresses.length > 0;
  const network = (station.addresses[0] ?? "").replace(
    /^https:\/\/(\d+\.\d+\.\d+)\.\d+:.*$/,
    "$1.0/24",
  );
  const byWindows = station.firewall === "windows-defender" || station.platform === "win32";
  element("pair-firewall-cmd").textContent =
    station.firewall === "ufw"
      ? `sudo ufw allow from ${network || "192.168.0.0/16"} to any port ${station.port} proto tcp`
      : station.firewall === "firewalld"
        ? `sudo firewall-cmd --permanent --add-port=${station.port}/tcp && sudo firewall-cmd --reload`
        : `netsh advfirewall firewall add rule name="Astra Navi Station" dir=in action=allow protocol=TCP localport=${station.port} profile=private`;
  element("pair-firewall-text").textContent = [
    "Both must be in the same Wi-Fi.",
    byWindows
      ? "Set that Wi-Fi to Private in Windows, then let her through Windows Defender Firewall. This command does it, in a terminal opened as administrator:"
      : station.firewall === "ufw" || station.firewall === "firewalld"
        ? `This PC's firewall (${station.firewall}) is on. Let her through once, in a terminal:`
        : `A firewall on this PC may be in the way: it has to let in TCP port ${station.port}. On Windows, this command does it:`,
  ].join(" ");
  element("station-note").textContent = open
    ? "On. Only devices you pair here can use her."
    : station.on
      ? "On, but this PC is in no home network right now."
      : "Off. Nothing outside this PC can reach her.";
  element("pair-address").textContent =
    `Open ${station.addresses.join(" or ")} in the browser of the other device, https:// included, and type the code.`;
  const print = station.fingerprint?.slice(-47) ?? "?";
  element("pair-print").textContent = print;
  element("pair-fingerprint").textContent =
    `Its browser will warn that it does not know the certificate: she made it herself, on this PC. It is hers if its SHA-256 fingerprint ends in ${print}.`;
  element("station-pairing").hidden = !open;
  element("pair-needs-signin").hidden = view.stationAccount.set;
  if (!open) forgetCode();
  else noticeNewDevice(station.devices);
  element("station-devices").hidden = station.devices.length === 0;
  drawList(element("devices"), station.devices, () =>
    station.devices.map((device) => {
      const item = document.createElement("li");
      const name = document.createElement("span");
      const paired = new Date(device.pairedAt);
      const since = Number.isNaN(paired.getTime())
        ? ""
        : `paired ${paired.toLocaleDateString(undefined, { day: "numeric", month: "long" })}, `;
      name.textContent = device.lastSeenAt
        ? `${device.name} (${since}last seen ${new Date(device.lastSeenAt).toLocaleString()})`
        : `${device.name} (${since}not seen yet)`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "danger";
      remove.dataset["keep"] = device.id;
      remove.textContent = "Remove";
      remove.addEventListener("click", () => {
        void bridge
          .forgetDevice(device.id)
          .then((fresh) => {
            onView(fresh);
            stamp("Removed");
          })
          .catch((error: unknown) => stamp(ipcErrorText(error, "Not removed"), true));
      });
      item.append(name);
      if (device.talksSince !== null) {
        name.append(
          document.createElement("br"),
          `May talk to her since ${new Date(device.talksSince).toLocaleString([], {
            weekday: "long",
            hour: "2-digit",
            minute: "2-digit",
          })}. You allowed that on your phone.`,
        );
        const end = document.createElement("button");
        end.type = "button";
        end.className = "quiet";
        end.textContent = "End talking";
        end.addEventListener("click", () => {
          void bridge
            .endDeviceTalk(device.id)
            .then((fresh) => {
              onView(fresh);
              stamp("Ended");
            })
            .catch((error: unknown) => stamp(ipcErrorText(error, "Not ended"), true));
        });
        item.append(end);
      }
      item.append(remove);
      return item;
    }),
  );
  const openMissions = station.openMissions ?? [];
  const pinnedMission = station.pinnedMission ?? null;
  element("station-missions").hidden = openMissions.length === 0 && pinnedMission === null;
  element("pinned-mission-note").textContent = pinnedMission
    ? `Your phone can follow "${pinnedMission.title}" (${pinnedMission.done} of ${pinnedMission.total} steps done). It does not see your conversations or your screen.`
    : "None is shown on your phone.";
  drawList(element("pinned-missions"), openMissions, () =>
    openMissions.map((mission) => {
      const item = document.createElement("li");
      const label = document.createElement("span");
      label.textContent = `${mission.title} (${TASK_STATE_WORDS[mission.state as keyof typeof TASK_STATE_WORDS]?.name ?? mission.state})`;
      const button = document.createElement("button");
      button.type = "button";
      button.dataset["keep"] = mission.id;
      if (mission.pinned) {
        button.className = "quiet";
        button.textContent = "Stop showing";
        button.addEventListener("click", () => {
          void bridge
            .pinMission(null)
            .then((fresh) => {
              onView(fresh);
              stamp("Unpinned");
            })
            .catch((error: unknown) => stamp(ipcErrorText(error, "Not unpinned"), true));
        });
      } else {
        button.textContent = "Show on my phone";
        button.addEventListener("click", () => {
          void bridge
            .pinMission(mission.id)
            .then((fresh) => {
              onView(fresh);
              stamp("Pinned");
            })
            .catch((error: unknown) => stamp(ipcErrorText(error, "Not pinned"), true));
        });
      }
      item.append(label, button);
      return item;
    }),
  );
  element("ping-row").hidden = !view.phoneLink;
  element<HTMLInputElement>("pingPhone").checked = view.pingPhone;
}

export function wireDevices(onView: (fresh: SettingsView) => void): void {
  element("pair-step-2").after(buildPanelNode(document, HER_PRINT));
  element<HTMLInputElement>("signin-name").addEventListener("input", () => {
    signInNameTouched = true;
  });
  element<HTMLButtonElement>("reset-dismiss").addEventListener("click", () => {
    void bridge
      .dismissReset()
      .then(onView)
      .catch((error: unknown) => stamp(ipcErrorText(error, "Not dismissed"), true));
  });
  element<HTMLFormElement>("signin-form").addEventListener("submit", (event) => {
    event.preventDefault();
    const name = element<HTMLInputElement>("signin-name");
    const password = element<HTMLInputElement>("signin-password");
    const again = element<HTMLInputElement>("signin-again");
    const note = element("signin-note");
    const save = element<HTMLButtonElement>("signin-save");
    note.textContent = "";
    if (password.value !== again.value) {
      note.textContent = "The two passwords are not the same.";
      again.focus();
      return;
    }
    save.disabled = true;
    bridge
      .setStationAccount(name.value, password.value)
      .then(
        (result) => {
          if (!result.ok) {
            note.textContent = result.why;
            return;
          }
          password.value = "";
          again.value = "";
          signInNameTouched = false;
          onView(result.view);
          note.textContent = "Saved. Every device has been signed out and signs in with these.";
          stamp("Saved");
        },
        () => {
          note.textContent = "The name and password could not be saved.";
        },
      )
      .finally(() => {
        save.disabled = false;
      });
  });

  drawPairing();
  for (const choice of element("pair-kind").querySelectorAll<HTMLInputElement>("input")) {
    choice.addEventListener("change", drawPairing);
  }
  element<HTMLButtonElement>("pair-open-signin").addEventListener("click", () => {
    element("sec-signin").scrollIntoView?.({ block: "start" });
    element<HTMLInputElement>("signin-name").focus();
  });
  const pair = element<HTMLButtonElement>("pair");
  pair.addEventListener("click", () => {
    pair.disabled = true;
    // Who is here already, so that the page can say when the new one arrives.
    void Promise.all([bridge.pairDevice(), bridge.load()])
      .then(([view, settings]) => {
        shown = { view, known: new Set(settings.station.devices.map((device) => device.id)) };
        drawPairing();
        watchForPhone(onView);
      })
      .catch((error: unknown) => stamp(ipcErrorText(error, "Switch her on for devices first."), true))
      .finally(() => {
        pair.disabled = false;
      });
  });

  element<HTMLButtonElement>("pair-firewall-copy").addEventListener("click", () => {
    const cmd = element("pair-firewall-cmd").textContent ?? "";
    if (!cmd) return;
    void navigator.clipboard
      ?.writeText(cmd)
      .then(() => stamp("Copied"))
      .catch(() => stamp("Mark the command and copy it", true));
  });
}
