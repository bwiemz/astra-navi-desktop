import Foundation
#if os(macOS)
import ApplicationServices
import CoreAudio
import CoreGraphics
#endif

public struct CursorPoint: Codable, Sendable, Equatable {
    public let x: Int
    public let y: Int
    public let available: Bool

    public init(x: Int, y: Int, available: Bool) {
        self.x = x
        self.y = y
        self.available = available
    }
}

public struct ActiveWindowInfo: Codable, Sendable, Equatable {
    public let id: String
    public let app: String
    public let title: String
    public let pid: Int

    public init(id: String, app: String, title: String, pid: Int) {
        self.id = id
        self.app = app
        self.title = title
        self.pid = pid
    }
}

public struct FocusedElementInfo: Codable, Sendable, Equatable {
    public let role: String
    public let name: String?
    public let redacted: Bool

    public init(role: String, name: String?, redacted: Bool) {
        self.role = role
        self.name = name
        self.redacted = redacted
    }
}

public struct CursorAndWindowPayload: Codable, Sendable, Equatable {
    public let cursor: CursorPoint
    public let window: ActiveWindowInfo?
    public let focusedElement: FocusedElementInfo?
    public let titleRedacted: Bool
    public let source: String

    public init(
        cursor: CursorPoint,
        window: ActiveWindowInfo?,
        focusedElement: FocusedElementInfo?,
        titleRedacted: Bool,
        source: String
    ) {
        self.cursor = cursor
        self.window = window
        self.focusedElement = focusedElement
        self.titleRedacted = titleRedacted
        self.source = source
    }
}

public struct MediaPlayerInfo: Codable, Sendable, Equatable {
    public let player: String
    public let status: String

    public init(player: String, status: String) {
        self.player = player
        self.status = status
    }
}

public struct MicActiveClient: Codable, Sendable, Equatable {
    public let pid: Int?
    public let app: String
    public let streamName: String

    public init(pid: Int?, app: String, streamName: String) {
        self.pid = pid
        self.app = app
        self.streamName = streamName
    }
}

public struct CoreAudioProcessSnapshot: Codable, Sendable, Equatable {
    public let pid: Int
    public let bundleID: String?
    public let isRunningInput: Bool
    public let isRunningOutput: Bool

    public init(
        pid: Int,
        bundleID: String?,
        isRunningInput: Bool,
        isRunningOutput: Bool
    ) {
        self.pid = pid
        self.bundleID = bundleID
        self.isRunningInput = isRunningInput
        self.isRunningOutput = isRunningOutput
    }
}

public struct MediaStatePayload: Codable, Sendable, Equatable {
    public let mediaPlaying: Bool
    public let players: [MediaPlayerInfo]
    public let micActive: Bool
    public let micActiveClients: [MicActiveClient]
    public let source: String

    public init(
        mediaPlaying: Bool,
        players: [MediaPlayerInfo],
        micActive: Bool,
        micActiveClients: [MicActiveClient],
        source: String
    ) {
        self.mediaPlaying = mediaPlaying
        self.players = players
        self.micActive = micActive
        self.micActiveClients = micActiveClients
        self.source = source
    }
}

public struct CapabilitiesPayload: Codable, Sendable, Equatable {
    public let platform: String
    public let backend: String
    public let version: String
    public let protocolVersion: Int
    public let framing: String
    public let binaryAudioPcm: Bool
    public let cursorAndWindow: Bool
    public let mediaState: Bool
    public let axTrusted: Bool
    public let processTapAvailable: Bool
    public let screenCaptureKitAvailable: Bool
    public let audioQueueInputAvailable: Bool
    public let microphonePermission: AudioPermissionState
    public let systemAudioPermission: AudioPermissionState
    public let defaultInputDeviceName: String?
    public let nativeLayout: Bool
    public let nativeControls: Bool
    public let nativeInput: Bool
    public let shmemProtocolVersion: Int
    public let shmemFraming: String
    public let shmemControlPlaneBytes: Int
    public let actionRingSlots: Int
    public let scStreamZeroCopy: Bool
    public let cgEventTapTakeover: Bool

