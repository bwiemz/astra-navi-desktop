import { characterFreeTextDefaults, type Config } from "../../core/config.ts";
import { MASKED_SECRET } from "../../core/configSecrets.ts";
import {
  listenerTokenWeakness,
  MCP_STDIO_IN_DAEMON_ERROR,
  validateListenerBindHost,
} from "../../core/listenerSecurity.ts";
import { isLoopbackProbeUrl } from "../../core/llamaHiddenStateProbe.ts";
import { classifyInferenceEndpoint } from "../../core/openaiBackend.ts";
import { sanitizePersonaText } from "../../core/personaCard.ts";
import { validateLoopbackVisionUrl } from "../../core/visionSidecar.ts";
import type { SettingsPatch } from "../../shared/settings.ts";
import { MIN_TACTICAL_GSI_TOKEN_LENGTH } from "../../shared/tacticalOfficer.ts";
import {
  DEFAULT_ODR_OUTBOUND_SERVER_ID,
  MAX_APPROVED_ODR_CONNECTORS,
} from "../../shared/windowsAgentPlatform.ts";

export function validateSettingsPatchEndpoints(patch: SettingsPatch): void {
  if (patch.searxngUrl !== undefined && patch.searxngUrl !== "") {
    let address: URL;
    try {
      address = new URL(patch.searxngUrl);
    } catch {
      throw new Error("That is not a web address. It should look like http://localhost:8888");
    }
    if (!/^https?:$/.test(address.protocol) || address.username || address.password) {
      throw new Error("The address must start with http:// or https:// and hold no password.");
    }
  }

  if (patch.visionEndpoint !== undefined && patch.visionEndpoint.trim() !== "") {
    const check = validateLoopbackVisionUrl(patch.visionEndpoint);
    if (!check.ok) throw new Error(check.reason);
  }
  if (
    patch.stageAudio2FaceEndpoint?.trim() &&
    !isLoopbackProbeUrl(patch.stageAudio2FaceEndpoint.trim())
  ) {
    throw new Error(
      "Audio2Face-3D endpoint must be a loopback http(s) URL (127.0.0.1, ::1, localhost).",
    );
  }
  if (
    patch.stageGestureLsmEndpoint?.trim() &&
    !isLoopbackProbeUrl(patch.stageGestureLsmEndpoint.trim())
  ) {
    throw new Error(
      "GestureLSM endpoint must be a loopback http(s) URL (127.0.0.1, ::1, localhost).",
    );
  }
}

