import {
  PORTAL_BUS_NAME,
  PORTAL_INTERFACES,
  PORTAL_OBJECT_PATH,
  SCREENCAST_CURSOR_MODES,
  SCREENCAST_SOURCE_TYPES,
} from "./constants.ts";
import { dbusVariant } from "./dbusWire.ts";
import {
  extractStreamNodeIds,
  generatePortalToken,
  parseDbusObjectPathReply,
  parsePipeWireNodeId,
  sanitizeToken,
} from "./probe.ts";
import type {
  BackgroundRequestOptions,
  BackgroundRequestResult,
  DbusValue,
  PortalAdapterOpsHost,
  PortalOperationResult,
  ScreenCastSessionResult,
  ScreenCastStartResult,
} from "./types.ts";

export async function createScreenCastSessionOp(
  host: PortalAdapterOpsHost,
  options?: {
    sourceTypes?: number;
    cursorMode?: number;
    persistMode?: 0 | 1 | 2;
    sessionToken?: string;
    restoreToken?: string;
    selectSources?: boolean;
    /**
     * When true, `ScreenCast.SelectSources()` is participating in a combined RemoteDesktop+ScreenCast
     * session where `RemoteDesktop.SelectDevices()` is the SOLE `restore_token` owner per spec:
     * `restore_token` and `persist_mode` are strictly omitted from `ScreenCast.SelectSources()`.
     */
    combinedWithRemoteDesktop?: boolean;
    timeoutMs?: number;
  }): Promise<PortalOperationResult<ScreenCastSessionResult>> {
    await host.loadPersistedRestoreTokens();
    const caps = await host.probe();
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

    const handleToken = generatePortalToken("astra_sc_req");
    const sessionHandleToken = options?.sessionToken
      ? sanitizeToken(options.sessionToken)
      : generatePortalToken("astra_sc_sess");
    const requestedSources =
      options?.sourceTypes ??
      (SCREENCAST_SOURCE_TYPES.MONITOR | SCREENCAST_SOURCE_TYPES.WINDOW);
    const availableSources = caps.screenCast.sourceTypes ?? requestedSources;
    const effectiveSources = (requestedSources & availableSources) || availableSources;
    const cursorMode = options?.cursorMode ?? SCREENCAST_CURSOR_MODES.EMBEDDED;
    const combined = options?.combinedWithRemoteDesktop === true;
    const persistMode =
      !combined && caps.screenCast.supportsPersistMode ? (options?.persistMode ?? 2) : 0;
    const restoreToken = combined
      ? undefined
      : options?.restoreToken?.trim() || host.restoreTokens.get("ScreenCast") || undefined;

    const bus = await host.ensurePersistentBus();
    if (bus) {
      try {
        const timeoutMs = options?.timeoutMs ?? 15_000;
        const createRes = await bus.callPortalRequest({
          iface: PORTAL_INTERFACES.ScreenCast,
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
            portal: "ScreenCast",
            compositor: caps.compositor,
            reason:
              createRes.responseCode === 1
                ? "ScreenCast session creation was cancelled by the user."
                : `ScreenCast CreateSession rejected (response=${createRes.responseCode}).`,
            fallbackHint: caps.screenCast.fallbackHint,
          };
        }
        const sessionHandle =
          typeof createRes.results["session_handle"] === "string"
            ? createRes.results["session_handle"]
            : `/org/freedesktop/portal/desktop/session/${bus.uniqueName.replace(/^:/, "").replace(/\./g, "_")}/${sessionHandleToken}`;
        host.activeSessions.add(sessionHandle);

        if (options?.selectSources !== false) {
          const selectToken = generatePortalToken("astra_sc_sel");
          const selectOpts: Record<string, DbusValue> = {
            handle_token: dbusVariant("s", selectToken),
            types: dbusVariant("u", effectiveSources),
            cursor_mode: dbusVariant("u", cursorMode),
            ...(!combined && caps.screenCast.supportsPersistMode
              ? { persist_mode: dbusVariant("u", persistMode) }
              : {}),
            ...(!combined && restoreToken ? { restore_token: dbusVariant("s", restoreToken) } : {}),
          };
          const selectRes = await bus.callPortalRequest({
            iface: PORTAL_INTERFACES.ScreenCast,
            member: "SelectSources",
            signature: "oa{sv}",
            body: [sessionHandle, selectOpts],
            handleToken: selectToken,
            timeoutMs,
          });
          if (selectRes.responseCode !== 0) {
            await host.closeSession(sessionHandle);
            return {
              ok: false,
              unsupported: false,
              cancelled: selectRes.responseCode === 1,
              portal: "ScreenCast",
              compositor: caps.compositor,
              reason:
                selectRes.responseCode === 1
                  ? "ScreenCast source selection was cancelled by the user."
                  : `ScreenCast SelectSources failed (response=${selectRes.responseCode}).`,
              fallbackHint: caps.screenCast.fallbackHint,
            };
          }
        }

        return {
          ok: true,
          portal: "ScreenCast",
          compositor: caps.compositor,
          data: {
            requestPath: createRes.requestPath,
            sessionHandleToken,
            sessionHandle,
            sourceTypes: effectiveSources,
            cursorMode,
            persistMode,
            ...(restoreToken ? { restoreToken } : {}),
          },
        };
      } catch (error) {
        return {
          ok: false,
          unsupported: false,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason: `ScreenCast CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
          fallbackHint: caps.screenCast.fallbackHint,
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
          PORTAL_INTERFACES.ScreenCast,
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
        portal: "ScreenCast",
        compositor: caps.compositor,
        data: {
          requestPath,
          sessionHandleToken,
          sourceTypes: effectiveSources,
          cursorMode,
          persistMode,
          ...(restoreToken ? { restoreToken } : {}),
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: `ScreenCast CreateSession failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }
  }

export async function startScreenCastSessionOp(
  host: PortalAdapterOpsHost,
  
    sessionHandle: string,
    options?: { parentWindow?: string; timeoutMs?: number },
  ): Promise<PortalOperationResult<ScreenCastStartResult>> {
    const caps = await host.probe();
    const bus = await host.ensurePersistentBus();
    if (!bus) {
      return {
        ok: false,
        unsupported: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: "Persistent D-Bus session bus is required to start a ScreenCast session.",
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }
    const handleToken = generatePortalToken("astra_sc_start");
    try {
      const res = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.ScreenCast,
        member: "Start",
        signature: "osa{sv}",
        body: [
          sessionHandle,
          options?.parentWindow ?? "",
          { handle_token: dbusVariant("s", handleToken) },
        ],
        handleToken,
        timeoutMs: options?.timeoutMs ?? 20_000,
      });
      if (res.responseCode !== 0) {
        return {
          ok: false,
          unsupported: false,
          cancelled: res.responseCode === 1,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason:
            res.responseCode === 1
              ? "ScreenCast start was cancelled by the user."
              : `ScreenCast Start failed (response=${res.responseCode}).`,
          fallbackHint: caps.screenCast.fallbackHint,
        };
      }
      const nodeIds = extractStreamNodeIds(res.results);
      const restoreToken =
        typeof res.results["restore_token"] === "string" && res.results["restore_token"].trim()
          ? res.results["restore_token"].trim()
          : undefined;
      if (restoreToken) {
        await host.persistRestoreToken("ScreenCast", restoreToken);
      }
      return {
        ok: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        data: {
          requestPath: res.requestPath,
          sessionHandle,
          nodeIds,
          ...(restoreToken ? { restoreToken } : {}),
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: `ScreenCast Start failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }
  }

export async function captureScreenFrameOp(
  host: PortalAdapterOpsHost,
  
    outPath: string,
    options?: { timeoutMs?: number; sessionToken?: string; restoreToken?: string },
  ): Promise<PortalOperationResult<{ nodeId?: number; outPath: string; restoreToken?: string }>> {
    const caps = await host.probe();
    const timeoutMs = options?.timeoutMs ?? 8_000;
    const session = await host.createScreenCastSession({
      sourceTypes: SCREENCAST_SOURCE_TYPES.MONITOR,
      cursorMode: SCREENCAST_CURSOR_MODES.EMBEDDED,
      persistMode: 2,
      sessionToken: options?.sessionToken,
      restoreToken: options?.restoreToken,
      timeoutMs,
    });
    if (!session.ok) {
      return session;
    }

    if (session.data.sessionHandle && host.isPersistentBusConnected()) {
      const started = await host.startScreenCastSession(session.data.sessionHandle, { timeoutMs });
      if (!started.ok) {
        await host.closeSession(session.data.sessionHandle);
        return started;
      }
      const nodeId = started.data.nodeIds[0] ?? null;
      if (nodeId === null || !/^\d+$/.test(String(nodeId))) {
        await host.closeSession(session.data.sessionHandle);
        return {
          ok: false,
          unsupported: true,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason: "ScreenCast Start did not yield a PipeWire stream node ID.",
          fallbackHint:
            caps.screenCast.fallbackHint ??
            "Use grim (wlroots), gnome-screenshot (GNOME), or spectacle (KDE).",
        };
      }
      try {
        await host.runner(
          "gst-launch-1.0",
          [
            "-q",
            "pipewiresrc",
            `path=${nodeId}`,
            "num-buffers=1",
            "!",
            "videoconvert",
            "!",
            "pngenc",
            "!",
            "filesink",
            `location=${outPath}`,
          ],
          timeoutMs,
        );
        return {
          ok: true,
          portal: "ScreenCast",
          compositor: caps.compositor,
          data: {
            nodeId,
            outPath,
            ...(started.data.restoreToken ? { restoreToken: started.data.restoreToken } : {}),
          },
        };
      } catch (error) {
        return {
          ok: false,
          unsupported: false,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason: `ScreenCast frame capture failed: ${error instanceof Error ? error.message : String(error)}`,
          fallbackHint: caps.screenCast.fallbackHint,
        };
      } finally {
        await host.closeSession(session.data.sessionHandle);
      }
    }

    const sessionPath = `/org/freedesktop/portal/desktop/session/astra/${session.data.sessionHandleToken}`;
    try {
      const startOut = await host.runner(
        "busctl",
        [
          "--user",
          "call",
          PORTAL_BUS_NAME,
          PORTAL_OBJECT_PATH,
          PORTAL_INTERFACES.ScreenCast,
          "Start",
          "osa{sv}",
          sessionPath,
          "",
          "0",
        ],
        timeoutMs,
      );
      const nodeId = parsePipeWireNodeId(startOut);
      if (nodeId === null || !/^\d+$/.test(String(nodeId))) {
        return {
          ok: false,
          unsupported: true,
          portal: "ScreenCast",
          compositor: caps.compositor,
          reason: "ScreenCast Start did not yield a synchronous PipeWire node ID.",
          fallbackHint:
            caps.screenCast.fallbackHint ??
            "Use grim (wlroots), gnome-screenshot (GNOME), or spectacle (KDE).",
        };
      }

      await host.runner(
        "gst-launch-1.0",
        [
          "-q",
          "pipewiresrc",
          `path=${nodeId}`,
          "num-buffers=1",
          "!",
          "videoconvert",
          "!",
          "pngenc",
          "!",
          "filesink",
          `location=${outPath}`,
        ],
        timeoutMs,
      );
      return {
        ok: true,
        portal: "ScreenCast",
        compositor: caps.compositor,
        data: { nodeId, outPath },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "ScreenCast",
        compositor: caps.compositor,
        reason: `ScreenCast frame capture failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.screenCast.fallbackHint,
      };
    }
  }

export async function requestBackgroundOp(
  host: PortalAdapterOpsHost,
  
    options: BackgroundRequestOptions = {},
  ): Promise<PortalOperationResult<BackgroundRequestResult>> {
    const caps = await host.probe();
    if (caps.background && !caps.background.available) {
      return {
        ok: false,
        unsupported: true,
        portal: "Background",
        compositor: caps.compositor,
        reason: caps.background.reason ?? "Background portal is unavailable.",
        fallbackHint: caps.background.fallbackHint,
      };
    }

    const bus = await host.ensurePersistentBus();
    if (!bus) {
      return {
        ok: false,
        unsupported: true,
        portal: "Background",
        compositor: caps.compositor,
        reason: "Persistent D-Bus session bus is unavailable for Background.RequestBackground.",
        fallbackHint:
          "Use XDG autostart desktop entry in ~/.config/autostart/app.astranavi.Desktop.desktop.",
      };
    }

    const handleToken = generatePortalToken("astra_bg_req");
    const autostart = options.autostart === true;
    const reason = (
      options.reason ??
      (autostart
        ? "Start Astra Navi Desktop when you log in."
        : "Keep Astra Navi Desktop available in the background.")
    ).trim();
    const portalOpts: Record<string, DbusValue> = {
      handle_token: dbusVariant("s", handleToken),
      reason: dbusVariant("s", reason),
      autostart: dbusVariant("b", autostart),
      ...(options.commandline && options.commandline.length > 0
        ? { commandline: dbusVariant("as", [...options.commandline]) }
        : {}),
      ...(typeof options.dbusActivatable === "boolean"
        ? { "dbus-activatable": dbusVariant("b", options.dbusActivatable) }
        : {}),
    };

    try {
      const res = await bus.callPortalRequest({
        iface: PORTAL_INTERFACES.Background,
        member: "RequestBackground",
        signature: "sa{sv}",
        body: [options.parentWindow ?? "", portalOpts],
        handleToken,
        timeoutMs: options.timeoutMs ?? 15_000,
      });
      if (res.responseCode !== 0) {
        return {
          ok: false,
          unsupported: false,
          cancelled: res.responseCode === 1,
          portal: "Background",
          compositor: caps.compositor,
          reason:
            res.responseCode === 1
              ? "Background / autostart permission request was cancelled by the user."
              : `Background.RequestBackground rejected (response=${res.responseCode}).`,
          fallbackHint: caps.background?.fallbackHint ?? null,
        };
      }
      return {
        ok: true,
        portal: "Background",
        compositor: caps.compositor,
        data: {
          requestPath: res.requestPath,
          background: res.results["background"] === true,
          autostart: res.results["autostart"] === true,
          responseCode: res.responseCode,
        },
      };
    } catch (error) {
      return {
        ok: false,
        unsupported: false,
        portal: "Background",
        compositor: caps.compositor,
        reason: `Background.RequestBackground failed: ${error instanceof Error ? error.message : String(error)}`,
        fallbackHint: caps.background?.fallbackHint ?? null,
      };
    }
  }
