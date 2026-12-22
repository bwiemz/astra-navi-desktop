import {
  PORTAL_BUS_NAME,
  PORTAL_INTERFACES,
  PORTAL_OBJECT_PATH,
  REMOTE_DESKTOP_DEVICE_TYPES,
  SCREENCAST_CURSOR_MODES,
  SCREENCAST_SOURCE_TYPES,
} from "./constants.ts";
import { dbusVariant } from "./dbusWire.ts";
import {
  extractStreamNodeIds,
  generatePortalToken,
  parseDbusObjectPathReply,
  sanitizeToken,
} from "./probe.ts";
import type {
  CombinedRemoteDesktopScreenCastResult,
  ConnectToEisResult,
  DbusValue,
  GlobalShortcutsBindResult,
  GlobalShortcutSpec,
  PortalAdapterOpsHost,
  PortalOperationResult,
  RemoteDesktopSessionResult,
} from "./types.ts";

export async function bindGlobalShortcutsOp(
  host: PortalAdapterOpsHost,
  
    shortcuts: readonly GlobalShortcutSpec[],
    options?: {
      sessionToken?: string;
      parentWindow?: string;
      timeoutMs?: number;
      onActivated?: (shortcutId: string, timestamp: bigint) => void;
      onDeactivated?: (shortcutId: string, timestamp: bigint) => void;
    },
  ): Promise<PortalOperationResult<GlobalShortcutsBindResult>> {
    const caps = await host.probe();
    if (!caps.globalShortcuts.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        reason: caps.globalShortcuts.reason ?? "GlobalShortcuts portal is unavailable.",
        fallbackHint: caps.globalShortcuts.fallbackHint,
      };
    }

    const validShortcuts = shortcuts
      .map((s) => ({
        id: s.id.trim(),
        description: s.description.trim(),
        preferredTrigger: s.preferredTrigger?.trim(),
      }))
      .filter((s) => s.id.length > 0 && s.description.length > 0);
    if (validShortcuts.length === 0) {
      return {
        ok: false,
        unsupported: false,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        reason: "At least one shortcut with non-empty id and description is required.",
        fallbackHint: null,
      };
    }

    const handleToken = generatePortalToken("astra_gs_req");
    const sessionHandleToken = options?.sessionToken
      ? sanitizeToken(options.sessionToken)
      : generatePortalToken("astra_gs_sess");

    const bus = await host.ensurePersistentBus();
    if (bus) {
      try {
        const timeoutMs = options?.timeoutMs ?? 15_000;
        const createRes = await bus.callPortalRequest({
          iface: PORTAL_INTERFACES.GlobalShortcuts,
          member: "CreateSession",
          signature: "a{sv}",
          body: [
            {
              handle_token: dbusVariant("s", handleToken),
              session_handle_token: dbusVariant("s", sessionHandleToken),
            },
          ],
          handleToken,
          timeoutMs,
        });
        if (createRes.responseCode !== 0) {
          return {
            ok: false,
            unsupported: false,
            cancelled: createRes.responseCode === 1,
            portal: "GlobalShortcuts",
            compositor: caps.compositor,
            reason:
              createRes.responseCode === 1
                ? "GlobalShortcuts session creation was cancelled by the user."
                : `GlobalShortcuts CreateSession failed (response=${createRes.responseCode}).`,
            fallbackHint: caps.globalShortcuts.fallbackHint,
          };
        }

        const sessionHandle =
          typeof createRes.results["session_handle"] === "string"
            ? createRes.results["session_handle"]
            : `/org/freedesktop/portal/desktop/session/${bus.uniqueName.replace(/^:/, "").replace(/\./g, "_")}/${sessionHandleToken}`;
        host.activeSessions.add(sessionHandle);

        const bindToken = generatePortalToken("astra_gs_bind");
        const shortcutEntries: readonly DbusValue[] = validShortcuts.map((s) => [
          s.id,
          {
            description: dbusVariant("s", s.description),
            ...(s.preferredTrigger
              ? { preferred_trigger: dbusVariant("s", s.preferredTrigger) }
              : {}),
          },
        ]);
        const bindRes = await bus.callPortalRequest({
          iface: PORTAL_INTERFACES.GlobalShortcuts,
          member: "BindShortcuts",
          signature: "oa(sa{sv})sa{sv}",
          body: [
            sessionHandle,
            shortcutEntries,
            options?.parentWindow ?? "",
            { handle_token: dbusVariant("s", bindToken) },
          ],
          handleToken: bindToken,
          timeoutMs,
        });
        if (bindRes.responseCode !== 0) {
          await host.closeSession(sessionHandle);
          return {
            ok: false,
            unsupported: false,
            cancelled: bindRes.responseCode === 1,
            portal: "GlobalShortcuts",
            compositor: caps.compositor,
            reason:
              bindRes.responseCode === 1
                ? "GlobalShortcuts binding was cancelled by the user."
                : `GlobalShortcuts BindShortcuts failed (response=${bindRes.responseCode}).`,
            fallbackHint: caps.globalShortcuts.fallbackHint,
          };
        }

        let unsubscribeSignals: (() => void) | undefined;
        if (options?.onActivated || options?.onDeactivated) {
          const actRule = `type='signal',interface='${PORTAL_INTERFACES.GlobalShortcuts}',member='Activated'`;
          const deactRule = `type='signal',interface='${PORTAL_INTERFACES.GlobalShortcuts}',member='Deactivated'`;
          await bus.addMatch(actRule, 3_000);
          await bus.addMatch(deactRule, 3_000);
          const off = bus.onSignal((sig) => {
            if (sig.interface !== PORTAL_INTERFACES.GlobalShortcuts) return;
            if (sig.body[0] !== sessionHandle) return;
            const id = typeof sig.body[1] === "string" ? sig.body[1] : "";
            const ts = typeof sig.body[2] === "bigint" ? sig.body[2] : BigInt(Number(sig.body[2] ?? 0));
            if (sig.member === "Activated") options.onActivated?.(id, ts);
            else if (sig.member === "Deactivated") options.onDeactivated?.(id, ts);
          });
          const cleanup = (): void => {
            off();
            host.signalUnsubscribers.delete(cleanup);
            void bus.removeMatch(actRule);
            void bus.removeMatch(deactRule);
          };
          unsubscribeSignals = cleanup;
          host.signalUnsubscribers.add(cleanup);
        }

        return {
          ok: true,
          portal: "GlobalShortcuts",
          compositor: caps.compositor,
          data: {
            requestPath: bindRes.requestPath,
            sessionHandleToken,
            sessionHandle,
            shortcutIds: validShortcuts.map((s) => s.id),
            ...(unsubscribeSignals ? { unsubscribeSignals } : {}),
          },
        };
      } catch (error) {
        return {
          ok: false,
          unsupported: false,
          portal: "GlobalShortcuts",
          compositor: caps.compositor,
          reason: `GlobalShortcuts CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
          fallbackHint: caps.globalShortcuts.fallbackHint,
        };
      }
    }

    try {
      const out = await host.runner(
        "busctl",
        [
          "--user",
          "call",
          PORTAL_BUS_NAME,
          PORTAL_OBJECT_PATH,
          PORTAL_INTERFACES.GlobalShortcuts,
          "CreateSession",
          "a{sv}",
          "2",
          "handle_token",
          "s",
          handleToken,
          "session_handle_token",
          "s",
          sessionHandleToken,
        ],
        5_000,
      );
      const requestPath =
        parseDbusObjectPathReply(out) ??
        `/org/freedesktop/portal/desktop/request/local/${handleToken}`;
      return {
        ok: true,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        data: {
          requestPath,
          sessionHandleToken,
          shortcutIds: validShortcuts.map((s) => s.id),
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "GlobalShortcuts",
        compositor: caps.compositor,
        reason: `GlobalShortcuts CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.globalShortcuts.fallbackHint,
      };
    }
  }

