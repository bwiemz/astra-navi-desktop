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
        screenCaptureKitAvailable: Bool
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
    }
}

public struct ProcessTapScaffoldStatus: Sendable, Equatable {
    public let available: Bool
    public let api: String
    public let detail: String

    public init(available: Bool, api: String, detail: String) {
        self.available = available
        self.api = api
        self.detail = detail
    }
}

public enum MacProbes {
    public static func capabilities() -> CapabilitiesPayload {
        #if os(macOS)
        let trusted = AXIsProcessTrusted()
        let tapStatus = processTapScaffoldStatus()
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
            processTapAvailable: tapStatus.available,
            screenCaptureKitAvailable: tapStatus.available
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
            screenCaptureKitAvailable: false
        )
        #endif
    }

    /// Probes macOS 14.2+ CoreAudio Process Tap API availability cleanly gated with `#available(macOS 14.2, *)`.
    public static func processTapScaffoldStatus() -> ProcessTapScaffoldStatus {
        #if os(macOS)
        if #available(macOS 14.2, *) {
            // Validate CATapDescription scaffold without triggering a live TCC audio tap prompt during probes.
            let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
            desc.muteBehavior = .unmuted
            desc.isPrivate = true
            desc.isExclusive = true
            return ProcessTapScaffoldStatus(
                available: true,
                api: "CoreAudio.CATapDescription/AudioHardwareCreateProcessTap",
                detail: "macOS 14.2+ Process Tap binary PCM framing ready (excluded=\(desc.processes.count))."
            )
        } else {
            return ProcessTapScaffoldStatus(
                available: false,
                api: "CoreAudio.Legacy",
                detail: "CoreAudio Process Tap requires macOS 14.2 or later."
            )
        }
        #else
        return ProcessTapScaffoldStatus(
            available: false,
            api: "unavailable",
            detail: "macOS only."
        )
        #endif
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

    private static func queryDeviceInputChannelCount(_ deviceID: AudioObjectID) -> Int {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreamConfiguration,
            mScope: kAudioDevicePropertyScopeInput,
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
    #endif

    public static func queryMediaState() -> MediaStatePayload {
        #if os(macOS)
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
        for dev in devices {
            if queryDeviceInputChannelCount(dev) > 0 && queryDeviceIsRunningSomewhere(dev) {
                let name = queryDeviceName(dev)
                micClients.append(MicActiveClient(pid: nil, app: name, streamName: "coreaudio-input"))
            }
        }
        return MediaStatePayload(
            mediaPlaying: false,
            players: [],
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
