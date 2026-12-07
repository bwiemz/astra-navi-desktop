import { createConnection, isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { validateMcpHttpUrl } from "./mcpClient.ts";
import {
  classifyPluginNetLocality,
  describePluginNetLocality,
  isForbiddenPluginAddress,
  judgeResolvedPluginDestination,
  normalizeNetHost,
  parsePluginNetDestination,
  type PluginNetDestination,
  type PluginNetLocality,
} from "./pluginNetBroker.ts";
import type { PluginManifest } from "./pluginSdk.ts";
import type {
  PluginConnectionAddableView,
  PluginConnectionEntryView,
} from "../shared/pluginConnections.ts";

/**
 * The connections a user sets up for a plugin: where a service is and, for some, the token or
 * password it wants. They are kept in `wave2.pluginConnections[<plugin id>]` through
 * `ConfigStore`: `destinations` is what the network broker lets the plugin reach, `settings`
 * is handed to the plugin as `context.settings`. Text settings are sealed with the other
 * settings secrets (`configSecrets.ts`); nothing here stores or seals anything itself.
 *
 * An address is checked here, in the main process or the daemon, with the rules the broker
 * enforces (`parsePluginNetDestination`, `isForbiddenPluginAddress`, and at test time
 * `judgeResolvedPluginDestination`), so what Settings accepts is what a run would be allowed.
 */

export type PluginSettingValue = string | number | boolean | string[];

export interface PluginConnectionConfig {
  destinations: string[];
  settings: Record<string, PluginSettingValue>;
  /**
   * For each token or password in `settings`, by its setting name, the one address it was
   * saved for (`scheme://host:port`). A secret is handed to a run only while its connection
   * still points there; a secret with no entry here is handed to none.
   */
  secretOrigins?: Record<string, string>;
}

export interface PluginConnectionSpec {
  key: string;
  label: string;
  /** What the plugin uses it for, said to the user. */
  purpose: string;
  /** The plugin setting that holds the address. Absent: the address is only a destination. */
  addressSetting?: string;
  /** The plugin can have several (the setting is a list, or it is the list of extras). */
  many: boolean;
  /** The plugin setting that holds the token or password, if it takes one. */
  secretSetting?: string;
  secretLabel?: string;
  /** URL schemes the plugin understands. Empty: `host:port` or any supported URL. */
  schemes: readonly string[];
  /** True when the plugin has an address of its own (its manifest's) and this one is optional. */
  addressOptional?: boolean;
  /** True when this connection must strictly target `http://127.0.0.1:<port>` (rejects localhost / ::1 / non-loopback). */
  strictIpv4Loopback?: boolean;
  placeholder: string;
}

/**
 * The connections each bundled plugin asks for. They are listed here, not in the manifests,
 * because the manifests are signed with the release key; the setting names are the ones each
 * plugin reads from `context.settings` (`tests/pluginConnectionsSettings.test.ts` checks them
 * against the plugins' own source).
 */
export const BUNDLED_PLUGIN_CONNECTIONS: Readonly<Record<string, readonly PluginConnectionSpec[]>> =
  {
    "home-assistant-mqtt": [
      {
        key: "home-assistant",
        label: "Home Assistant",
        purpose:
          "Lists your entities, reads sensor states and calls services through Home Assistant on your local network.",
        addressSetting: "haUrl",
        many: false,
        secretSetting: "haToken",
        secretLabel: "Long-lived access token",
        schemes: ["http", "https"],
        placeholder: "http://homeassistant.local:8123",
      },
    ],
    "obs-cohost": [
      {
        key: "obs",
        label: "OBS WebSocket",
        purpose:
          "Reads whether OBS is streaming or recording and switches scenes. With no address it uses ws://127.0.0.1:4455, the one in its manifest.",
        addressSetting: "obsUrl",
        many: false,
        secretSetting: "obsPassword",
        secretLabel: "WebSocket server password",
        schemes: ["ws", "wss"],
        addressOptional: true,
        placeholder: "ws://127.0.0.1:4455",
      },
    ],
    "homelab-ops": [
      {
        key: "health",
        label: "Health address",
        purpose:
          "A health URL of one of your machines or services. The plugin sends it one GET request and reports what answered.",
        addressSetting: "homelabHealthUrls",
        many: true,
        schemes: ["http", "https"],
        placeholder: "http://192.168.1.20:9100/health",
      },
    ],
    "coding-companion": [
      {
        key: "ide-bridge",
        label: "IDE Bridge",
        purpose:
          "Connects to Astra's local IDE Bridge on this computer for live diagnostics, cursor symbol lookup, and workspace test execution.",
        addressSetting: "ideBridgeUrl",
        many: false,
        secretSetting: "ideBridgeToken",
        secretLabel: "IDE Bridge bearer token",
        schemes: ["http"],
        strictIpv4Loopback: true,
        placeholder: "http://127.0.0.1:47822",
      },
    ],
  };

/** An address with no setting behind it: only something the plugin is allowed to reach. */
export const OTHER_ADDRESS_SPEC: PluginConnectionSpec = {
  key: "other",
  label: "Other address",
  purpose:
    "An extra address this plugin may reach. Add one only when the plugin's own instructions ask for it.",
  many: true,
  schemes: [],
  placeholder: "192.168.1.20:8080",
};

/** Most addresses one plugin can have (the settings file allows eight destinations). */
export const MAX_PLUGIN_ADDRESSES = 8;

/** The connections a plugin can have: the ones it asks for, then extra addresses if it has a network permission. */
export function pluginConnectionSpecs(manifest: PluginManifest): PluginConnectionSpec[] {
  const specs = [...(BUNDLED_PLUGIN_CONNECTIONS[manifest.id] ?? [])];
  const hasNetwork =
    manifest.permissions.includes("connect_mcp") || manifest.permissions.includes("read_web");
  if (hasNetwork) specs.push(OTHER_ADDRESS_SPEC);
  return specs;
}

function hostPort(d: PluginNetDestination): string {
  return `${d.host.includes(":") ? `[${d.host}]` : d.host}:${d.port}`;
}

/**
 * The scheme, host and port an address names, as `scheme://host:port` with the scheme's port
 * filled in: what a token saved with that address is bound to. Null for an address that is not
 * a URL a plugin could reach.
 */
export function pluginAddressOrigin(address: string): string | null {
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(address.trim())?.[1]?.toLowerCase();
  if (!scheme) return null;
  const destination = parsePluginNetDestination(address);
  if (!destination) return null;
  return `${scheme}://${hostPort({ ...destination, host: normalizeNetHost(destination.host) })}`;
}

/** The scheme a connection of this kind speaks for the same server over the other family. */
const SCHEME_TWIN: Readonly<Record<string, string>> = {
  http: "ws",
  https: "wss",
  ws: "http",
  wss: "https",
};

/**
 * The address a connection uses when the user gave none: the plugin's own, from its manifest
 * (`mcpServer.url`), in the scheme the connection speaks. Null when it has no address of its
 * own, or the connection must be given one.
 */
function manifestOrigin(manifest: PluginManifest, spec: PluginConnectionSpec): string | null {
  if (spec.addressOptional !== true) return null;
  const server = manifest.mcpServer;
  if (server?.transport !== "http" || !server.url) return null;
  const origin = pluginAddressOrigin(server.url);
  if (!origin || spec.schemes.length === 0) return origin;
  const scheme = origin.slice(0, origin.indexOf(":"));
  if (spec.schemes.includes(scheme)) return origin;
  const twin = SCHEME_TWIN[scheme];
  return twin && spec.schemes.includes(twin) ? `${twin}${origin.slice(scheme.length)}` : null;
}

/** Where this connection points now: the address the user saved, or the plugin's own. */
function connectionOrigin(
  manifest: PluginManifest,
  spec: PluginConnectionSpec,
  settings: Readonly<Record<string, PluginSettingValue>>,
): string | null {
  const address = settingAddresses(settings, spec)[0];
  return address ? pluginAddressOrigin(address) : manifestOrigin(manifest, spec);
}

/** The setting names of the secrets a run may be given now, and the address each is for. */
function usableSecrets(
  manifest: PluginManifest,
  connection: PluginConnectionConfig,
): Map<string, string> {
  const out = new Map<string, string>();
  for (const spec of pluginConnectionSpecs(manifest)) {
    if (!spec.secretSetting) continue;
    const secret = connection.settings[spec.secretSetting];
    if (typeof secret !== "string" || !secret) continue;
    const bound = connection.secretOrigins?.[spec.secretSetting];
    const now = connectionOrigin(manifest, spec, connection.settings);
    if (bound && now && bound === now) out.set(spec.secretSetting, bound);
  }
  return out;
}

/**
 * The settings one run of the plugin is given. A token or password goes only to a run whose
 * connection still points at the address it was saved for; every other secret is left out,
 * and the user is asked for it again (`listPluginConnections` says so). `secretHosts` are the
 * `host:port` of the secrets that are in: a run holding them may reach those and nothing else
 * (see `PluginSandboxExecuteRequest.onlyDestinations`).
 */
export function pluginSettingsForRun(
  manifest: PluginManifest,
  connection: PluginConnectionConfig,
): { settings: Record<string, PluginSettingValue>; secretHosts: string[] } {
  const usable = usableSecrets(manifest, connection);
  const secretNames = new Set(
    pluginConnectionSpecs(manifest).flatMap((spec) =>
      spec.secretSetting ? [spec.secretSetting] : [],
    ),
  );
  const settings: Record<string, PluginSettingValue> = {};
  for (const [name, value] of Object.entries(connection.settings)) {
    if (secretNames.has(name) && !usable.has(name)) continue;
    settings[name] = value;
  }
  const secretHosts = [
    ...new Set(
      [...usable.values()].flatMap((origin) => {
        const parsed = parsePluginNetDestination(origin);
        return parsed ? [hostPort(parsed)] : [];
      }),
    ),
  ];
  return { settings, secretHosts };
}

function where(locality: PluginNetLocality): string {
  return locality === "name"
    ? describePluginNetLocality(locality)
    : `on ${describePluginNetLocality(locality)}`;
}

/**
 * An address as it may be shown or answered: without its query and fragment, which can hold a
 * key. One can only be there when the settings were written by hand or by an older version.
 */
export function shownAddress(address: string): string {
  const cut = address.search(/[?#]/);
  return cut === -1 ? address : address.slice(0, cut);
}

/** True when `given` names the saved address, as saved or as it is shown. */
function sameAddress(saved: string, given: string): boolean {
  return saved === given || shownAddress(saved) === given;
}

export type PluginAddressCheck =
  | {
      ok: true;
      address: string;
      destination: PluginNetDestination;
      hostPort: string;
      locality: PluginNetLocality;
    }
  | { ok: false; why: string };

/**
 * Checks an address the user typed, before it is saved. No name is looked up here: that
 * happens when the plugin connects, or when the user presses Test.
 */
export function validatePluginConnectionAddress(
  raw: string,
  spec: Pick<PluginConnectionSpec, "schemes" | "label" | "strictIpv4Loopback">,
): PluginAddressCheck {
  const address = raw.trim();
  if (!address) return { ok: false, why: `Enter the address of ${spec.label}.` };
  const scheme = /^([a-z][a-z0-9+.-]*):\/\//i.exec(address)?.[1]?.toLowerCase() ?? null;
  if (spec.schemes.length > 0 && (!scheme || !spec.schemes.includes(scheme))) {
    return {
      ok: false,
      why: `This address must start with ${spec.schemes.map((s) => `${s}://`).join(" or ")}. Check the address and try again.`,
    };
  }
  if (scheme && /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*@/i.test(address)) {
    return {
      ok: false,
      why: "This address has a user name or password in it. Remove them, and put the token in the token field.",
    };
  }
  if (/[?#]/.test(address)) {
    // An address is shown on screen and in lists; a token is not. Keep keys out of it.
    return {
      ok: false,
      why: "This address has a ? or # part, which can hold a key and would be shown with the address. Remove that part. A token goes in the token field.",
    };
  }
  if (spec.strictIpv4Loopback) {
    const strictMatch = /^http:\/\/127\.0\.0\.1:(\d{1,5})\/?$/i.exec(address);
    const strictPort = strictMatch ? Number(strictMatch[1]) : 0;
    if (!strictMatch || !Number.isInteger(strictPort) || strictPort < 1 || strictPort > 65535) {
      return {
        ok: false,
        why: `${spec.label} only accepts http://127.0.0.1:<port> (localhost, ::1, and other hosts are not allowed).`,
      };
    }
  }
  const destination = parsePluginNetDestination(address);
  if (!destination) {
    return {
      ok: false,
      why: scheme
        ? "This address could not be read. Use a full URL such as http://192.168.1.20:8123."
        : "This address could not be read. Use host:port, such as 192.168.1.20:8080, or a full URL.",
    };
  }
  if (isIP(destination.host) !== 0 && isForbiddenPluginAddress(destination.host)) {
    return {
      ok: false,
      why: `${destination.host} is a link-local, unspecified or multicast address, which a plugin may never reach. Use the address of the service itself.`,
    };
  }
  if (scheme) {
    // The rule for an MCP server added by hand: plain http and ws only on this computer or
    // the local network, so a token is not sent across the internet unencrypted.
    const asHttp = address.replace(/^ws(s?):\/\//i, "http$1://");
    const checked = validateMcpHttpUrl(asHttp);
    if (!checked.ok) {
      return {
        ok: false,
        why: /^(?:http|ws):\/\//i.test(address)
          ? `An address that is not on this computer or your local network must be encrypted. Use ${scheme === "ws" ? "wss" : "https"}:// for ${destination.host}, or, if it is on your local network, its IP address or .local name.`
          : `This address is refused: ${checked.reason}`,
      };
    }
  }
  return {
    ok: true,
    address,
    destination,
    hostPort: hostPort(destination),
    locality: classifyPluginNetLocality(destination.host),
  };
}

function settingAddresses(
  settings: Readonly<Record<string, PluginSettingValue>>,
  spec: PluginConnectionSpec,
): string[] {
  if (!spec.addressSetting) return [];
  const value = settings[spec.addressSetting];
  if (Array.isArray(value)) return value.map((v) => v.trim()).filter(Boolean);
  if (typeof value !== "string" || !value.trim()) return [];
  return spec.many ? value.split(/[\s,]+/).filter(Boolean) : [value.trim()];
}

/** The `host:port` of every address held in a plugin's settings, by the specs that own them. */
function settingDestinations(
  settings: Readonly<Record<string, PluginSettingValue>>,
  specs: readonly PluginConnectionSpec[],
): string[] {
  const out: string[] = [];
  for (const spec of specs) {
    for (const address of settingAddresses(settings, spec)) {
      const parsed = parsePluginNetDestination(address);
      if (parsed && !out.includes(hostPort(parsed))) out.push(hostPort(parsed));
    }
  }
  return out;
}

/** Saved destinations that no setting accounts for: the "other addresses". */
function extraDestinations(
  connection: PluginConnectionConfig,
  specs: readonly PluginConnectionSpec[],
): string[] {
  const owned = new Set(settingDestinations(connection.settings, specs));
  return connection.destinations.filter((raw) => {
    const parsed = parsePluginNetDestination(raw);
    return !parsed || !owned.has(hostPort(parsed));
  });
}

function entryFor(
  spec: PluginConnectionSpec,
  address: string,
  settings: Readonly<Record<string, PluginSettingValue>>,
  usable: ReadonlyMap<string, string> = new Map(),
): PluginConnectionEntryView {
  const checked = address ? validatePluginConnectionAddress(address, spec) : null;
  const secret = spec.secretSetting ? settings[spec.secretSetting] : undefined;
  const saved = typeof secret === "string" && secret.length > 0;
  // Saved, but for another address (or before tokens were bound to one): not used, asked for.
  const stale = saved && spec.secretSetting !== undefined && !usable.has(spec.secretSetting);
  return {
    key: spec.key,
    label: spec.label,
    purpose: spec.purpose,
    many: spec.many,
    address: shownAddress(address),
    destination: checked?.ok ? checked.hostPort : null,
    locality: checked?.ok ? checked.locality : null,
    where: checked?.ok ? where(checked.locality) : null,
    takesSecret: spec.secretSetting !== undefined,
    secretLabel: spec.secretLabel ?? null,
    secretSet: saved,
    secretStale: stale,
    addressOptional: spec.addressOptional === true,
    placeholder: spec.placeholder,
    problem:
      checked && !checked.ok
        ? checked.why
        : stale
          ? `The ${(spec.secretLabel ?? "token").toLowerCase()} saved here was for another address, or saved before each one was kept for one address, so it is not used. Enter it again for this address.`
          : null,
  };
}

/**
 * A plugin's connections for display: every one it asks for (saved or not), one row for each
 * address where it can have several, and the extra addresses. No secret value is in the rows.
 */
export function listPluginConnections(
  manifest: PluginManifest,
  connection: PluginConnectionConfig | undefined,
): { connections: PluginConnectionEntryView[]; addable: PluginConnectionAddableView[] } {
  const specs = pluginConnectionSpecs(manifest);
  const current = connection ?? { destinations: [], settings: {} };
  const usable = usableSecrets(manifest, current);
  const connections: PluginConnectionEntryView[] = [];
  for (const spec of specs) {
    if (spec === OTHER_ADDRESS_SPEC) {
      for (const raw of extraDestinations(current, specs)) {
        connections.push(entryFor(spec, raw, current.settings));
      }
      continue;
    }
    const addresses = settingAddresses(current.settings, spec);
    if (!spec.many) {
      connections.push(entryFor(spec, addresses[0] ?? "", current.settings, usable));
    } else
      for (const address of addresses) connections.push(entryFor(spec, address, current.settings));
  }
  const addable = specs
    .filter((spec) => spec.many)
    .map((spec) => ({
      key: spec.key,
      label: spec.label,
      purpose: spec.purpose,
      placeholder: spec.placeholder,
    }));
  return { connections, addable };
}

export type PluginConnectionChange =
  { ok: true; connection: PluginConnectionConfig; message: string } | { ok: false; why: string };

function withDestinations(
  settings: Record<string, PluginSettingValue>,
  extras: readonly string[],
  specs: readonly PluginConnectionSpec[],
  secretOrigins: Record<string, string> = {},
): PluginConnectionChange {
  const destinations = [...settingDestinations(settings, specs)];
  for (const raw of extras) {
    const parsed = parsePluginNetDestination(raw);
    const text = parsed ? hostPort(parsed) : raw;
    if (!destinations.includes(text)) destinations.push(text);
  }
  if (destinations.length > MAX_PLUGIN_ADDRESSES) {
    return {
      ok: false,
      why: `A plugin can have at most ${MAX_PLUGIN_ADDRESSES} addresses. Remove one, then add this one.`,
    };
  }
  // Only the secrets still saved keep where they are for.
  const origins = Object.fromEntries(
    Object.entries(secretOrigins).filter(([name]) => typeof settings[name] === "string"),
  );
  return {
    ok: true,
    connection: {
      destinations,
      settings,
      ...(Object.keys(origins).length > 0 ? { secretOrigins: origins } : {}),
    },
    message: "",
  };
}

/** `list` with `address` in the place of `replaces`, or at the end; never twice. */
function withAddress(list: readonly string[], address: string, replaces: string): string[] {
  const at = replaces ? list.findIndex((item) => sameAddress(item, replaces)) : -1;
  const next = list.map((item, index) => (index === at ? address : item));
  if (at === -1) next.push(address);
  return next.filter((item, index) => item !== address || index === next.indexOf(address));
}

/**
 * The plugin's connection settings with one connection added or changed. Nothing is written
 * here; the caller saves the result through `ConfigStore`.
 */
export function applyPluginConnectionSave(
  manifest: PluginManifest,
  connection: PluginConnectionConfig | undefined,
  input: {
    key: string;
    address: string;
    secret?: string;
    clearSecret?: boolean;
    replaces?: string;
    keepAddress?: boolean;
  },
): PluginConnectionChange {
  const specs = pluginConnectionSpecs(manifest);
  const spec = specs.find((s) => s.key === input.key);
  if (!spec) {
    return {
      ok: false,
      why: `"${manifest.name}" has no connection called "${input.key}". Pick one of: ${specs.map((s) => s.key).join(", ") || "none (it has no network permission)"}.`,
    };
  }
  const current = connection ?? { destinations: [], settings: {} };
  const settings = new Map<string, PluginSettingValue>(Object.entries(current.settings));
  let extras = extraDestinations(current, specs);
  const typed = input.address.trim();
  let saved = "";
  // Only the token changes: the saved address stays as it is and is not checked again, so
  // one that is no longer accepted does not keep its token from being changed or removed.
  const keep =
    input.keepAddress === true &&
    typed === "" &&
    !spec.many &&
    (spec.addressOptional === true || settingAddresses(current.settings, spec).length > 0);
  if (keep) {
    // Nothing to do to the address.
  } else if (typed || !spec.addressOptional) {
    const checked = validatePluginConnectionAddress(typed, spec);
    if (!checked.ok) return checked;
    saved = `${checked.hostPort}, ${where(checked.locality)}`;
    const replaces = input.replaces?.trim() ?? "";
    if (spec === OTHER_ADDRESS_SPEC) {
      const owner = specs.find(
        (s) =>
          s !== OTHER_ADDRESS_SPEC &&
          settingDestinations(current.settings, [s]).includes(checked.hostPort),
      );
      if (owner) {
        // Listed twice it would show once, and removing that connection would take both.
        return {
          ok: false,
          why: `${checked.hostPort} is already the address of ${owner.label} for this plugin, so there is nothing to add.`,
        };
      }
      extras = withAddress(extras, checked.hostPort, replaces);
    } else if (spec.addressSetting && spec.many) {
      const list = settingAddresses(Object.fromEntries(settings), spec);
      settings.set(spec.addressSetting, withAddress(list, checked.address, replaces));
    } else if (spec.addressSetting) {
      settings.set(spec.addressSetting, checked.address);
    }
  } else if (spec.addressSetting) {
    settings.delete(spec.addressSetting);
  }
  const origins = new Map(Object.entries(current.secretOrigins ?? {}));
  let dropped = false;
  if (spec.secretSetting) {
    const secret = input.secret ?? "";
    if (secret.length > 4000) {
      return {
        ok: false,
        why: "This token is too long (4,000 characters at most). Check what was pasted.",
      };
    }
    // A secret is kept for the one address its connection points at now, and given to no
    // other: see `pluginSettingsForRun`.
    const origin = connectionOrigin(manifest, spec, Object.fromEntries(settings));
    if (secret) {
      if (!origin) {
        return {
          ok: false,
          why: `Enter the address of ${spec.label} too: a ${(spec.secretLabel ?? "token").toLowerCase()} is kept for one address and used only there.`,
        };
      }
      settings.set(spec.secretSetting, secret);
      origins.set(spec.secretSetting, origin);
    } else if (input.clearSecret === true) {
      settings.delete(spec.secretSetting);
      origins.delete(spec.secretSetting);
    } else if (settings.has(spec.secretSetting) && origins.get(spec.secretSetting) !== origin) {
      // The address it was for is not this one: it is not carried over to the new one.
      settings.delete(spec.secretSetting);
      origins.delete(spec.secretSetting);
      dropped = true;
    }
  } else if (input.secret) {
    return { ok: false, why: `${spec.label} takes no token or password. Leave that field empty.` };
  }
  const next = withDestinations(
    Object.fromEntries(settings),
    extras,
    specs,
    Object.fromEntries(origins),
  );
  if (!next.ok) return next;
  const said = saved ? `Saved ${spec.label}: ${saved}.` : `Saved ${spec.label}.`;
  return {
    ...next,
    message: dropped
      ? `${said} The ${(spec.secretLabel ?? "token").toLowerCase()} saved before was for another address, so it was removed: enter the token again for this one.`
      : said,
  };
}

/** The plugin's connection settings with one connection (and its token) removed. */
export function applyPluginConnectionRemove(
  manifest: PluginManifest,
  connection: PluginConnectionConfig | undefined,
  input: { key: string; address?: string },
): PluginConnectionChange {
  const specs = pluginConnectionSpecs(manifest);
  const spec = specs.find((s) => s.key === input.key);
  const current = connection ?? { destinations: [], settings: {} };
  if (!spec)
    return { ok: false, why: `"${manifest.name}" has no connection called "${input.key}".` };
  const settings = new Map<string, PluginSettingValue>(Object.entries(current.settings));
  let extras = extraDestinations(current, specs);
  const address = input.address?.trim() ?? "";
  if (spec.many && !address) {
    return { ok: false, why: `Say which ${spec.label.toLowerCase()} to remove: give its address.` };
  }
  const notThere = {
    ok: false as const,
    why: `"${shownAddress(address)}" is not one of this plugin's addresses.`,
  };
  if (spec === OTHER_ADDRESS_SPEC) {
    const before = extras.length;
    extras = extras.filter((raw) => !sameAddress(raw, address));
    if (extras.length === before) return notThere;
  } else if (spec.addressSetting && spec.many) {
    const list = settingAddresses(Object.fromEntries(settings), spec);
    const hit = list.find((a) => sameAddress(a, address));
    if (hit === undefined) return notThere;
    const kept = list.filter((a) => a !== hit);
    if (kept.length > 0) settings.set(spec.addressSetting, kept);
    else settings.delete(spec.addressSetting);
  } else {
    if (spec.addressSetting) settings.delete(spec.addressSetting);
    if (spec.secretSetting) settings.delete(spec.secretSetting);
  }
  const next = withDestinations(
    Object.fromEntries(settings),
    extras,
    specs,
    current.secretOrigins ?? {},
  );
  if (!next.ok) return next;
  return {
    ...next,
    message: `Removed ${spec.label}${address ? ` (${shownAddress(address)})` : ""}.`,
  };
}

export interface PluginConnectionTestOptions {
  /** `user` for an address the user saved or typed; `plugin` for the manifest's own. */
  origin?: "plugin" | "user";
  reservedLoopbackPorts?: readonly number[];
  /** Set while offline mode is on: an address away from this computer is not tried. */
  offline?: boolean;
  timeoutMs?: number;
  /** Name resolution, replaceable in tests. Defaults to the system resolver. */
  resolveHost?: (host: string) => Promise<string[]>;
}

async function systemResolve(host: string): Promise<string[]> {
  const found = await lookup(host, { all: true, verbatim: true });
  return found.map((entry) => entry.address);
}

function connectFailure(code: string | undefined): string {
  switch (code) {
    case "ECONNREFUSED":
      return "nothing is listening there. Check that the service is running and the port is right";
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "this computer has no route to it. Check the address and that both are on the same network";
    case "ETIMEDOUT":
      return "it did not answer in time. Check the address and any firewall in between";
    default:
      return `the connection failed${code ? ` (${code})` : ""}. Check the address and the port`;
  }
}

/**
 * Tries an address the way a plugin run would reach it: looks the name up, applies the
 * broker's rules to what it resolves to, then opens one TCP connection and closes it.
 * Nothing is sent over it, and the token is not used.
 */
export async function testPluginConnectionAddress(
  check: Extract<PluginAddressCheck, { ok: true }>,
  options: PluginConnectionTestOptions = {},
): Promise<{ ok: boolean; message: string }> {
  const { destination, hostPort: target, locality } = check;
  if (options.offline === true && locality !== "this-machine") {
    return {
      ok: false,
      message: `Offline mode is on, so ${target} was not tried. Turn offline mode off, then test again.`,
    };
  }
  const timeoutMs = options.timeoutMs ?? 4000;
  let addresses: string[];
  if (isIP(destination.host) !== 0) {
    addresses = [destination.host];
  } else {
    let timer: NodeJS.Timeout | undefined;
    try {
      addresses = await Promise.race([
        (options.resolveHost ?? systemResolve)(destination.host),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error("lookup timed out")), timeoutMs);
        }),
      ]);
    } catch {
      addresses = [];
    } finally {
      clearTimeout(timer);
    }
    if (addresses.length === 0) {
      return {
        ok: false,
        message: `The name ${destination.host} could not be found. Check the spelling, or use the IP address instead.`,
      };
    }
  }
  const verdict = judgeResolvedPluginDestination({
    host: destination.host,
    port: destination.port,
    addresses,
    origin: options.origin ?? "user",
    locality,
    reservedLoopbackPorts: options.reservedLoopbackPorts ?? [],
  });
  if (!verdict.ok) {
    return { ok: false, message: `A plugin would be refused this address: ${verdict.reason}` };
  }
  const reached = classifyPluginNetLocality(verdict.address);
  const failure = await new Promise<string | null>((resolve) => {
    const socket = createConnection({ host: verdict.address, port: destination.port });
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(connectFailure("ETIMEDOUT"));
    }, timeoutMs);
    socket.once("connect", () => {
      clearTimeout(timer);
      socket.destroy();
      resolve(null);
    });
    socket.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(connectFailure(error.code));
    });
  });
  if (failure) {
    return { ok: false, message: `Could not connect to ${target}: ${failure}.` };
  }
  const at = verdict.address === destination.host ? "" : ` at ${verdict.address}`;
  return {
    ok: true,
    message: `Connected to ${target}${at}, ${where(reached)}. Nothing was sent, and the token was not used.`,
  };
}