    public init(
        platform: String,
        backend: String,
        version: String,
        protocolVersion: Int,
        framing: String,
        binaryAudioPcm: Bool,
        cursorAndWindow: Bool,
        mediaState: Bool,
        axTrusted: Bool,
        processTapAvailable: Bool,
        screenCaptureKitAvailable: Bool,
        audioQueueInputAvailable: Bool = false,
        microphonePermission: AudioPermissionState = .unsupported,
        systemAudioPermission: AudioPermissionState = .unsupported,
        defaultInputDeviceName: String? = nil,
        nativeLayout: Bool = false,
        nativeControls: Bool = false,
        nativeInput: Bool = false,
        shmemProtocolVersion: Int = 2,
        shmemFraming: String = "ANHF/2",
        shmemControlPlaneBytes: Int = 64,
        actionRingSlots: Int = 64,
        scStreamZeroCopy: Bool = true,
        cgEventTapTakeover: Bool = true
    ) {
        self.platform = platform
        self.backend = backend
        self.version = version
        self.protocolVersion = protocolVersion
        self.framing = framing
        self.binaryAudioPcm = binaryAudioPcm
        self.cursorAndWindow = cursorAndWindow
        self.mediaState = mediaState
        self.axTrusted = axTrusted
        self.processTapAvailable = processTapAvailable
        self.screenCaptureKitAvailable = screenCaptureKitAvailable
        self.audioQueueInputAvailable = audioQueueInputAvailable
        self.microphonePermission = microphonePermission
        self.systemAudioPermission = systemAudioPermission
        self.defaultInputDeviceName = defaultInputDeviceName
        self.nativeLayout = nativeLayout
        self.nativeControls = nativeControls
        self.nativeInput = nativeInput
        self.shmemProtocolVersion = shmemProtocolVersion
        self.shmemFraming = shmemFraming
        self.shmemControlPlaneBytes = shmemControlPlaneBytes
        self.actionRingSlots = actionRingSlots
        self.scStreamZeroCopy = scStreamZeroCopy
        self.cgEventTapTakeover = cgEventTapTakeover
    }
}

public enum MacProbes {
    public static func capabilities() -> CapabilitiesPayload {
        let audioInfo = audioCaptureInfo()
        #if os(macOS)
        let trusted = AXIsProcessTrusted()
        return CapabilitiesPayload(
            platform: "darwin",
            backend: "darwin-hands-native",
            version: NativeFrameConstants.helperVersion,
            protocolVersion: Int(NativeFrameConstants.protocolVersion),
            framing: "ANHF/1",
            binaryAudioPcm: true,
            cursorAndWindow: true,
            mediaState: true,
            axTrusted: trusted,
            processTapAvailable: audioInfo.processTap.available,
            screenCaptureKitAvailable: audioInfo.processTap.available,
            audioQueueInputAvailable: audioInfo.audioQueueInputAvailable,
            microphonePermission: audioInfo.microphonePermission,
            systemAudioPermission: audioInfo.systemAudioPermission,
            defaultInputDeviceName: audioInfo.defaultInputDevice?.name,
            nativeLayout: true,
            nativeControls: trusted,
            nativeInput: true
        )
        #else
        return CapabilitiesPayload(
            platform: "darwin",
            backend: "darwin-hands-native",
            version: NativeFrameConstants.helperVersion,
            protocolVersion: Int(NativeFrameConstants.protocolVersion),
            framing: "ANHF/1",
            binaryAudioPcm: true,
            cursorAndWindow: false,
            mediaState: false,
            axTrusted: false,
            processTapAvailable: false,
            screenCaptureKitAvailable: false,
            audioQueueInputAvailable: audioInfo.audioQueueInputAvailable,
            microphonePermission: audioInfo.microphonePermission,
            systemAudioPermission: audioInfo.systemAudioPermission,
            defaultInputDeviceName: audioInfo.defaultInputDevice?.name,
            nativeLayout: false,
            nativeControls: false,
            nativeInput: false,
            scStreamZeroCopy: false,
            cgEventTapTakeover: false
        )
        #endif
    }

