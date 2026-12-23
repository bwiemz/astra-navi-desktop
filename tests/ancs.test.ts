import { describe, expect, it, vi } from "vitest";
import {
  ANCS_CONTROL_POINT_UUID,
  ANCS_DATA_SOURCE_UUID,
  ANCS_NOTIFICATION_SOURCE_UUID,
  ANCS_SERVICE_UUID,
  ANCS_SERVICE_UUID_UPPER,
  AncsCategoryId,
  AncsClientSession,
  AncsCommandId,
  AncsDataSourceAssembler,
  AncsEventFlag,
  AncsEventId,
  AncsNotificationAttributeId,
  BluezAncsManager,
  buildGetAppAttributesCommand,
  buildGetNotificationAttributesCommand,
  buildPerformNotificationActionCommand,
  DEFAULT_ANCS_ATTRIBUTES,
  encodeAncsDataSourceResponse,
  encodeAncsNotificationSource,
  findBluezAncsCharacteristics,
  parseAncsDate,
  parseAncsNotificationSource,
  parseBluezCharacteristicSignal,
  probeBluezAvailability,
  type AncsGattTransport,
} from "../src/core/ancs.ts";
import { CompanionSenses } from "../src/core/companionSenses.ts";

/** Local virtual BLE GATT peripheral harness simulating an iOS ANCS server with MTU fragmentation. */
class VirtualIosAncsPeripheral {
  private notifListener: ((packet: Buffer) => void) | null = null;
  private dataListener: ((chunk: Buffer) => void) | null = null;
  private readonly store = new Map<
    number,
    { appId: string; title: string; subtitle: string; message: string; date: string }
  >();
  readonly receivedControlWrites: Buffer[] = [];
  private readonly mtuChunkBytes: number;

  constructor(mtuChunkBytes = 11) {
    this.mtuChunkBytes = mtuChunkBytes;
  }

  createTransport(deviceId = "ios-dev-1", deviceName = "Sam's iPhone"): AncsGattTransport {
    return {
      deviceId,
      deviceName,
      writeControlPoint: async (cmd: Buffer) => {
        this.receivedControlWrites.push(Buffer.from(cmd));
        if (cmd.readUInt8(0) !== AncsCommandId.GetNotificationAttributes) return;
        const uid = cmd.readUInt32LE(1);
        const item = this.store.get(uid);
        if (!item) return;
        const fullResponse = encodeAncsDataSourceResponse(uid, [
          { id: AncsNotificationAttributeId.AppIdentifier, value: item.appId },
          { id: AncsNotificationAttributeId.Title, value: item.title },
          { id: AncsNotificationAttributeId.Subtitle, value: item.subtitle },
          { id: AncsNotificationAttributeId.Message, value: item.message },
          { id: AncsNotificationAttributeId.Date, value: item.date },
        ]);
        // Fragment across small BLE ATT MTU chunks!
        for (let off = 0; off < fullResponse.length; off += this.mtuChunkBytes) {
          const chunk = fullResponse.subarray(off, Math.min(fullResponse.length, off + this.mtuChunkBytes));
          this.dataListener?.(Buffer.from(chunk));
        }
      },
      onNotificationSource: (listener) => {
        this.notifListener = listener;
        return () => {
          this.notifListener = null;
        };
      },
      onDataSource: (listener) => {
        this.dataListener = listener;
        return () => {
          this.dataListener = null;
        };
      },
    };
  }

  emitIosNotification(input: {
    uid: number;
    categoryId: number;
    eventFlags?: number;
    appId: string;
    title: string;
    subtitle?: string;
    message: string;
    date?: string;
  }): void {
    this.store.set(input.uid, {
      appId: input.appId,
      title: input.title,
      subtitle: input.subtitle ?? "",
      message: input.message,
      date: input.date ?? "20261206T190000",
    });
    const pkt = encodeAncsNotificationSource({
      eventId: AncsEventId.Added,
      eventFlags: input.eventFlags ?? AncsEventFlag.PositiveAction,
      categoryId: input.categoryId,
      categoryCount: 1,
      notificationUid: input.uid,
    });
    this.notifListener?.(pkt);
  }
}