export function buildValidatedListenersPatch(
  cur: Config["listeners"],
  listenersPatch: NonNullable<SettingsPatch["listeners"]>,
): Config["listeners"] {
  const next = {
    localApi: {
      ...cur.localApi,
      ...(listenersPatch.localApi ?? {}),
      ...(listenersPatch.localApi?.host !== undefined
        ? { host: listenersPatch.localApi.host.trim() }
        : {}),
    },
    mcpServer: {
      ...cur.mcpServer,
      ...(listenersPatch.mcpServer ?? {}),
      ...(listenersPatch.mcpServer?.host !== undefined
        ? { host: listenersPatch.mcpServer.host.trim() }
        : {}),
    },
    a2a: {
      ...cur.a2a,
      ...(listenersPatch.a2a ?? {}),
      ...(listenersPatch.a2a?.host !== undefined
        ? { host: listenersPatch.a2a.host.trim() }
        : {}),
    },
    wyoming: {
      ...cur.wyoming,
      ...(listenersPatch.wyoming ?? {}),
      ...(listenersPatch.wyoming?.host !== undefined
        ? { host: listenersPatch.wyoming.host.trim() }
        : {}),
    },
    sync: {
      ...cur.sync,
      ...(listenersPatch.sync ?? {}),
      ...(listenersPatch.sync?.host !== undefined
        ? { host: listenersPatch.sync.host.trim() }
        : {}),
    },
  };

  const checks = [
    validateListenerBindHost("localApi", next.localApi.host),
    validateListenerBindHost("mcpServer", next.mcpServer.host),
    validateListenerBindHost("a2a", next.a2a.host, {
      lanOptIn: next.a2a.lanOptIn,
      allowPublicHostPolicy: next.a2a.allowPublicRelay,
    }),
    validateListenerBindHost("wyoming", next.wyoming.host, {
      lanOptIn: next.wyoming.lanOptIn,
    }),
    validateListenerBindHost("sync", next.sync.host, {
      lanOptIn: next.sync.lanOptIn,
    }),
  ];
  for (const c of checks) {
    if (!c.ok) throw new Error(c.reason);
  }
  next.localApi.host = (checks[0] as { ok: true; host: string }).host;
  next.mcpServer.host = (checks[1] as { ok: true; host: string }).host;
  next.a2a.host = (checks[2] as { ok: true; host: string }).host;
  next.wyoming.host = (checks[3] as { ok: true; host: string }).host;
  next.sync.host = (checks[4] as { ok: true; host: string }).host;

  if (next.localApi.enabled && !next.localApi.bearerToken.trim()) {
    throw new Error("Generate a bearer token before enabling Local API.");
  }
  if (next.mcpServer.enabled && next.mcpServer.transport !== "http") {
    throw new Error(MCP_STDIO_IN_DAEMON_ERROR);
  }
  if (
    next.mcpServer.enabled &&
    next.mcpServer.transport === "http" &&
    !next.mcpServer.bearerToken.trim()
  ) {
    throw new Error("Generate a bearer token before enabling the HTTP MCP server.");
  }
  if (next.a2a.enabled && !next.a2a.bearerToken.trim()) {
    throw new Error("Generate a bearer token before enabling A2A.");
  }
  if (next.wyoming.enabled && !next.wyoming.authToken.trim()) {
    throw new Error("Generate an auth token before enabling Wyoming.");
  }
  // A token typed into config.json by hand may be weak; the listener would refuse
  // to start with it, so say so here.
  const weakTokens: [boolean, string, string][] = [
    [next.localApi.enabled, "Local API", next.localApi.bearerToken],
    [next.mcpServer.enabled, "MCP server", next.mcpServer.bearerToken],
    [next.wyoming.enabled, "Wyoming", next.wyoming.authToken],
  ];
  for (const [enabled, name, token] of weakTokens) {
    const weakness = enabled ? listenerTokenWeakness(token) : null;
    if (weakness) {
      throw new Error(`The ${name} token is too weak (${weakness}). Generate a new one.`);
    }
  }
  return next;
}

export function buildCharacterPatch(
  cur: Config["character"],
  charPatch: NonNullable<SettingsPatch["character"]>,
): Config["character"] {
  return {
    ...cur,
    // The page saves one field at a time. Saving any field of an imported persona the
    // owner has not adopted keeps only what they typed: the imported words they did not
    // touch are cleared, never made theirs by the save.
    ...(cur.untrusted ? characterFreeTextDefaults() : {}),
    ...(charPatch.userAddress !== undefined
      ? { userAddress: sanitizePersonaText(charPatch.userAddress, 40) }
      : {}),
    ...(charPatch.displayName !== undefined
      ? { displayName: sanitizePersonaText(charPatch.displayName, 40) }
      : {}),
    ...(charPatch.greetingStyle !== undefined
      ? { greetingStyle: sanitizePersonaText(charPatch.greetingStyle, 160) }
      : {}),
    ...(charPatch.traits !== undefined
      ? {
          traits: charPatch.traits
            .map((t) => sanitizePersonaText(t, 160))
            .filter(Boolean)
            .slice(0, 8),
        }
      : {}),
    ...(charPatch.speakInThirdPerson !== undefined
      ? { speakInThirdPerson: charPatch.speakInThirdPerson }
      : {}),
    ...(charPatch.bio !== undefined ? { bio: sanitizePersonaText(charPatch.bio, 800) } : {}),
    source: cur.source === "default" ? ("custom" as const) : cur.source,
    // The owner has edited and saved the persona as shown: from here on it is theirs.
    untrusted: false,
  };
}