    /// Probes macOS 14.2+ CoreAudio Process Tap + Aggregate Device wiring without triggering a TCC prompt.
    public static func processTapStatus() -> ProcessTapCapabilityStatus {
        let osVer = CoreAudioCaptureBackend.currentOSVersionString()
        #if os(macOS) && canImport(CoreAudio)
        if #available(macOS 14.2, *) {
            // Construct and validate CATapDescription + private aggregate descriptor without starting a live tap.
            let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
            desc.uuid = UUID()
            desc.muteBehavior = .unmuted
            desc.isPrivate = true
            desc.isExclusive = true
            let aggConfig = ProcessTapAggregateConfig.build(channels: 1, tapUUID: desc.uuid)
            let aggDict = aggConfig.toCoreAudioDictionary()
            return ProcessTapCapabilityStatus(
                available: true,
                minMacOSVersion: "14.2",
                currentOSVersion: osVer,
                api: "CoreAudio.CATapDescription/AudioHardwareCreateProcessTap",
                aggregateDeviceWiringReady: !aggDict.isEmpty,
                permissionState: .requiresRuntimeProbe,
                detail: "macOS \(osVer) CoreAudio Process Tap + Aggregate Device capture ready (excluded=\(desc.processes.count), permission verified on live tap start)."
            )
        } else {
            return ProcessTapCapabilityStatus(
                available: false,
                minMacOSVersion: "14.2",
                currentOSVersion: osVer,
                api: "CoreAudio.Legacy",
                aggregateDeviceWiringReady: false,
                permissionState: .unsupported,
                detail: "CoreAudio Process Tap requires macOS 14.2 or later (detected macOS \(osVer))."
            )
        }
        #else
        return ProcessTapCapabilityStatus(
            available: false,
            minMacOSVersion: "14.2",
            currentOSVersion: osVer,
            api: "unavailable",
            aggregateDeviceWiringReady: false,
            permissionState: .unsupported,
            detail: "macOS only."
        )
        #endif
    }

    /// Returns structured CoreAudio capture backend capabilities, OS gate, default devices, and explicit permission states.
    public static func audioCaptureInfo() -> AudioCaptureCapabilitiesPayload {
        CoreAudioCaptureBackend.queryCapabilities()
    }

    public static func queryCursorAndWindow() -> CursorAndWindowPayload {
        #if os(macOS)
        let cursor: CursorPoint
        if let loc = CGEvent(source: nil)?.location {
            cursor = CursorPoint(x: Int(loc.x.rounded()), y: Int(loc.y.rounded()), available: true)
        } else {
            cursor = CursorPoint(x: 0, y: 0, available: false)
        }

        var activeWin: ActiveWindowInfo? = nil
        var redacted = false

        if let rawList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
            for entry in rawList {
                let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
                if layer != 0 { continue }
                let owner = (entry[kCGWindowOwnerName as String] as? String) ?? ""
                if owner.isEmpty { continue }
                let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
                let winNum = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
                let rawTitle = (entry[kCGWindowName as String] as? String) ?? ""
                let clean = redactPrivateWindowTitle(app: owner, title: rawTitle)
                redacted = clean.redacted
                activeWin = ActiveWindowInfo(
                    id: "\(pid):\(winNum)",
                    app: owner,
                    title: clean.title,
                    pid: pid
                )
                break
            }
        }

        let focused = queryAxFocusedElement(windowRedacted: redacted)
        let anyRedacted = redacted || (focused?.redacted == true)
        return CursorAndWindowPayload(
            cursor: cursor,
            window: activeWin,
            focusedElement: focused,
            titleRedacted: anyRedacted,
            source: "quartz-ax"
        )
        #else
        return CursorAndWindowPayload(
            cursor: CursorPoint(x: 0, y: 0, available: false),
            window: nil,
            focusedElement: nil,
            titleRedacted: false,
            source: "unavailable"
        )
        #endif
    }

    #if os(macOS)
    private static func copyAxStringAttribute(_ element: AXUIElement, _ attribute: String) -> String? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard err == .success, let str = value as? String else { return nil }
        return str
    }

    private static func queryAxFocusedElement(windowRedacted: Bool) -> FocusedElementInfo? {
        guard AXIsProcessTrusted() else { return nil }
        let systemWide = AXUIElementCreateSystemWide()
        var focusedRef: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(
            systemWide,
            kAXFocusedUIElementAttribute as CFString,
            &focusedRef
        )
        guard status == .success,
              let ref = focusedRef,
              CFGetTypeID(ref) == AXUIElementGetTypeID() else {
            return nil
        }
        let element = ref as! AXUIElement
        let role = copyAxStringAttribute(element, kAXRoleAttribute)
        let subrole = copyAxStringAttribute(element, kAXSubroleAttribute)

        // Fail-closed O-2 security invariant: check AXSecureTextField BEFORE reading any label/value.
        if isSecureAxRole(role: role, subrole: subrole) {
            return FocusedElementInfo(role: "AXSecureTextField", name: nil, redacted: true)
        }
        // Fail-closed: if neither role nor subrole could be read, never read title/description.
        if role == nil && subrole == nil {
            return FocusedElementInfo(role: "AXUnknown", name: nil, redacted: true)
        }
        if windowRedacted {
            return FocusedElementInfo(role: role ?? "AXUnknown", name: nil, redacted: true)
        }
        let rawName = copyAxStringAttribute(element, kAXTitleAttribute)
            ?? copyAxStringAttribute(element, kAXDescriptionAttribute)
        let safeName: String?
        let nameRedacted: Bool
        if let rawName, !rawName.isEmpty {
            let cleaned = redactPrivateWindowTitle(app: "", title: rawName)
            nameRedacted = cleaned.redacted
            safeName = cleaned.redacted ? nil : cleaned.title
        } else {
            nameRedacted = false
            safeName = nil
        }
        return FocusedElementInfo(role: role ?? "AXUnknown", name: safeName, redacted: nameRedacted)
    }

    private static func queryDeviceChannelCount(_ deviceID: AudioObjectID, scope: AudioObjectPropertyScope) -> Int {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamConfiguration,
            mScope: scope,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(deviceID, &addr, 0, nil, &size) == noErr,
              size >= UInt32(MemoryLayout<AudioBufferList>.size) else {
            return 0
        }
        let rawMem = UnsafeMutableRawPointer.allocate(
            byteCount: Int(size),
            alignment: MemoryLayout<AudioBufferList>.alignment
        )
        defer { rawMem.deallocate() }
        var dataSize = size
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &dataSize, rawMem) == noErr else {
            return 0
        }
        let ablPtr = rawMem.bindMemory(to: AudioBufferList.self, capacity: 1)
        let buffers = UnsafeMutableAudioBufferListPointer(ablPtr)
        return buffers.reduce(0) { $0 + Int($1.mNumberChannels) }
    }

    private static func queryDeviceInputChannelCount(_ deviceID: AudioObjectID) -> Int {
        queryDeviceChannelCount(deviceID, scope: kAudioDevicePropertyScopeInput)
    }

    private static func queryDeviceOutputChannelCount(_ deviceID: AudioObjectID) -> Int {
        queryDeviceChannelCount(deviceID, scope: kAudioDevicePropertyScopeOutput)
    }

    private static func queryDeviceIsRunningSomewhere(_ deviceID: AudioObjectID) -> Bool {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var running: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &running) == noErr else {
            return false
        }
        return running != 0
    }

    private static func queryDeviceName(_ deviceID: AudioObjectID) -> String {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioObjectPropertyName,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var unmanagedName: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &unmanagedName) { ptr in
            AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, ptr)
        }
        if status == noErr, let cfStr = unmanagedName?.takeRetainedValue() {
            return cfStr as String
        }
        return "CoreAudio Input"
    }
    @available(macOS 14.2, *)
    private static func queryProcessPid(_ processObjID: AudioObjectID) -> Int? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyPID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var pid: pid_t = 0
        var size = UInt32(MemoryLayout<pid_t>.size)
        let status = AudioObjectGetPropertyData(processObjID, &addr, 0, nil, &size, &pid)
        guard status == noErr, pid > 0 else { return nil }
        return Int(pid)
    }

    @available(macOS 14.2, *)
    private static func queryProcessBoolFlag(
        _ processObjID: AudioObjectID,
        selector: AudioObjectPropertySelector
    ) -> Bool {
        var addr = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var running: UInt32 = 0
        var size = UInt32(MemoryLayout<UInt32>.size)
        guard AudioObjectGetPropertyData(processObjID, &addr, 0, nil, &size, &running) == noErr else {
            return false
        }
        return running != 0
    }

    @available(macOS 14.2, *)
    private static func queryProcessBundleID(_ processObjID: AudioObjectID) -> String? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyBundleID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var unmanagedBundleID: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &unmanagedBundleID) { ptr in
            AudioObjectGetPropertyData(processObjID, &addr, 0, nil, &size, ptr)
        }
        guard status == noErr, let cfStr = unmanagedBundleID?.takeRetainedValue() else {
            return nil
        }
        let trimmed = (cfStr as String).trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    @available(macOS 14.2, *)
    private static func queryRunningAudioProcesses() -> [CoreAudioProcessSnapshot]? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        let sysObj = AudioObjectID(kAudioObjectSystemObject)
        guard AudioObjectGetPropertyDataSize(sysObj, &addr, 0, nil, &size) == noErr else {
            return nil
        }
        if size == 0 {
            return []
        }
        let count = Int(size) / MemoryLayout<AudioObjectID>.size
        guard count > 0 else { return [] }
        var processObjects = [AudioObjectID](repeating: 0, count: count)
        var readSize = size
        let dataStatus = processObjects.withUnsafeMutableBytes { rawBuf -> OSStatus in
            guard let base = rawBuf.baseAddress else { return -1 }
            return AudioObjectGetPropertyData(sysObj, &addr, 0, nil, &readSize, base)
        }
        guard dataStatus == noErr else { return nil }

        let actualCount = min(count, Int(readSize) / MemoryLayout<AudioObjectID>.size)
        var snapshots: [CoreAudioProcessSnapshot] = []
        snapshots.reserveCapacity(actualCount)
        for idx in 0..<actualCount {
            let procObj = processObjects[idx]
            guard procObj != AudioObjectID(kAudioObjectUnknown) else { continue }
            guard let pid = queryProcessPid(procObj) else { continue }
            let isInput = queryProcessBoolFlag(procObj, selector: kAudioProcessPropertyIsRunningInput)
            let isOutput = queryProcessBoolFlag(procObj, selector: kAudioProcessPropertyIsRunningOutput)
            if !isInput && !isOutput { continue }
            let bundleID = queryProcessBundleID(procObj)
            snapshots.append(
                CoreAudioProcessSnapshot(
                    pid: pid,
                    bundleID: bundleID,
                    isRunningInput: isInput,
                    isRunningOutput: isOutput
                )
            )
        }
        return snapshots
    }
    #endif

    /// Builds a `MediaStatePayload` from CoreAudio process snapshots while excluding `selfPid`
    /// and any caller-supplied `excludePids` so Call-Hushing never self-triggers on Astra's own mic.
    public static func buildMediaStateFromProcesses(
        _ processes: [CoreAudioProcessSnapshot],
        selfPid: Int,
        excludePids: Set<Int> = []
    ) -> MediaStatePayload {
        var micClients: [MicActiveClient] = []
        var activePlayers: [MediaPlayerInfo] = []
        var seenMicPids = Set<Int>()
        var seenOutputPids = Set<Int>()

        for proc in processes {
            guard proc.pid > 0 else { continue }
            if proc.pid == selfPid || excludePids.contains(proc.pid) { continue }
            let trimmedBundle: String?
            if let rawBundle = proc.bundleID?.trimmingCharacters(in: .whitespacesAndNewlines), !rawBundle.isEmpty {
                trimmedBundle = rawBundle
            } else {
                trimmedBundle = nil
            }
            let appLabel = trimmedBundle ?? "pid:\(proc.pid)"
            if proc.isRunningInput && seenMicPids.insert(proc.pid).inserted {
                micClients.append(
                    MicActiveClient(
                        pid: proc.pid,
                        app: appLabel,
                        streamName: trimmedBundle ?? "coreaudio-process-input"
                    )
                )
            }
            if proc.isRunningOutput && seenOutputPids.insert(proc.pid).inserted {
                activePlayers.append(MediaPlayerInfo(player: appLabel, status: "playing"))
            }
        }

        return MediaStatePayload(
            mediaPlaying: !activePlayers.isEmpty,
            players: activePlayers,
            micActive: !micClients.isEmpty,
            micActiveClients: micClients,
            source: "coreaudio-process-list"
        )
    }

    public static func queryMediaState(excludePids: Set<Int> = []) -> MediaStatePayload {
        #if os(macOS)
        if #available(macOS 14.2, *) {
            if let snapshots = queryRunningAudioProcesses() {
                let selfPid = Int(ProcessInfo.processInfo.processIdentifier)
                return buildMediaStateFromProcesses(
                    snapshots,
                    selfPid: selfPid,
                    excludePids: excludePids
                )
            }
        }
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        let sysObj = AudioObjectID(kAudioObjectSystemObject)
        guard AudioObjectGetPropertyDataSize(sysObj, &addr, 0, nil, &size) == noErr,
              size > 0 else {
            return MediaStatePayload(
                mediaPlaying: false,
                players: [],
                micActive: false,
                micActiveClients: [],
                source: "coreaudio"
            )
        }
        let count = Int(size) / MemoryLayout<AudioObjectID>.size
        var devices = [AudioObjectID](repeating: 0, count: count)
        var readSize = size
        let status = devices.withUnsafeMutableBytes { rawBuf -> OSStatus in
            guard let base = rawBuf.baseAddress else { return -1 }
            return AudioObjectGetPropertyData(sysObj, &addr, 0, nil, &readSize, base)
        }
        guard status == noErr else {
            return MediaStatePayload(
                mediaPlaying: false,
                players: [],
                micActive: false,
                micActiveClients: [],
                source: "coreaudio"
            )
        }

        var micClients: [MicActiveClient] = []
        var activePlayers: [MediaPlayerInfo] = []
        for dev in devices {
            let isRunning = queryDeviceIsRunningSomewhere(dev)
            if !isRunning { continue }
            let name = queryDeviceName(dev)
            if queryDeviceInputChannelCount(dev) > 0 {
                micClients.append(MicActiveClient(pid: nil, app: name, streamName: "coreaudio-input"))
            }
            if queryDeviceOutputChannelCount(dev) > 0 {
                activePlayers.append(MediaPlayerInfo(player: name, status: "playing"))
            }
        }
        return MediaStatePayload(
            mediaPlaying: !activePlayers.isEmpty,
            players: activePlayers,
            micActive: !micClients.isEmpty,
            micActiveClients: micClients,
            source: "coreaudio"
        )
        #else
        return MediaStatePayload(
            mediaPlaying: false,
            players: [],
            micActive: false,
            micActiveClients: [],
            source: "unavailable"
        )
        #endif
    }
}