export async function createRemoteDesktopSessionOp(
  host: PortalAdapterOpsHost,
  options?: {
    deviceTypes?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
    selectDevices?: boolean;
    start?: boolean;
    parentWindow?: string;
    timeoutMs?: number;
  }): Promise<PortalOperationResult<RemoteDesktopSessionResult>> {
    await host.loadPersistedRestoreTokens();
    const caps = await host.probe();
    if (!caps.remoteDesktop.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: caps.remoteDesktop.reason ?? "RemoteDesktop portal is unavailable.",
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }

    const handleToken = generatePortalToken("astra_rd_req");
    const sessionHandleToken = options?.sessionToken
      ? sanitizeToken(options.sessionToken)
      : generatePortalToken("astra_rd_sess");
    const requestedDevices =
      options?.deviceTypes ??
      (REMOTE_DESKTOP_DEVICE_TYPES.KEYBOARD | REMOTE_DESKTOP_DEVICE_TYPES.POINTER);
    const availableDevices = caps.remoteDesktop.deviceTypes ?? requestedDevices;
    const effectiveDevices = (requestedDevices & availableDevices) || availableDevices;
    const persistMode = caps.remoteDesktop.supportsPersistMode ? (options?.persistMode ?? 2) : 0;
    let restoreToken =
      options?.restoreToken?.trim() || host.restoreTokens.get("RemoteDesktop") || undefined;

    const bus = await host.ensurePersistentBus();
    if (bus) {
      try {
        const timeoutMs = options?.timeoutMs ?? 15_000;
        const createRes = await bus.callPortalRequest({
          iface: PORTAL_INTERFACES.RemoteDesktop,
          member: "CreateSession",
          signature: "a{sv}",
          body: [
            {
              handle_token: dbusVariant("s", handleToken),
              session_handle_token: dbusVariant("s", sessionHandleToken),
            },
          ],
          handleToken,
          timeoutMs,
        });
        if (createRes.responseCode !== 0) {
          return {
            ok: false,
            unsupported: false,
            cancelled: createRes.responseCode === 1,
            portal: "RemoteDesktop",
            compositor: caps.compositor,
            reason:
              createRes.responseCode === 1
                ? "RemoteDesktop session creation was cancelled by the user."
                : `RemoteDesktop CreateSession failed (response=${createRes.responseCode}).`,
            fallbackHint: caps.remoteDesktop.fallbackHint,
          };
        }

        const sessionHandle =
          typeof createRes.results["session_handle"] === "string"
            ? createRes.results["session_handle"]
            : `/org/freedesktop/portal/desktop/session/${bus.uniqueName.replace(/^:/, "").replace(/\./g, "_")}/${sessionHandleToken}`;
        host.activeSessions.add(sessionHandle);

        if (options?.selectDevices !== false) {
          const selToken = generatePortalToken("astra_rd_sel");
          const selOpts: Record<string, DbusValue> = {
            handle_token: dbusVariant("s", selToken),
            types: dbusVariant("u", effectiveDevices),
            ...(caps.remoteDesktop.supportsPersistMode
              ? { persist_mode: dbusVariant("u", persistMode) }
              : {}),
            ...(restoreToken ? { restore_token: dbusVariant("s", restoreToken) } : {}),
          };
          const selRes = await bus.callPortalRequest({
            iface: PORTAL_INTERFACES.RemoteDesktop,
            member: "SelectDevices",
            signature: "oa{sv}",
            body: [sessionHandle, selOpts],
            handleToken: selToken,
            timeoutMs,
          });
          if (selRes.responseCode !== 0) {
            await host.closeSession(sessionHandle);
            return {
              ok: false,
              unsupported: false,
              cancelled: selRes.responseCode === 1,
              portal: "RemoteDesktop",
              compositor: caps.compositor,
              reason:
                selRes.responseCode === 1
                  ? "RemoteDesktop device selection was cancelled by the user."
                  : `RemoteDesktop SelectDevices failed (response=${selRes.responseCode}).`,
              fallbackHint: caps.remoteDesktop.fallbackHint,
            };
          }
        }

        if (options?.start) {
          const startToken = generatePortalToken("astra_rd_start");
          const startRes = await bus.callPortalRequest({
            iface: PORTAL_INTERFACES.RemoteDesktop,
            member: "Start",
            signature: "osa{sv}",
            body: [
              sessionHandle,
              options.parentWindow ?? "",
              { handle_token: dbusVariant("s", startToken) },
            ],
            handleToken: startToken,
            timeoutMs,
          });
          if (startRes.responseCode !== 0) {
            await host.closeSession(sessionHandle);
            return {
              ok: false,
              unsupported: false,
              cancelled: startRes.responseCode === 1,
              portal: "RemoteDesktop",
              compositor: caps.compositor,
              reason:
                startRes.responseCode === 1
                  ? "RemoteDesktop start was cancelled by the user."
                  : `RemoteDesktop Start failed (response=${startRes.responseCode}).`,
              fallbackHint: caps.remoteDesktop.fallbackHint,
            };
          }
          const returnedToken =
            typeof startRes.results["restore_token"] === "string" &&
            startRes.results["restore_token"].trim()
              ? startRes.results["restore_token"].trim()
              : undefined;
          if (returnedToken) {
            restoreToken = returnedToken;
            await host.persistRestoreToken("RemoteDesktop", returnedToken);
          }
        }

        return {
          ok: true,
          portal: "RemoteDesktop",
          compositor: caps.compositor,
          data: {
            requestPath: createRes.requestPath,
            sessionHandleToken,
            sessionHandle,
            deviceTypes: effectiveDevices,
            persistMode,
            ...(restoreToken ? { restoreToken } : {}),
          },
        };
      } catch (error) {
        return {
          ok: false,
          unsupported: false,
          portal: "RemoteDesktop",
          compositor: caps.compositor,
          reason: `RemoteDesktop CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
          fallbackHint: caps.remoteDesktop.fallbackHint,
        };
      }
    }

    try {
      const out = await host.runner(
        "busctl",
        [
          "--user",
          "call",
          PORTAL_BUS_NAME,
          PORTAL_OBJECT_PATH,
          PORTAL_INTERFACES.RemoteDesktop,
          "CreateSession",
          "a{sv}",
          "2",
          "handle_token",
          "s",
          handleToken,
          "session_handle_token",
          "s",
          sessionHandleToken,
        ],
        5_000,
      );
      const requestPath =
        parseDbusObjectPathReply(out) ??
        `/org/freedesktop/portal/desktop/request/local/${handleToken}`;
      return {
        ok: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        data: {
          requestPath,
          sessionHandleToken,
          deviceTypes: effectiveDevices,
          persistMode,
          ...(restoreToken ? { restoreToken } : {}),
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: `RemoteDesktop CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
  }

export async function createCombinedRemoteDesktopScreenCastSessionOp(
  host: PortalAdapterOpsHost,
  options?: {
    deviceTypes?: number;
    sourceTypes?: number;
    cursorMode?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
    parentWindow?: string;
    timeoutMs?: number;
  }): Promise<PortalOperationResult<CombinedRemoteDesktopScreenCastResult>> {
    await host.loadPersistedRestoreTokens();
    const caps = await host.probe();
    if (!caps.remoteDesktop.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: caps.remoteDesktop.reason ?? "RemoteDesktop portal is unavailable.",
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
    if (!caps.screenCast.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: caps.screenCast.reason ?? "ScreenCast portal is unavailable.",
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }

    const bus = await host.ensurePersistentBus();
    if (!bus) {
      return {
        ok: false,
        unsupported: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: "Persistent D-Bus session bus is required for combined RemoteDesktop+ScreenCast sessions.",
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }

    const timeoutMs = options?.timeoutMs ?? 20_000;
    const handleToken = generatePortalToken("astra_rdsc_req");
    const sessionHandleToken = options?.sessionToken
      ? sanitizeToken(options.sessionToken)
      : generatePortalToken("astra_rdsc_sess");
    const requestedDevices =
      options?.deviceTypes ??
      (REMOTE_DESKTOP_DEVICE_TYPES.KEYBOARD | REMOTE_DESKTOP_DEVICE_TYPES.POINTER);
    const availableDevices = caps.remoteDesktop.deviceTypes ?? requestedDevices;
    const effectiveDevices = (requestedDevices & availableDevices) || availableDevices;

    const requestedSources =
      options?.sourceTypes ??
      (SCREENCAST_SOURCE_TYPES.MONITOR | SCREENCAST_SOURCE_TYPES.WINDOW);
    const availableSources = caps.screenCast.sourceTypes ?? requestedSources;
    const effectiveSources = (requestedSources & availableSources) || availableSources;
    const cursorMode = options?.cursorMode ?? SCREENCAST_CURSOR_MODES.EMBEDDED;
    const persistMode = caps.remoteDesktop.supportsPersistMode ? (options?.persistMode ?? 2) : 0;
    let restoreToken =
      options?.restoreToken?.trim() || host.restoreTokens.get("RemoteDesktop") || undefined;

    try {
      // Step 1: RemoteDesktop.CreateSession
      const createRes = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.RemoteDesktop,
        member: "CreateSession",
        signature: "a{sv}",
        body: [
          {
            handle_token: dbusVariant("s", handleToken),
            session_handle_token: dbusVariant("s", sessionHandleToken),
          },
        ],
        handleToken,
        timeoutMs,
      });
      if (createRes.responseCode !== 0) {
        return {
          ok: false,
          unsupported: false,
          cancelled: createRes.responseCode === 1,
          portal: "RemoteDesktop",
          compositor: caps.compositor,
          reason: `Combined RemoteDesktop CreateSession failed (response=${createRes.responseCode}).`,
          fallbackHint: caps.remoteDesktop.fallbackHint,
        };
      }
      const sessionHandle =
        typeof createRes.results["session_handle"] === "string"
          ? createRes.results["session_handle"]
          : `/org/freedesktop/portal/desktop/session/${bus.uniqueName.replace(/^:/, "").replace(/\./g, "_")}/${sessionHandleToken}`;
      host.activeSessions.add(sessionHandle);

      // Step 2: RemoteDesktop.SelectDevices — SOLE restore_token & persist_mode owner!
      const selDevToken = generatePortalToken("astra_rdsc_dev");
      const selDevOpts: Record<string, DbusValue> = {
        handle_token: dbusVariant("s", selDevToken),
        types: dbusVariant("u", effectiveDevices),
        ...(caps.remoteDesktop.supportsPersistMode
          ? { persist_mode: dbusVariant("u", persistMode) }
          : {}),
        ...(restoreToken ? { restore_token: dbusVariant("s", restoreToken) } : {}),
      };
      const selDevRes = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.RemoteDesktop,
        member: "SelectDevices",
        signature: "oa{sv}",
        body: [sessionHandle, selDevOpts],
        handleToken: selDevToken,
        timeoutMs,
      });
      if (selDevRes.responseCode !== 0) {
        await host.closeSession(sessionHandle);
        return {
          ok: false,
          unsupported: false,
          cancelled: selDevRes.responseCode === 1,
          portal: "RemoteDesktop",
          compositor: caps.compositor,
          reason: `Combined RemoteDesktop SelectDevices failed (response=${selDevRes.responseCode}).`,
          fallbackHint: caps.remoteDesktop.fallbackHint,
        };
      }

      // Step 3: ScreenCast.SelectSources on SAME sessionHandle — NEVER passes restore_token or persist_mode!
      const selSrcToken = generatePortalToken("astra_rdsc_src");
      const selSrcOpts: Record<string, DbusValue> = {
        handle_token: dbusVariant("s", selSrcToken),
        types: dbusVariant("u", effectiveSources),
        cursor_mode: dbusVariant("u", cursorMode),
      };
      const selSrcRes = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.ScreenCast,
        member: "SelectSources",
        signature: "oa{sv}",
        body: [sessionHandle, selSrcOpts],
        handleToken: selSrcToken,
        timeoutMs,
      });
      if (selSrcRes.responseCode !== 0) {
        await host.closeSession(sessionHandle);
        return {
          ok: false,
          unsupported: false,
          cancelled: selSrcRes.responseCode === 1,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason: `Combined ScreenCast SelectSources failed (response=${selSrcRes.responseCode}).`,
          fallbackHint: caps.screenCast.fallbackHint,
        };
      }

      // Step 4: RemoteDesktop.Start — rotates & persists restore_token encrypted in portal-tokens.enc
      const startToken = generatePortalToken("astra_rdsc_start");
      const startRes = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.RemoteDesktop,
        member: "Start",
        signature: "osa{sv}",
        body: [
          sessionHandle,
          options?.parentWindow ?? "",
          { handle_token: dbusVariant("s", startToken) },
        ],
        handleToken: startToken,
        timeoutMs,
      });
      if (startRes.responseCode !== 0) {
        await host.closeSession(sessionHandle);
        return {
          ok: false,
          unsupported: false,
          cancelled: startRes.responseCode === 1,
          portal: "RemoteDesktop",
          compositor: caps.compositor,
          reason: `Combined RemoteDesktop Start failed (response=${startRes.responseCode}).`,
          fallbackHint: caps.remoteDesktop.fallbackHint,
        };
      }

      const nodeIds = extractStreamNodeIds(startRes.results);
      const returnedToken =
        typeof startRes.results["restore_token"] === "string" &&
        startRes.results["restore_token"].trim()
          ? startRes.results["restore_token"].trim()
          : undefined;
      if (returnedToken) {
        restoreToken = returnedToken;
        await host.persistRestoreToken("RemoteDesktop", returnedToken);
      }

      return {
        ok: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        data: {
          requestPath: startRes.requestPath,
          sessionHandleToken,
          sessionHandle,
          deviceTypes: effectiveDevices,
          sourceTypes: effectiveSources,
          cursorMode,
          persistMode,
          nodeIds,
          ...(restoreToken ? { restoreToken } : {}),
          tokenStorageKey: host.tokenStorageKey(),
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: `Combined RemoteDesktop+ScreenCast session failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
  }

export async function connectToEisOp(
  host: PortalAdapterOpsHost,
  
    sessionHandle: string,
    options?: { timeoutMs?: number },
  ): Promise<PortalOperationResult<ConnectToEisResult>> {
    const caps = await host.probe();
    if (!caps.remoteDesktop.available || !caps.remoteDesktop.supportsConnectToEis) {
      return {
        ok: false,
        unsupported: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: `RemoteDesktop.ConnectToEIS is unavailable on ${caps.compositor}.`,
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
    const bus = await host.ensurePersistentBus();
    if (!bus) {
      return {
        ok: false,
        unsupported: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: "Persistent D-Bus session bus is required for RemoteDesktop.ConnectToEIS.",
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
    try {
      const reply = await bus.call(
        PORTAL_BUS_NAME,
        PORTAL_OBJECT_PATH,
        PORTAL_INTERFACES.RemoteDesktop,
        "ConnectToEIS",
        "oa{sv}",
        [sessionHandle, {}],
        { timeoutMs: options?.timeoutMs ?? 5_000 },
      );
      const fdOrToken = typeof reply[0] === "number" ? reply[0] : null;
      return {
        ok: true,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        data: {
          sessionHandle,
          connected: true,
          fdOrToken,
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "RemoteDesktop",
        compositor: caps.compositor,
        reason: `RemoteDesktop.ConnectToEIS failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.remoteDesktop.fallbackHint,
      };
    }
  }