export function buildTacticalOfficerPatch(
  cur: Config["tacticalOfficer"],
  tp: NonNullable<SettingsPatch["tacticalOfficer"]>,
): Config["tacticalOfficer"] {
  const nextGsiEnabled = tp.valveGsi?.enabled ?? cur.valveGsi.enabled;
  if (nextGsiEnabled && cur.valveGsi.authToken.trim().length < MIN_TACTICAL_GSI_TOKEN_LENGTH) {
    throw new Error(
      "Generate a Valve GSI auth token first before turning on the Valve GSI listener.",
    );
  }
  return {
    enabled: tp.enabled ?? cur.enabled,
    eliteDangerous: {
      enabled: tp.eliteDangerous?.enabled ?? cur.eliteDangerous.enabled,
      journalDir:
        tp.eliteDangerous?.journalDir !== undefined
          ? tp.eliteDangerous.journalDir.trim().slice(0, 400)
          : cur.eliteDangerous.journalDir,
      pollMs: tp.eliteDangerous?.pollMs ?? cur.eliteDangerous.pollMs,
    },
    valveGsi: {
      enabled: nextGsiEnabled,
      port: tp.valveGsi?.port ?? cur.valveGsi.port,
      authToken: cur.valveGsi.authToken,
    },
    simRacing: {
      enabled: tp.simRacing?.enabled ?? cur.simRacing.enabled,
      port: tp.simRacing?.port ?? cur.simRacing.port,
      format: tp.simRacing?.format ?? cur.simRacing.format,
    },
    calloutCooldownSeconds: tp.calloutCooldownSeconds ?? cur.calloutCooldownSeconds,
    maxCalloutsPerFiveMinutes: tp.maxCalloutsPerFiveMinutes ?? cur.maxCalloutsPerFiveMinutes,
  };
}

export function buildWindowsAgentPlatformPatch(
  cur: Config["windowsAgentPlatform"],
  wp: NonNullable<SettingsPatch["windowsAgentPlatform"]>,
): Config["windowsAgentPlatform"] {
  const nextServerId =
    wp.outboundServerId !== undefined
      ? wp.outboundServerId.trim().toLowerCase()
      : cur.outboundServerId;
  if (!/^[a-z0-9][a-z0-9._-]{1,63}$/.test(nextServerId)) {
    throw new Error(
      `Invalid outboundServerId "${nextServerId}": must be 2–64 lowercase letters, digits, '.', '-', or '_'.`,
    );
  }
  const nextApproved =
    wp.approvedConnectorIds !== undefined
      ? [
          ...new Set(
            wp.approvedConnectorIds
              .map((id) => id.trim().toLowerCase())
              .filter((id) => id.length > 0 && id.length <= 120),
          ),
        ].slice(0, MAX_APPROVED_ODR_CONNECTORS)
      : cur.approvedConnectorIds;
  return {
    enabled: wp.enabled ?? cur.enabled,
    registerOutboundMcp: wp.registerOutboundMcp ?? cur.registerOutboundMcp,
    outboundServerId: nextServerId || DEFAULT_ODR_OUTBOUND_SERVER_ID,
    useBuiltinConnectors: wp.useBuiltinConnectors ?? cur.useBuiltinConnectors,
    approvedConnectorIds: nextApproved,
    preferStructuredRoute: wp.preferStructuredRoute ?? cur.preferStructuredRoute,
    agentWorkspaceOptIn: wp.agentWorkspaceOptIn ?? cur.agentWorkspaceOptIn,
    fallbackConstrainedWorkspace:
      wp.fallbackConstrainedWorkspace ?? cur.fallbackConstrainedWorkspace,
  };
}

export function buildConnectorsPatch(
  cur: Config["connectors"],
  pc: NonNullable<SettingsPatch["connectors"]>,
): Config["connectors"] {
  const nowIso = new Date().toISOString();
  const mergeEntry = <
    T extends {
      enabled: boolean;
      scopeConfirmed: boolean;
      scopeConfirmedAt: string | null;
      sources: string[];
    },
  >(
    prev: T,
    p?: { enabled?: boolean; scopeConfirmed?: boolean; sources?: string[] },
  ): T => {
    if (!p) return prev;
    if (p.enabled === true && p.scopeConfirmed !== true) {
      throw new Error("Explicit scopeConfirmed: true is required before enabling a connector.");
    }
    const nextEnabled = p.enabled !== undefined ? p.enabled : prev.enabled;
    const nextScopeConfirmed =
      nextEnabled === false
        ? false
        : p.scopeConfirmed !== undefined
          ? p.scopeConfirmed
          : prev.scopeConfirmed;
    return {
      ...prev,
      enabled: nextEnabled && nextScopeConfirmed,
      scopeConfirmed: nextScopeConfirmed,
      scopeConfirmedAt: nextScopeConfirmed ? (prev.scopeConfirmedAt ?? nowIso) : null,
      ...(p.sources !== undefined ? { sources: [...p.sources] } : {}),
    };
  };
  return {
    files: {
      ...mergeEntry(cur.files, pc.files),
      ...(pc.files?.approvedRoots !== undefined
        ? { approvedRoots: [...pc.files.approvedRoots] }
        : {}),
    },
    email: mergeEntry(cur.email, pc.email),
    chat: mergeEntry(cur.chat, pc.chat),
    browser: mergeEntry(cur.browser, pc.browser),
    calendar: mergeEntry(cur.calendar, pc.calendar),
    transcript: mergeEntry(cur.transcript, pc.transcript),
    screenTimeline: mergeEntry(cur.screenTimeline, pc.screenTimeline),
  };
}

