import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { createIsolatedMatterEnvironment } from "./encryptedStorage.ts";
import { validateMatterLanHostImpl } from "./lanHost.ts";
import type {
  LocalMatter14DeviceServer,
  LocalMatter14NodeState,
  MatterPolicyErrorCtor,
} from "./types.ts";

export async function startLocalMatter14DeviceServerImpl(
  initialNodes: Readonly<Record<string, LocalMatter14NodeState>>,
  options: { host?: string; port?: number; passcode?: number; discriminator?: number },
  deps: {
    defaultPasscode: number;
    defaultDiscriminator: number;
    PolicyError: MatterPolicyErrorCtor;
  },
): Promise<LocalMatter14DeviceServer> {
  const host = options.host ?? "127.0.0.1";
  const hostCheck = validateMatterLanHostImpl(host);
  if (!hostCheck.ok || hostCheck.kind === "mdns-local" || isIP(hostCheck.host) === 0) {
    throw new deps.PolicyError(
      "MATTER_NON_LAN_HOST_BLOCKED",
      `Local Matter 1.4 server refused non-LAN bind host "${host}".`,
    );
  }

  const passcode = options.passcode ?? deps.defaultPasscode;
  const discriminator = options.discriminator ?? deps.defaultDiscriminator;

  const matter = await import("@matter/main");
  const devicesMod = await import("@matter/main/devices");
  const behaviorsMod = await import("@matter/main/behaviors");
  const clustersMod = await import("@matter/main/clusters");
  const typesMod = await import("@matter/main/types");

  const envId = `astra-vdev-${randomUUID().slice(0, 8)}`;
  const loopbackOnly = hostCheck.host === "127.0.0.1" || hostCheck.host === "::1";
  const env = await createIsolatedMatterEnvironment(envId, { loopbackOnly });

  const serverNode = await matter.ServerNode.create({
    id: envId,
    environment: env,
    network: { port: options.port ?? 0 },
    commissioning: { passcode, discriminator },
  });

  const endpointByNodeId = new Map<
    string,
    { endpoint: unknown; kind: "light" | "env_sensor" | "power_plug" | "meter" | "thermo" }
  >();

  for (const [nodeId, st] of Object.entries(initialNodes)) {
    const safeEpId = nodeId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48) || "ep";
    const hasLightFields =
      st.onOff !== undefined ||
      st.currentLevel !== undefined ||
      st.colorTemperatureMireds !== undefined ||
      st.currentHue !== undefined ||
      st.currentSaturation !== undefined;
    const hasEnvFields = st.measuredValue !== undefined || st.occupancy !== undefined;
    const hasPowerFields =
      st.activePowerMw !== undefined ||
      st.voltageMv !== undefined ||
      st.activeCurrentMa !== undefined ||
      st.cumulativeEnergyImportedWh !== undefined ||
      st.cumulativeEnergyExportedWh !== undefined;
    const hasThermoFields =
      st.localTemperature !== undefined ||
      st.occupiedHeatingSetpoint !== undefined ||
      st.occupiedCoolingSetpoint !== undefined;

    if (hasThermoFields && !hasLightFields && !hasEnvFields && !hasPowerFields) {
      const FullThermo = devicesMod.ThermostatDevice.with(
        behaviorsMod.ThermostatServer.with(
          clustersMod.Thermostat.Feature.Heating,
          clustersMod.Thermostat.Feature.Cooling,
        ),
      );
      const ep = await serverNode.add(FullThermo, {
        id: safeEpId,
        thermostat: {
          localTemperature: st.localTemperature ?? 2150,
          occupiedHeatingSetpoint: st.occupiedHeatingSetpoint ?? 2000,
          occupiedCoolingSetpoint: st.occupiedCoolingSetpoint ?? 2500,
          minHeatSetpointLimit: 700,
          maxHeatSetpointLimit: 3000,
          absMinHeatSetpointLimit: 700,
          absMaxHeatSetpointLimit: 3000,
          minCoolSetpointLimit: 1600,
          maxCoolSetpointLimit: 3200,
          absMinCoolSetpointLimit: 1600,
          absMaxCoolSetpointLimit: 3200,
          systemMode: clustersMod.Thermostat.SystemMode.Heat,
          controlSequenceOfOperation:
            clustersMod.Thermostat.ControlSequenceOfOperation.CoolingAndHeating,
        },
      });
      endpointByNodeId.set(nodeId, { endpoint: ep, kind: "thermo" });
    } else if (hasEnvFields && !hasLightFields && !hasPowerFields) {
      const EnvEp = devicesMod.TemperatureSensorDevice.with(
        behaviorsMod.OccupancySensingServer.with(clustersMod.OccupancySensing.Feature.PassiveInfrared),
      );
      const ep = await serverNode.add(EnvEp, {
        id: safeEpId,
        temperatureMeasurement: {
          measuredValue: st.measuredValue ?? 2150,
          minMeasuredValue: -4000,
          maxMeasuredValue: 12000,
        },
        occupancySensing: {
          occupancy: { occupied: Boolean(st.occupancy) },
        },
      });
      endpointByNodeId.set(nodeId, { endpoint: ep, kind: "env_sensor" });
    } else if (hasPowerFields && !hasLightFields && !hasEnvFields) {
      const PowerPlugEp = devicesMod.OnOffPlugInUnitDevice.with(
        behaviorsMod.ElectricalPowerMeasurementServer.with(
          clustersMod.ElectricalPowerMeasurement.Feature.AlternatingCurrent,
        ),
        behaviorsMod.ElectricalEnergyMeasurementServer.with(
          clustersMod.ElectricalEnergyMeasurement.Feature.ImportedEnergy,
          clustersMod.ElectricalEnergyMeasurement.Feature.ExportedEnergy,
          clustersMod.ElectricalEnergyMeasurement.Feature.CumulativeEnergy,
        ),
      );
      const ep = await serverNode.add(PowerPlugEp, {
        id: safeEpId,
        onOff: { onOff: true },
        electricalPowerMeasurement: {
          powerMode: clustersMod.ElectricalPowerMeasurement.PowerMode.Ac,
          numberOfMeasurementTypes: 1,
          accuracy: [
            {
              measurementType: clustersMod.ElectricalPowerMeasurement.MeasurementType.ActivePower,
              measured: true,
              minMeasuredValue: -100_000_000,
              maxMeasuredValue: 100_000_000,
              accuracyRanges: [{ rangeMin: -100_000_000, rangeMax: 100_000_000, fixedMax: 1 }],
            },
          ],
          activePower: st.activePowerMw ?? 0,
          voltage: st.voltageMv ?? 120_000,
          activeCurrent: st.activeCurrentMa ?? 0,
        },
        electricalEnergyMeasurement: {
          accuracy: {
            measurementType: clustersMod.ElectricalPowerMeasurement.MeasurementType.ActivePower,
            measured: true,
            minMeasuredValue: 0,
            maxMeasuredValue: 1_000_000_000,
            accuracyRanges: [{ rangeMin: 0, rangeMax: 1_000_000_000, fixedMax: 1 }],
          },
          cumulativeEnergyImported: {
            energy: (st.cumulativeEnergyImportedWh ?? 0) * 1000,
          },
          cumulativeEnergyExported: {
            energy: (st.cumulativeEnergyExportedWh ?? 0) * 1000,
          },
        },
      });
      endpointByNodeId.set(nodeId, { endpoint: ep, kind: "power_plug" });
    } else if (hasEnvFields && hasPowerFields && !hasLightFields) {
      const MeterEp = devicesMod.TemperatureSensorDevice.with(
        behaviorsMod.OccupancySensingServer.with(clustersMod.OccupancySensing.Feature.PassiveInfrared),
        behaviorsMod.ElectricalPowerMeasurementServer.with(
          clustersMod.ElectricalPowerMeasurement.Feature.AlternatingCurrent,
        ),
        behaviorsMod.ElectricalEnergyMeasurementServer.with(
          clustersMod.ElectricalEnergyMeasurement.Feature.ImportedEnergy,
          clustersMod.ElectricalEnergyMeasurement.Feature.ExportedEnergy,
          clustersMod.ElectricalEnergyMeasurement.Feature.CumulativeEnergy,
        ),
      );
      const ep = await serverNode.add(MeterEp, {
        id: safeEpId,
        temperatureMeasurement: {
          measuredValue: st.measuredValue ?? 2150,
          minMeasuredValue: -4000,
          maxMeasuredValue: 12000,
        },
        occupancySensing: {
          occupancy: { occupied: Boolean(st.occupancy) },
        },
        electricalPowerMeasurement: {
          powerMode: clustersMod.ElectricalPowerMeasurement.PowerMode.Ac,
          numberOfMeasurementTypes: 1,
          accuracy: [
            {
              measurementType: clustersMod.ElectricalPowerMeasurement.MeasurementType.ActivePower,
              measured: true,
              minMeasuredValue: -100_000_000,
              maxMeasuredValue: 100_000_000,
              accuracyRanges: [{ rangeMin: -100_000_000, rangeMax: 100_000_000, fixedMax: 1 }],
            },
          ],
          activePower: st.activePowerMw ?? 0,
          voltage: st.voltageMv ?? 120_000,
          activeCurrent: st.activeCurrentMa ?? 0,
        },
        electricalEnergyMeasurement: {
          accuracy: {
            measurementType: clustersMod.ElectricalPowerMeasurement.MeasurementType.ActivePower,
            measured: true,
            minMeasuredValue: 0,
            maxMeasuredValue: 1_000_000_000,
            accuracyRanges: [{ rangeMin: 0, rangeMax: 1_000_000_000, fixedMax: 1 }],
          },
          cumulativeEnergyImported: {
            energy: (st.cumulativeEnergyImportedWh ?? 0) * 1000,
          },
          cumulativeEnergyExported: {
            energy: (st.cumulativeEnergyExportedWh ?? 0) * 1000,
          },
        },
      });
      endpointByNodeId.set(nodeId, { endpoint: ep, kind: "meter" });
    } else {
      const FullLight = devicesMod.ExtendedColorLightDevice.with(
        behaviorsMod.ColorControlServer.with(
          clustersMod.ColorControl.Feature.HueSaturation,
          clustersMod.ColorControl.Feature.ColorTemperature,
          clustersMod.ColorControl.Feature.Xy,
        ),
      );
      const ep = await serverNode.add(FullLight, {
        id: safeEpId,
        onOff: { onOff: Boolean(st.onOff) },
        levelControl: { currentLevel: st.currentLevel ?? 20 },
        colorControl: {
          colorMode: clustersMod.ColorControl.ColorMode.ColorTemperatureMireds,
          enhancedColorMode: clustersMod.ColorControl.EnhancedColorMode.ColorTemperatureMireds,
          colorTempPhysicalMinMireds: 100,
          colorTempPhysicalMaxMireds: 1000,
          coupleColorTempToLevelMinMireds: 100,
          colorTemperatureMireds: st.colorTemperatureMireds ?? 370,
          currentHue: st.currentHue ?? 0,
          currentSaturation: st.currentSaturation ?? 0,
        },
      });
      endpointByNodeId.set(nodeId, { endpoint: ep, kind: "light" });
    }
  }

  await serverNode.start();
  const operationalPort = serverNode.state.network.operationalPort;
  const manualPairingCode = typesMod.ManualPairingCodeCodec.encode({ discriminator, passcode });
  const qrPairingCode = typesMod.QrPairingCodeCodec.encode([
    {
      version: 0,
      vendorId: 0xfff1,
      productId: 0x8000,
      flowType: 0,
      discoveryCapabilities: 4,
      discriminator,
      passcode,
    },
  ]);

  return {
    host: hostCheck.host,
    port: operationalPort,
    passcode,
    discriminator,
    manualPairingCode,
    qrPairingCode,
    getNodeState: (nodeId: string): LocalMatter14NodeState | null => {
      const entry = endpointByNodeId.get(nodeId);
      if (!entry) return null;
      const ep = entry.endpoint as { state: Record<string, Record<string, unknown>> };
      if (entry.kind === "light") {
        return {
          onOff: Boolean(ep.state["onOff"]?.["onOff"]),
          currentLevel: Number(ep.state["levelControl"]?.["currentLevel"] ?? 0),
          colorTemperatureMireds: Number(
            ep.state["colorControl"]?.["colorTemperatureMireds"] ?? 370,
          ),
          currentHue: Number(ep.state["colorControl"]?.["currentHue"] ?? 0),
          currentSaturation: Number(ep.state["colorControl"]?.["currentSaturation"] ?? 0),
        };
      }
      if (entry.kind === "thermo") {
        return {
          localTemperature: Number(ep.state["thermostat"]?.["localTemperature"] ?? 2150),
          occupiedHeatingSetpoint: Number(
            ep.state["thermostat"]?.["occupiedHeatingSetpoint"] ?? 2000,
          ),
          occupiedCoolingSetpoint: Number(
            ep.state["thermostat"]?.["occupiedCoolingSetpoint"] ?? 2500,
          ),
        };
      }
      if (entry.kind === "env_sensor") {
        const occState = ep.state["occupancySensing"]?.["occupancy"] as
          | { occupied?: boolean }
          | undefined;
        return {
          measuredValue: Number(ep.state["temperatureMeasurement"]?.["measuredValue"] ?? 2150),
          occupancy: Boolean(occState?.occupied),
        };
      }
      if (entry.kind === "power_plug") {
        const impState = ep.state["electricalEnergyMeasurement"]?.["cumulativeEnergyImported"] as
          | { energy?: number }
          | undefined;
        const expState = ep.state["electricalEnergyMeasurement"]?.["cumulativeEnergyExported"] as
          | { energy?: number }
          | undefined;
        return {
          onOff: Boolean(ep.state["onOff"]?.["onOff"]),
          activePowerMw: Number(ep.state["electricalPowerMeasurement"]?.["activePower"] ?? 0),
          voltageMv: Number(ep.state["electricalPowerMeasurement"]?.["voltage"] ?? 120_000),
          activeCurrentMa: Number(ep.state["electricalPowerMeasurement"]?.["activeCurrent"] ?? 0),
          cumulativeEnergyImportedWh: Math.round(Number(impState?.energy ?? 0) / 1000),
          cumulativeEnergyExportedWh: Math.round(Number(expState?.energy ?? 0) / 1000),
        };
      }
      const occState = ep.state["occupancySensing"]?.["occupancy"] as
        | { occupied?: boolean }
        | undefined;
      const impState = ep.state["electricalEnergyMeasurement"]?.["cumulativeEnergyImported"] as
        | { energy?: number }
        | undefined;
      const expState = ep.state["electricalEnergyMeasurement"]?.["cumulativeEnergyExported"] as
        | { energy?: number }
        | undefined;
      return {
        measuredValue: Number(ep.state["temperatureMeasurement"]?.["measuredValue"] ?? 2150),
        occupancy: Boolean(occState?.occupied),
        activePowerMw: Number(ep.state["electricalPowerMeasurement"]?.["activePower"] ?? 0),
        voltageMv: Number(ep.state["electricalPowerMeasurement"]?.["voltage"] ?? 120_000),
        activeCurrentMa: Number(ep.state["electricalPowerMeasurement"]?.["activeCurrent"] ?? 0),
        cumulativeEnergyImportedWh: Math.round(Number(impState?.energy ?? 0) / 1000),
        cumulativeEnergyExportedWh: Math.round(Number(expState?.energy ?? 0) / 1000),
      };
    },
    stop: async () => {
      await serverNode.close();
    },
  };
}