describe("Apple Notification Center Service (ANCS) binary protocol & BlueZ manager", () => {
  it("parses and encodes 8-byte Notification Source packets across all flags and categories", () => {
    const packet = encodeAncsNotificationSource({
      eventId: AncsEventId.Added,
      eventFlags: AncsEventFlag.Important | AncsEventFlag.PositiveAction,
      categoryId: AncsCategoryId.IncomingCall,
      categoryCount: 2,
      notificationUid: 0x12345678,
    });
    expect(packet.length).toBe(8);

    const parsed = parseAncsNotificationSource(packet);
    expect(parsed).toMatchObject({
      eventId: AncsEventId.Added,
      eventKind: "added",
      silent: false,
      important: true,
      preExisting: false,
      positiveAction: true,
      negativeAction: false,
      categoryId: AncsCategoryId.IncomingCall,
      categoryName: "IncomingCall",
      companionCategory: "call",
      categoryCount: 2,
      notificationUid: 0x12345678,
    });

    expect(() => parseAncsNotificationSource(Buffer.alloc(7))).toThrow(/exactly 8 bytes/);
    expect(() => parseAncsNotificationSource(Buffer.from([9, 0, 0, 0, 1, 0, 0, 0]))).toThrow(
      /Unknown ANCS EventID/,
    );
  });

  it("builds valid Control Point commands (GetNotificationAttributes, GetAppAttributes, PerformAction)", () => {
    const cmd = buildGetNotificationAttributesCommand(42, DEFAULT_ANCS_ATTRIBUTES);
    expect(cmd.readUInt8(0)).toBe(AncsCommandId.GetNotificationAttributes);
    expect(cmd.readUInt32LE(1)).toBe(42);
    // AppIdentifier (1 byte) + Title (3) + Subtitle (3) + Message (3) + Date (1) = 11 + 5 header = 16 bytes
    expect(cmd.length).toBe(16);

    const appCmd = buildGetAppAttributesCommand("com.apple.MobileSMS");
    expect(appCmd.readUInt8(0)).toBe(AncsCommandId.GetAppAttributes);
    expect(appCmd.includes(Buffer.from("com.apple.MobileSMS\0"))).toBe(true);

    const actionCmd = buildPerformNotificationActionCommand(42, "negative");
    expect(actionCmd.length).toBe(6);
    expect(actionCmd.readUInt8(0)).toBe(AncsCommandId.PerformNotificationAction);
    expect(actionCmd.readUInt32LE(1)).toBe(42);
    expect(actionCmd.readUInt8(5)).toBe(1);
  });

  it("reassembles multi-chunk BLE Data Source TLV responses split across arbitrary byte boundaries", () => {
    const uid = 9001;
    const full = encodeAncsDataSourceResponse(uid, [
      { id: AncsNotificationAttributeId.AppIdentifier, value: "com.apple.MobileSMS" },
      { id: AncsNotificationAttributeId.Title, value: "Mom" },
      { id: AncsNotificationAttributeId.Subtitle, value: "Family" },
      { id: AncsNotificationAttributeId.Message, value: "Dinner at 7? 🍝" },
      { id: AncsNotificationAttributeId.Date, value: "20261206T184500" },
    ]);

    const assembler = new AncsDataSourceAssembler();
    assembler.expectNotificationAttributes(uid, DEFAULT_ANCS_ATTRIBUTES);

    // Feed 3 bytes at a time (splitting headers, lengths, and multi-byte UTF-8 emoji!)
    let assembled = null;
    for (let i = 0; i < full.length; i += 3) {
      const result = assembler.pushChunk(full.subarray(i, Math.min(full.length, i + 3)));
      if (result) assembled = result;
    }

    expect(assembled).not.toBeNull();
    expect(assembled).toMatchObject({
      notificationUid: uid,
      appIdentifier: "com.apple.MobileSMS",
      title: "Mom",
      subtitle: "Family",
      message: "Dinner at 7? 🍝",
      dateRaw: "20261206T184500",
    });
    expect(assembled?.timestampIso).toBe(parseAncsDate("20261206T184500"));
  });

  it("routes virtual GATT iOS notifications through the exact same CompanionSenses DND/Game Mode queue", async () => {
    let activeGame: string | null = "Cyberpunk 2077";
    const delivered: string[] = [];
    const senses = new CompanionSenses({
      inGame: () => activeGame,
      onDeliverNotifications: (_items, summary) => delivered.push(summary),
    });

    const peripheral = new VirtualIosAncsPeripheral(7); // 7-byte BLE fragments
    const manager = new BluezAncsManager({ senses });
    expect(manager.advertisementSpec().solicitUuids).toContain(ANCS_SERVICE_UUID_UPPER);

    const ingested: string[] = [];
    const session = new AncsClientSession({
      senses,
      transport: peripheral.createTransport("iphone-1", "Captain iPhone"),
      onNotificationIngested: (_ev, _attrs, res) => ingested.push(res.status),
    });
    session.start();

    // Send iOS notification while in a game match -> MUST queue without interrupting
    peripheral.emitIosNotification({
      uid: 101,
      categoryId: AncsCategoryId.Social,
      appId: "com.apple.MobileSMS",
      title: "Mom",
      message: "Dinner at 7?",
    });

    // Wait for async Control Point write + fragmented Data Source responses
    await vi.waitFor(() => {
      expect(peripheral.receivedControlWrites).toHaveLength(1);
      expect(ingested).toEqual(["queued"]);
      expect(senses.queuedNotifications()).toHaveLength(1);
    });
    expect(delivered).toHaveLength(0);
    expect(senses.queuedNotifications()[0]).toMatchObject({
      app: "Messages",
      packageName: "com.apple.MobileSMS",
      title: "Mom",
      text: "Dinner at 7?",
      source: "ios-ancs",
    });

    // Also verify sensitive iOS 2FA app is redacted automatically!
    peripheral.emitIosNotification({
      uid: 102,
      categoryId: AncsCategoryId.Other,
      appId: "com.agilebits.onepassword7",
      title: "1Password",
      message: "OTP 992104",
    });
    await vi.waitFor(() => {
      expect(senses.queuedNotifications()).toHaveLength(2);
      expect(senses.queuedNotifications()[1]?.notRead).toBe(true);
    });
    expect(senses.queuedNotifications()[1]?.text).toBe("");

    // End the game match -> flushes queued iOS notifications to Astra!
    activeGame = null;
    const flush = senses.onGameEnded("Cyberpunk 2077", 45);
    expect(flush.flushedCount).toBe(2);
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("Messages");
    expect(delivered[0]).toContain("Mom: Dinner at 7?");
    expect(delivered[0]).not.toContain("992104");

    await session.stop();
  });

  it("parses BlueZ GetManagedObjects ANCS characteristics and PropertiesChanged byte signals", async () => {
    const managed = {
      "/org/bluez/hci0/dev_AA_BB_CC": {
        "org.bluez.Device1": { Alias: { data: "Captain iPhone" } },
      },
      "/org/bluez/hci0/dev_AA_BB_CC/service0010": {
        "org.bluez.GattService1": {
          UUID: { data: ANCS_SERVICE_UUID },
          Device: { data: "/org/bluez/hci0/dev_AA_BB_CC" },
        },
      },
      "/org/bluez/hci0/dev_AA_BB_CC/service0010/char0011": {
        "org.bluez.GattCharacteristic1": {
          UUID: { data: ANCS_NOTIFICATION_SOURCE_UUID },
          Service: { data: "/org/bluez/hci0/dev_AA_BB_CC/service0010" },
        },
      },
      "/org/bluez/hci0/dev_AA_BB_CC/service0010/char0012": {
        "org.bluez.GattCharacteristic1": {
          UUID: { data: ANCS_CONTROL_POINT_UUID },
          Service: { data: "/org/bluez/hci0/dev_AA_BB_CC/service0010" },
        },
      },
      "/org/bluez/hci0/dev_AA_BB_CC/service0010/char0013": {
        "org.bluez.GattCharacteristic1": {
          UUID: { data: ANCS_DATA_SOURCE_UUID },
          Service: { data: "/org/bluez/hci0/dev_AA_BB_CC/service0010" },
        },
      },
    };

    const chars = findBluezAncsCharacteristics(managed);
    expect(chars).toHaveLength(1);
    expect(chars[0]).toMatchObject({
      deviceName: "Captain iPhone",
      notificationSourcePath: "/org/bluez/hci0/dev_AA_BB_CC/service0010/char0011",
      controlPointPath: "/org/bluez/hci0/dev_AA_BB_CC/service0010/char0012",
      dataSourcePath: "/org/bluez/hci0/dev_AA_BB_CC/service0010/char0013",
    });

    const signalLine = JSON.stringify({
      type: "signal",
      interface: "org.freedesktop.DBus.Properties",
      member: "PropertiesChanged",
      path: "/org/bluez/hci0/dev_AA_BB_CC/service0010/char0011",
      payload: {
        data: [
          "org.bluez.GattCharacteristic1",
          { Value: { data: [0, 2, 4, 1, 7, 0, 0, 0] } },
        ],
      },
    });
    const sig = parseBluezCharacteristicSignal(signalLine);
    expect(sig?.path).toBe("/org/bluez/hci0/dev_AA_BB_CC/service0010/char0011");
    expect(sig?.value.length).toBe(8);
    if (!sig) throw new Error("Expected parsed BlueZ characteristic signal");
    expect(parseAncsNotificationSource(sig.value).notificationUid).toBe(7);

    // Probe BlueZ gracefully reports real status with injected runner
    const online = await probeBluezAvailability({
      runner: async () => ({ stdout: '{"data":[{"/org/bluez/hci0":{}}]}', stderr: "" }),
    });
    expect(online.available).toBe(true);
    expect(online.adapterPath).toBe("/org/bluez/hci0");
  });
});