export function buildAmbientPresencePatch(
  cur: Config["ambientPresence"],
  p: NonNullable<SettingsPatch["ambientPresence"]>,
): Config["ambientPresence"] {
  const trimmedToken =
    typeof p.homeAssistantToken === "string" ? p.homeAssistantToken.trim() : "";
  const nextToken =
    p.clearHomeAssistantToken === true
      ? ""
      : trimmedToken.length > 0 && trimmedToken !== MASKED_SECRET
        ? trimmedToken
        : cur.homeAssistantToken;
  return {
    ...cur,
    ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
    ...(p.homeAssistantUrl !== undefined ? { homeAssistantUrl: p.homeAssistantUrl.trim() } : {}),
    homeAssistantToken: nextToken,
    ...(p.certSha256 !== undefined ? { certSha256: p.certSha256.trim() } : {}),
    ...(p.scenes !== undefined ? { scenes: { ...cur.scenes, ...p.scenes } } : {}),
    ...(p.debounceMs !== undefined ? { debounceMs: p.debounceMs } : {}),
    ...(p.hysteresisMs !== undefined ? { hysteresisMs: p.hysteresisMs } : {}),
  };
}

export function buildValidatedInferencePatch(
  prevInference: Config["inference"],
  infPatch: NonNullable<SettingsPatch["inference"]>,
  resolveApiKey: (
    savedBaseUrl: string,
    savedApiKey: string,
    nextBaseUrl: string,
    patchApiKey: string | undefined,
  ) => string,
): { nextInference: Config["inference"]; inferenceActuallyChanged: boolean } {
  const nextBaseUrl =
    infPatch.baseUrl !== undefined ? infPatch.baseUrl.trim() : prevInference.baseUrl;
  const nextApiKey = resolveApiKey(
    prevInference.baseUrl,
    prevInference.apiKey,
    nextBaseUrl,
    infPatch.apiKey,
  );
  const nextInference: Config["inference"] = {
    ...prevInference,
    ...(infPatch.provider !== undefined ? { provider: infPatch.provider } : {}),
    ...(infPatch.preset !== undefined ? { preset: infPatch.preset } : {}),
    ...(infPatch.localEngine !== undefined ? { localEngine: infPatch.localEngine } : {}),
    ...(infPatch.executionEngineProfile !== undefined
      ? { executionEngineProfile: infPatch.executionEngineProfile }
      : {}),
    baseUrl: nextBaseUrl,
    ...(infPatch.model !== undefined ? { model: infPatch.model.trim() } : {}),
    apiKey: nextApiKey,
  };
  if (nextInference.baseUrl !== "") {
    const checked = classifyInferenceEndpoint(nextInference.baseUrl);
    if (!checked.ok) throw new Error(checked.reason);
  }
  // Only restart/switch the active inference backend (and cancel running research jobs) when the
  // active provider or live OpenAI connection target actually changed—never on unrelated preset/URL edits while local.
  const inferenceActuallyChanged =
    nextInference.provider !== prevInference.provider ||
    nextInference.localEngine !== prevInference.localEngine ||
    (nextInference.provider === "openai-compatible" &&
      (nextInference.baseUrl !== prevInference.baseUrl ||
        nextInference.model !== prevInference.model ||
        nextInference.apiKey !== prevInference.apiKey));
  return { nextInference, inferenceActuallyChanged };
}
