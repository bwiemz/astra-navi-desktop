import type {
  ClientNode as MatterClientNode,
  ServerNode as MatterServerNode,
} from "@matter/main";
import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { EncryptedStore } from "../encryptedStore.ts";
import {
  createIsolatedMatterEnvironment,
  EncryptedMatterStorageBackend,
} from "./encryptedStorage.ts";
import { validateMatterLanHostImpl } from "./lanHost.ts";
import type {
  CommissionedMatter14Device,
  Matter14ClusterMap,
  Matter14CommissionTransportResult,
  Matter14LocalTransport,
  MatterPolicyErrorCtor,
  ResolvedMatter14Cluster,
} from "./types.ts";

interface MatterJsRuntimeState {
  controller: Awaited<ReturnType<typeof MatterServerNode["create"]>>;
  loopbackOnly: boolean;
  peersByAddress: Map<string, MatterClientNode>;
  peersById: Map<string, MatterClientNode>;
  encryptedBackend: EncryptedMatterStorageBackend | null;
}

function behaviorKeyForCluster(clusterId: number, clusters: Matter14ClusterMap): string | null {
  switch (clusterId) {
    case clusters.OnOff:
      return "onOff";
    case clusters.LevelControl:
      return "levelControl";
    case clusters.ColorControl:
      return "colorControl";
    case clusters.Thermostat:
      return "thermostat";
    case clusters.BooleanState:
      return "booleanState";
    case clusters.TemperatureMeasurement:
      return "temperatureMeasurement";
    case clusters.RelativeHumidityMeasurement:
      return "relativeHumidityMeasurement";
    case clusters.OccupancySensing:
      return "occupancySensing";
    case clusters.ElectricalPowerMeasurement:
      return "electricalPowerMeasurement";
    case clusters.ElectricalEnergyMeasurement:
      return "electricalEnergyMeasurement";
    default:
      return null;
  }
}

export function createMatterJsProtocolTransportImpl(
  options: {
    resolveHost?: (hostname: string) => Promise<readonly string[]>;
    controllerId?: string;
    loopbackOnly?: boolean;
    encryptedStore?: EncryptedStore | null;
  },
  deps: {
    clusters: Matter14ClusterMap;
    kvSealedFile: string;
    defaultControllerId: string;
    PolicyError: MatterPolicyErrorCtor;
  },
): Matter14LocalTransport & { isInitialized(): boolean; close(): Promise<void> } {
  const { clusters, kvSealedFile, defaultControllerId, PolicyError } = deps;
  const resolveHost =
    options.resolveHost ??
    (async (hostname: string) => {
      const records = await lookup(hostname, { all: true, verbatim: true });
      return records.map((r) => r.address);
    });

  let runtime: MatterJsRuntimeState | null = null;
  let initPromise: Promise<MatterJsRuntimeState> | null = null;

  const hydratePersistedPeers = (rt: MatterJsRuntimeState): void => {
    for (const peer of rt.controller.peers) {
      rt.peersById.set(peer.id, peer);
    }
  };

  const ensureRuntime = async (preferLoopbackOnly = false): Promise<MatterJsRuntimeState> => {
    if (runtime) return runtime;
    if (initPromise) return initPromise;
    initPromise = (async () => {
      const matter = await import("@matter/main");
      const loopbackOnly = options.loopbackOnly ?? preferLoopbackOnly;
      const encryptedBackend = options.encryptedStore
        ? new EncryptedMatterStorageBackend(
            options.encryptedStore,
            options.controllerId ?? defaultControllerId,
            kvSealedFile,
          )
        : null;
      if (encryptedBackend) {
        await encryptedBackend.load({
          toJson: (v) => matter.toJson(v as never),
          fromJson: matter.fromJson,
        });
      }
      const instanceId =
        options.controllerId ??
        (encryptedBackend ? encryptedBackend.controllerId : `astra-ctrl-${randomUUID().slice(0, 8)}`);
      const env = await createIsolatedMatterEnvironment(instanceId, {
        loopbackOnly,
        encryptedBackend,
      });

      const controller = await matter.ServerNode.create(
        matter.ServerNode.RootEndpoint.with(matter.ControllerBehavior),
        {
          id: instanceId,
          environment: env,
          network: { port: 0 },
          controller: { ble: false, ip: true },
        },
      );
      await controller.start();

      runtime = {
        controller,
        loopbackOnly,
        peersByAddress: new Map(),
        peersById: new Map(),
        encryptedBackend,
      };
      hydratePersistedPeers(runtime);
      return runtime;
    })().catch((err: unknown) => {
      initPromise = null;
      throw err;
    });
    return initPromise;
  };

  const resolveLanConnectIp = async (rawHost: string): Promise<string> => {
    const check = validateMatterLanHostImpl(rawHost);
    if (!check.ok) {
      throw new PolicyError(check.code, check.reason);
    }
    if (check.kind !== "mdns-local") {
      return check.host;
    }
    const addrs = await resolveHost(check.host);
    if (addrs.length === 0) {
      throw new PolicyError(
        "MATTER_NON_LAN_HOST_BLOCKED",
        `mDNS host "${check.host}" did not resolve to any LAN IP.`,
      );
    }
    let firstIp = "";
    for (const ip of addrs) {
      const ipCheck = validateMatterLanHostImpl(ip);
      if (!ipCheck.ok || ipCheck.kind === "mdns-local") {
        throw new PolicyError(
          "MATTER_NON_LAN_HOST_BLOCKED",
          `DNS rebinding blocked: "${check.host}" resolved to non-LAN IP "${ip}".`,
        );
      }
      if (!firstIp) firstIp = ipCheck.host;
    }
    return firstIp;
  };

  const findEndpointForClusters = (
    peer: MatterClientNode,
    reqClusters: readonly ResolvedMatter14Cluster[],
    preferredEndpointId: number,
  ): number => {
    const requiredKeys = reqClusters
      .map((c) => behaviorKeyForCluster(c.id, clusters))
      .filter((k): k is string => k !== null);

    const endpoints = [...peer.endpoints].filter((ep) => ep.number > 0);
    // Exact full-match endpoint first (prefer tightest cluster-set match on multi-endpoint bridges)
    const fullMatches = endpoints.filter((ep) => {
      const supported = ep.behaviors.supported as Record<string, unknown>;
      return requiredKeys.length > 0 && requiredKeys.every((k) => k in supported);
    });
    if (fullMatches.length > 0) {
      fullMatches.sort(
        (a, b) =>
          Object.keys(a.behaviors.supported as Record<string, unknown>).length -
          Object.keys(b.behaviors.supported as Record<string, unknown>).length,
      );
      const best = fullMatches[0];
      if (best) return best.number;
    }
    // Preferred endpoint if it supports at least one requested cluster
    const pref = endpoints.find((ep) => ep.number === preferredEndpointId);
    if (pref) {
      const supported = pref.behaviors.supported as Record<string, unknown>;
      if (requiredKeys.some((k) => k in supported)) {
        return pref.number;
      }
    }
    // Any endpoint supporting the first requested cluster
    const firstKey = requiredKeys[0];
    if (firstKey) {
      const fallback = endpoints.find(
        (ep) => firstKey in (ep.behaviors.supported as Record<string, unknown>),
      );
      if (fallback) return fallback.number;
    }
    return preferredEndpointId;
  };

  const getCommissionedPeer = async (
    device: CommissionedMatter14Device,
  ): Promise<MatterClientNode> => {
    const connectIp = await resolveLanConnectIp(device.host);
    const isLoopbackIp = connectIp === "127.0.0.1" || connectIp === "::1";
    const rt = await ensureRuntime(isLoopbackIp);
    hydratePersistedPeers(rt);
    const addrKey = `${connectIp}:${device.port}`;
    if (device.matterPeerId) {
      const existing = rt.peersById.get(device.matterPeerId);
      if (existing) {
        rt.peersByAddress.set(addrKey, existing);
        return existing;
      }
    }
    const byAddr = rt.peersByAddress.get(addrKey);
    if (byAddr) return byAddr;
    // If exactly one hydrated peer exists in persisted fabric storage and this device was
    // commissioned prior to restart, bind it directly without requiring re-pairing.
    if (device.fabricCommissioned && rt.peersById.size === 1) {
      const sole = [...rt.peersById.values()][0];
      if (sole) {
        rt.peersByAddress.set(addrKey, sole);
        return sole;
      }
    }
    throw new PolicyError(
      "MATTER_TRANSPORT_ERROR",
      `Matter peer for "${device.nodeId}" (${addrKey}) is not currently commissioned in this session.`,
    );
  };

  const refreshClusterStateOverCase = async (
    peer: MatterClientNode,
    endpointId: number,
    clusterId: number,
  ): Promise<void> => {
    const { Read } = await import("@matter/main/protocol");
    const req = Read({
      attributes: [
        {
          endpointId: endpointId as never,
          clusterId: clusterId as never,
        },
      ],
    });
    for await (const _chunk of peer.interaction.read(req)) {
      // Consumes the live CASE ReadResponse so ClientStructure state reflects live remote values.
      void _chunk;
    }
  };

  const extractClusterAttributes = async (
    peer: MatterClientNode,
    endpointId: number,
    cluster: ResolvedMatter14Cluster,
  ): Promise<Record<string, unknown>> => {
    const behaviors = await import("@matter/main/behaviors");
    const ep = peer.endpoints.for(endpointId);

    switch (cluster.id) {
      case clusters.OnOff: {
        const st = ep.stateOf(behaviors.OnOffClient);
        return { onOff: Boolean(st.onOff) };
      }
      case clusters.LevelControl: {
        const st = ep.stateOf(behaviors.LevelControlClient);
        return { currentLevel: Number(st.currentLevel ?? 0) };
      }
      case clusters.ColorControl: {
        const st = ep.stateOf(behaviors.ColorControlClient) as Record<string, unknown>;
        return {
          colorTemperatureMireds: Number(st["colorTemperatureMireds"] ?? 370),
          currentHue: Number(st["currentHue"] ?? 0),
          currentSaturation: Number(st["currentSaturation"] ?? 0),
        };
      }
      case clusters.Thermostat: {
        const st = ep.stateOf(behaviors.ThermostatClient) as Record<string, unknown>;
        const localTemp = typeof st["localTemperature"] === "number" ? st["localTemperature"] : null;
        return {
          localTemperature: localTemp,
          localTemperatureCelsius:
            localTemp !== null ? Number((localTemp / 100).toFixed(2)) : null,
          occupiedHeatingSetpoint:
            typeof st["occupiedHeatingSetpoint"] === "number"
              ? st["occupiedHeatingSetpoint"]
              : null,
          occupiedCoolingSetpoint:
            typeof st["occupiedCoolingSetpoint"] === "number"
              ? st["occupiedCoolingSetpoint"]
              : null,
          systemMode: st["systemMode"] ?? null,
        };
      }
      case clusters.TemperatureMeasurement: {
        const st = ep.stateOf(behaviors.TemperatureMeasurementClient);
        const mv = typeof st.measuredValue === "number" ? st.measuredValue : 0;
        return {
          measuredValue: mv,
          celsius: Number((mv / 100).toFixed(2)),
        };
      }
      case clusters.RelativeHumidityMeasurement: {
        const st = ep.stateOf(behaviors.RelativeHumidityMeasurementClient);
        const mv = typeof st.measuredValue === "number" ? st.measuredValue : 0;
        return {
          measuredValue: mv,
          relativeHumidityPct: Number((mv / 100).toFixed(2)),
        };
      }
      case clusters.OccupancySensing: {
        const st = ep.stateOf(behaviors.OccupancySensingClient);
        return { occupancy: Boolean(st.occupancy?.occupied) };
      }
      case clusters.BooleanState: {
        const st = ep.stateOf(behaviors.BooleanStateClient);
        return { stateValue: Boolean(st.stateValue) };
      }
      case clusters.ElectricalPowerMeasurement: {
        const st = ep.stateOf(behaviors.ElectricalPowerMeasurementClient) as Record<string, unknown>;
        return {
          activePowerMw: Number(st["activePower"] ?? 0),
          voltageMv: Number(st["voltage"] ?? 0),
          activeCurrentMa: Number(st["activeCurrent"] ?? 0),
        };
      }
      case clusters.ElectricalEnergyMeasurement: {
        const st = ep.stateOf(behaviors.ElectricalEnergyMeasurementClient) as Record<
          string,
          unknown
        >;
        const imp = st["cumulativeEnergyImported"] as { energy?: number | bigint } | undefined;
        const exp = st["cumulativeEnergyExported"] as { energy?: number | bigint } | undefined;
        // Matter ElectricalEnergyMeasurement energy is in mWh; expose Wh + mWh cleanly.
        const impMwh = Number(imp?.energy ?? 0);
        const expMwh = Number(exp?.energy ?? 0);
        return {
          cumulativeEnergyImportedMwh: impMwh,
          cumulativeEnergyExportedMwh: expMwh,
          cumulativeEnergyImportedWh: Math.round(impMwh / 1000),
          cumulativeEnergyExportedWh: Math.round(expMwh / 1000),
        };
      }
      default:
        throw new PolicyError(
          "MATTER_CLUSTER_UNSUPPORTED",
          `Cluster ${cluster.name} (0x${cluster.id.toString(16)}) has no CASE reader.`,
        );
    }
  };

  return {
    transportKind: "matter-js-pase-case",
    isInitialized: () => runtime !== null,

    async commissionPeer(input): Promise<Matter14CommissionTransportResult> {
      const connectIp = await resolveLanConnectIp(input.connectHost);
      const isLoopbackIp = connectIp === "127.0.0.1" || connectIp === "::1";
      const rt = await ensureRuntime(isLoopbackIp);
      const addrKey = `${connectIp}:${input.device.port}`;

      let peer = rt.peersByAddress.get(addrKey);
      if (!peer) {
        try {
          const descriptor: {
            addresses: Array<{ type: "udp"; ip: string; port: number }>;
            discriminator?: number;
          } = {
            addresses: [{ type: "udp", ip: connectIp, port: input.device.port }],
            ...(input.discriminator !== undefined ? { discriminator: input.discriminator } : {}),
          };
          peer = await rt.controller.peers.forDescriptor(descriptor);
          await peer.commission({
            passcode: input.passcode,
            ...(input.discriminator !== undefined ? { discriminator: input.discriminator } : {}),
            autoSubscribe: false,
          });
          rt.peersByAddress.set(addrKey, peer);
          rt.peersById.set(peer.id, peer);
          await rt.encryptedBackend?.flush();
        } catch (err) {
          throw new PolicyError(
            "MATTER_TRANSPORT_ERROR",
            `Matter PASE/CASE commissioning failed for ${addrKey}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      const resolvedEndpointId = findEndpointForClusters(
        peer,
        input.device.clusters,
        input.device.endpointId,
      );
      return {
        matterPeerId: peer.id,
        resolvedEndpointId,
        fabricCommissioned: true,
        transportKind: "matter-js-pase-case",
        resolvedHost: connectIp,
        resolvedPort: input.device.port,
      };
    },

    async readCluster(device, cluster): Promise<Record<string, unknown>> {
      const peer = await getCommissionedPeer(device);
      try {
        await refreshClusterStateOverCase(peer, device.endpointId, cluster.id);
        return await extractClusterAttributes(peer, device.endpointId, cluster);
      } catch (err) {
        if (err instanceof PolicyError) throw err;
        throw new PolicyError(
          "MATTER_TRANSPORT_ERROR",
          `Matter CASE read failed on ${device.nodeId}/${cluster.name}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },

    async invokeCommand(device, cluster, command, args): Promise<Record<string, unknown>> {
      const peer = await getCommissionedPeer(device);
      const behaviors = await import("@matter/main/behaviors");
      const ep = peer.endpoints.for(device.endpointId);

      try {
        if (cluster.id === clusters.OnOff) {
          const cmds = ep.commandsOf(behaviors.OnOffClient);
          if (command === "on") await cmds.on();
          else if (command === "off") await cmds.off();
          else if (command === "toggle") await cmds.toggle();
        } else if (cluster.id === clusters.LevelControl && command === "moveToLevel") {
          const cmds = ep.commandsOf(behaviors.LevelControlClient);
          await cmds.moveToLevel({
            level: Number(args["level"] ?? 0),
            transitionTime: Number(args["transitionTimeDs"] ?? 0),
            optionsMask: {},
            optionsOverride: {},
          });
        } else if (cluster.id === clusters.ColorControl) {
          const cmds = ep.commandsOf(behaviors.ColorControlClient) as unknown as {
            moveToColorTemperature(req: Record<string, unknown>): Promise<void>;
            moveToHueAndSaturation(req: Record<string, unknown>): Promise<void>;
          };
          if (command === "moveToColorTemperature") {
            await cmds.moveToColorTemperature({
              colorTemperatureMireds: Number(args["colorTemperatureMireds"] ?? 370),
              transitionTime: 0,
              optionsMask: {},
              optionsOverride: {},
            });
          } else if (command === "moveToHueAndSaturation") {
            await cmds.moveToHueAndSaturation({
              hue: Number(args["hue"] ?? 0),
              saturation: Number(args["saturation"] ?? 0),
              transitionTime: 0,
              optionsMask: {},
              optionsOverride: {},
            });
          }
        } else if (cluster.id === clusters.Thermostat && command === "setpointRaiseLower") {
          const cmds = ep.commandsOf(behaviors.ThermostatClient) as unknown as {
            setpointRaiseLower(req: { mode: number; amount: number }): Promise<void>;
          };
          await cmds.setpointRaiseLower({
            mode: Number(args["mode"] ?? 0),
            amount: Number(args["amount"] ?? 0),
          });
        } else {
          throw new PolicyError(
            "MATTER_INVALID_COMMAND",
            `Unsupported Matter CASE command ${cluster.name}.${command}.`,
          );
        }

        await refreshClusterStateOverCase(peer, device.endpointId, cluster.id);
        return await extractClusterAttributes(peer, device.endpointId, cluster);
      } catch (err) {
        if (err instanceof PolicyError) throw err;
        throw new PolicyError(
          "MATTER_TRANSPORT_ERROR",
          `Matter CASE invoke failed on ${device.nodeId}/${cluster.name}.${command}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },

    async close(): Promise<void> {
      const current = runtime;
      runtime = null;
      initPromise = null;
      if (current) {
        current.peersByAddress.clear();
        current.peersById.clear();
        await current.encryptedBackend?.flush();
        await current.controller.close();
        await current.encryptedBackend?.flush();
      }
    },
  };
}
