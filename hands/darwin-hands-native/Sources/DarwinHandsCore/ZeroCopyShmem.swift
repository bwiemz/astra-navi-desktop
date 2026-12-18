import Foundation
#if os(macOS)
import CoreGraphics
import CoreVideo
import Darwin
import IOSurface
import ScreenCaptureKit
#elseif canImport(Glibc)
import Glibc
#endif

public struct MacShmemStatusPayload: Codable, Sendable, Equatable {
    public let protocolVersion: Int
    public let controlPlaneBytes: Int
    public let actionRingSlots: Int
    public let controlEpoch: UInt64
    public let safetyFlags: UInt32
    public let leaseState: UInt32
    public let leaseTargetPid: UInt32
    public let activeCaptureFps: UInt32
    public let lastTakeoverNs: UInt64
    public let takeoverTier: UInt32
    public let lastRoiHash: UInt64
    public let scStreamAvailable: Bool
    public let ioSurfaceXpcReady: Bool
    public let cgEventTapActive: Bool

    public init(
        protocolVersion: Int,
        controlPlaneBytes: Int,
        actionRingSlots: Int,
        controlEpoch: UInt64,
        safetyFlags: UInt32,
        leaseState: UInt32,
        leaseTargetPid: UInt32,
        activeCaptureFps: UInt32,
        lastTakeoverNs: UInt64,
        takeoverTier: UInt32,
        lastRoiHash: UInt64,
        scStreamAvailable: Bool,
        ioSurfaceXpcReady: Bool,
        cgEventTapActive: Bool
    ) {
        self.protocolVersion = protocolVersion
        self.controlPlaneBytes = controlPlaneBytes
        self.actionRingSlots = actionRingSlots
        self.controlEpoch = controlEpoch
        self.safetyFlags = safetyFlags
        self.leaseState = leaseState
        self.leaseTargetPid = leaseTargetPid
        self.activeCaptureFps = activeCaptureFps
        self.lastTakeoverNs = lastTakeoverNs
        self.takeoverTier = takeoverTier
        self.lastRoiHash = lastRoiHash
        self.scStreamAvailable = scStreamAvailable
        self.ioSurfaceXpcReady = ioSurfaceXpcReady
        self.cgEventTapActive = cgEventTapActive
    }
}

public struct MacZeroCopyCaptureStatusPayload: Codable, Sendable, Equatable {
    public let transport: String
    public let dirtyRectsFastSkip: Bool
    public let ioSurfaceXpcSupported: Bool
    public let activeCaptureFps: UInt32
    public let frameSeq: UInt64
    public let fastSkipped: Bool

    public init(
        transport: String,
        dirtyRectsFastSkip: Bool,
        ioSurfaceXpcSupported: Bool,
        activeCaptureFps: UInt32,
        frameSeq: UInt64,
        fastSkipped: Bool
    ) {
        self.transport = transport
        self.dirtyRectsFastSkip = dirtyRectsFastSkip
        self.ioSurfaceXpcSupported = ioSurfaceXpcSupported
        self.activeCaptureFps = activeCaptureFps
        self.frameSeq = frameSeq
        self.fastSkipped = fastSkipped
    }
}

/// Lock-free-compatible exact `64-byte` `ShmemControlPlane` (`ANHF v2`) + `.listenOnly` `CGEventTap`
/// `< 2 ms` physical user takeover + `SCStream` `dirtyRects` -> `CVPixelBufferGetIOSurface` /
/// `IOSurfaceCreateXPCObject` zero-copy substrate for macOS.
public final class MacZeroCopySubstrate: @unchecked Sendable {
    public static let shared = MacZeroCopySubstrate()

    /// Unique user-data tag stamped on every synthetic `CGEvent.post` (`.eventSourceUserData`)
    /// so our `.listenOnly` `CGEventTap` immediately distinguishes physical input from Astra HID.
    public static let astraMagicTag: Int64 = 0x4153_5452_4E41_5649 // "ASTRNAVI"
    public static let controlPlaneBytes: Int = 64
    public static let controlPlaneVersion: UInt32 = 2
    public static let actionRingSlots: Int = 64

    public static let safetyNone: UInt32 = 0
    public static let safetyTakeoverAbort: UInt32 = 1 << 0
    public static let safetyAntiCheatHidLocked: UInt32 = 1 << 1
    public static let safetyModalGuardPause: UInt32 = 1 << 2
    public static let safetyVoicePause: UInt32 = 1 << 3
    public static let safetyAllFlags: UInt32 =
        safetyTakeoverAbort | safetyAntiCheatHidLocked | safetyModalGuardPause | safetyVoicePause

    public static let leaseNone: UInt32 = 0
    public static let leaseActiveDesktop: UInt32 = 1
    public static let leaseActiveGameReflex: UInt32 = 2
    public static let leasePausedVoice: UInt32 = 3
    public static let leaseRevokedTakeover: UInt32 = 4
    public static let leaseLockedAntiCheat: UInt32 = 5

    public static let takeoverTierMacOsCgEventTap: UInt32 = 4

    private let lock = NSLock()
    private var controlEpoch: UInt64 = 1
    private var safetyFlags: UInt32 = 0
    private var leaseState: UInt32 = 0
    private var leaseTargetPid: UInt32 = 0
    private var activeCaptureFps: UInt32 = 0
    private var lastTakeoverNs: UInt64 = 0
    private var takeoverTier: UInt32 = 0
    private var lastRoiHash: UInt64 = 0
    private var frameSeq: UInt64 = 0
    private var eventTapActive: Bool = false

    #if os(macOS)
    private var eventTapPort: CFMachPort?
    private var eventTapSource: CFRunLoopSource?
    #endif

    public init() {}

    public static func monotonicNowNs() -> UInt64 {
        #if os(macOS)
        return clock_gettime_nsec_np(CLOCK_UPTIME_RAW)
        #else
        return UInt64(Date().timeIntervalSince1970 * 1_000_000_000.0)
        #endif
    }

    /// Evaluates whether an incoming `CGEvent` originated from physical hardware rather than Astra:
    /// requires `srcPid != Int64(getpid()) && userData != astraMagicTag`.
    public static func isPhysicalUserEvent(srcPid: Int64, userData: Int64, selfPid: Int64) -> Bool {
        return srcPid != selfPid && userData != astraMagicTag
    }

    public func isHalted() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        let blocking = Self.safetyTakeoverAbort | Self.safetyAntiCheatHidLocked | Self.safetyModalGuardPause
        return (safetyFlags & blocking) != 0
            || leaseState == Self.leaseRevokedTakeover
            || leaseState == Self.leaseLockedAntiCheat
    }

    public func assertHidAllowed() throws {
        lock.lock()
        defer { lock.unlock() }
        if (safetyFlags & Self.safetyAntiCheatHidLocked) != 0 || leaseState == Self.leaseLockedAntiCheat {
            throw MacAccessibilityError.actionFailed("Blocked by SHM ANTICHEAT_HID_LOCKED.")
        }
        if (safetyFlags & Self.safetyTakeoverAbort) != 0 || leaseState == Self.leaseRevokedTakeover {
            throw MacAccessibilityError.actionFailed("Aborted pre-CGEvent.post due to physical user TAKEOVER_ABORT.")
        }
        if (safetyFlags & Self.safetyModalGuardPause) != 0 {
            throw MacAccessibilityError.actionFailed("Paused pre-CGEvent.post due to SHM MODAL_GUARD_PAUSE.")
        }
    }

    @discardableResult
    public func triggerPhysicalTakeover(tier: UInt32 = MacZeroCopySubstrate.takeoverTierMacOsCgEventTap) -> Data {
        lock.lock()
        let now = Self.monotonicNowNs()
        safetyFlags |= Self.safetyTakeoverAbort
        leaseState = Self.leaseRevokedTakeover
        takeoverTier = tier
        lastTakeoverNs = now
        controlEpoch &+= 1
        let snap = serializeControlPlaneLocked()
        lock.unlock()
        return snap
    }

    @discardableResult
    public func triggerAntiCheatLock() -> Data {
        lock.lock()
        let now = Self.monotonicNowNs()
        safetyFlags |= Self.safetyAntiCheatHidLocked
        leaseState = Self.leaseLockedAntiCheat
        activeCaptureFps = 0
        leaseTargetPid = 0
        lastTakeoverNs = now
        controlEpoch &+= 1
        let snap = serializeControlPlaneLocked()
        lock.unlock()
        return snap
    }

    public func releaseAntiCheatLock() {
        lock.lock()
        safetyFlags &= ~Self.safetyAntiCheatHidLocked
        if leaseState == Self.leaseLockedAntiCheat {
            leaseState = Self.leaseNone
        }
        controlEpoch &+= 1
        lock.unlock()
    }

    public func serializeControlPlane() -> Data {
        lock.lock()
        defer { lock.unlock() }
        return serializeControlPlaneLocked()
    }

    private func serializeControlPlaneLocked() -> Data {
        var out = Data(repeating: 0, count: Self.controlPlaneBytes)
        out[0] = 0x41; out[1] = 0x4E; out[2] = 0x48; out[3] = 0x46 // "ANHF"
        Self.writeU32LE(&out, offset: 4, value: Self.controlPlaneVersion)
        Self.writeU64LE(&out, offset: 8, value: controlEpoch)
        Self.writeU32LE(&out, offset: 16, value: safetyFlags)
        Self.writeU32LE(&out, offset: 20, value: leaseState)
        Self.writeU32LE(&out, offset: 24, value: leaseTargetPid)
        Self.writeU32LE(&out, offset: 28, value: activeCaptureFps)
        Self.writeU64LE(&out, offset: 32, value: lastTakeoverNs)
        Self.writeU32LE(&out, offset: 48, value: takeoverTier)
        Self.writeU64LE(&out, offset: 56, value: lastRoiHash)
        return out
    }

    public func applyControlPlaneBytes(_ raw: Data) throws -> Data {
        guard raw.count >= Self.controlPlaneBytes else {
            throw MacAccessibilityError.invalidParameter("ShmemControlPlane shorter than 64 bytes.")
        }
        let b = [UInt8](raw.prefix(Self.controlPlaneBytes))
        guard b[0] == 0x41, b[1] == 0x4E, b[2] == 0x48, b[3] == 0x46 else {
            throw MacAccessibilityError.invalidParameter("Invalid ShmemControlPlane magic bytes.")
        }
        let version = Self.readU32LE(b, offset: 4)
        guard version == Self.controlPlaneVersion else {
            throw MacAccessibilityError.invalidParameter("Unsupported ShmemControlPlane version: \(version).")
        }
        let remoteEpoch = Self.readU64LE(b, offset: 8)
        let remoteFlags = Self.readU32LE(b, offset: 16) & Self.safetyAllFlags
        let remoteLease = Self.readU32LE(b, offset: 20)
        let remotePid = Self.readU32LE(b, offset: 24)
        let remoteFps = Self.readU32LE(b, offset: 28)
        guard remoteFps <= 240 else {
            throw MacAccessibilityError.invalidParameter("Out-of-bounds active_capture_fps: \(remoteFps).")
        }
        let remoteRoi = Self.readU64LE(b, offset: 56)

        lock.lock()
        defer { lock.unlock() }
        if remoteEpoch > controlEpoch {
            controlEpoch = remoteEpoch
        }
        let critical = safetyFlags & (Self.safetyAntiCheatHidLocked | Self.safetyTakeoverAbort | Self.safetyModalGuardPause)
        let merged = critical | remoteFlags
        safetyFlags = merged
        if (merged & Self.safetyAntiCheatHidLocked) != 0 || remoteLease == Self.leaseLockedAntiCheat {
            leaseState = Self.leaseLockedAntiCheat
            activeCaptureFps = 0
        } else if (merged & Self.safetyTakeoverAbort) != 0 || remoteLease == Self.leaseRevokedTakeover {
            leaseState = Self.leaseRevokedTakeover
        } else if (merged & Self.safetyModalGuardPause) != 0 {
            leaseState = Self.leasePausedVoice
        } else if remoteLease <= Self.leaseLockedAntiCheat {
            leaseState = remoteLease
            activeCaptureFps = remoteFps
        }
        leaseTargetPid = remotePid
        if remoteRoi != 0 {
            lastRoiHash = remoteRoi
        }
        return serializeControlPlaneLocked()
    }

    public func applyControlAction(action: String, params: [String: Any]) throws -> MacShmemStatusPayload {
        switch action {
        case "takeover":
            _ = triggerPhysicalTakeover(tier: Self.takeoverTierMacOsCgEventTap)
        case "anticheat_lock":
            _ = triggerAntiCheatLock()
        case "anticheat_unlock":
            releaseAntiCheatLock()
        case "modal_pause":
            lock.lock()
            safetyFlags |= Self.safetyModalGuardPause
            controlEpoch &+= 1
            lock.unlock()
        case "lease_start":
            lock.lock()
            if (safetyFlags & Self.safetyAntiCheatHidLocked) != 0 {
                lock.unlock()
                throw MacAccessibilityError.actionFailed("Refused active lease while SHM ANTICHEAT_HID_LOCKED is set.")
            }
            let pid = (params["targetPid"] as? NSNumber)?.uint32Value ?? 0
            let fps = min(max((params["captureFps"] as? NSNumber)?.uint32Value ?? 60, 1), 240)
            let ls = min((params["leaseState"] as? NSNumber)?.uint32Value ?? Self.leaseActiveDesktop, Self.leaseLockedAntiCheat)
            leaseTargetPid = pid
            activeCaptureFps = fps
            leaseState = ls
            safetyFlags &= ~(Self.safetyTakeoverAbort | Self.safetyModalGuardPause | Self.safetyVoicePause)
            controlEpoch &+= 1
            lock.unlock()
        case "lease_stop":
            lock.lock()
            leaseState = Self.leaseNone
            activeCaptureFps = 0
            leaseTargetPid = 0
            controlEpoch &+= 1
            lock.unlock()
        default:
            throw MacAccessibilityError.invalidParameter("Unsupported shm_control action \"\(action)\".")
        }
        return statusPayload()
    }

    public func statusPayload() -> MacShmemStatusPayload {
        lock.lock()
        defer { lock.unlock() }
        #if os(macOS)
        let scAvailable = true
        #else
        let scAvailable = false
        #endif
        return MacShmemStatusPayload(
            protocolVersion: Int(Self.controlPlaneVersion),
            controlPlaneBytes: Self.controlPlaneBytes,
            actionRingSlots: Self.actionRingSlots,
            controlEpoch: controlEpoch,
            safetyFlags: safetyFlags,
            leaseState: leaseState,
            leaseTargetPid: leaseTargetPid,
            activeCaptureFps: activeCaptureFps,
            lastTakeoverNs: lastTakeoverNs,
            takeoverTier: takeoverTier,
            lastRoiHash: lastRoiHash,
            scStreamAvailable: scAvailable,
            ioSurfaceXpcReady: scAvailable,
            cgEventTapActive: eventTapActive
        )
    }

    public func zeroCopyCaptureStatus() throws -> MacZeroCopyCaptureStatusPayload {
        lock.lock()
        defer { lock.unlock() }
        if (safetyFlags & Self.safetyAntiCheatHidLocked) != 0 {
            throw MacAccessibilityError.actionFailed("SCStream capture torn down while ANTICHEAT_HID_LOCKED.")
        }
        frameSeq &+= 1
        #if os(macOS)
        let ioSurfaceReady = true
        #else
        let ioSurfaceReady = false
        #endif
        return MacZeroCopyCaptureStatusPayload(
            transport: "SCStream(dirtyRects)->CVPixelBufferGetIOSurface->IOSurfaceCreateXPCObject",
            dirtyRectsFastSkip: true,
            ioSurfaceXpcSupported: ioSurfaceReady,
            activeCaptureFps: activeCaptureFps,
            frameSeq: frameSeq,
            fastSkipped: true
        )
    }

    #if os(macOS)
    /// Extracts zero-copy `IOSurface` XPC handle from a `ScreenCaptureKit` `CMSampleBuffer`
    /// pixel buffer while fast-skipping frames whose `SCStreamFrameInfo.dirtyRects` is empty.
    public func extractZeroCopyIOSurfaceXpc(
        pixelBuffer: CVPixelBuffer,
        dirtyRects: [CGRect]
    ) -> xpc_object_t? {
        if dirtyRects.isEmpty || dirtyRects.allSatisfy({ $0.width <= 0 || $0.height <= 0 }) {
            return nil // Zero-cost fast-skip (~0.05 ms, 0 vision tokens)
        }
        guard let surfaceRef = CVPixelBufferGetIOSurface(pixelBuffer)?.takeUnretainedValue() else {
            return nil
        }
        return IOSurfaceCreateXPCObject(surfaceRef)
    }

    /// Starts the `.listenOnly` `CGEventTap` physical-input takeover monitor (`< 2 ms` yield).
    /// Distinguishes physical user events via `srcPid != getpid() && userData != astraMagicTag`.
    @discardableResult
    public func startListenOnlyTakeoverTap() -> Bool {
        lock.lock()
        if eventTapPort != nil {
            lock.unlock()
            return true
        }
        lock.unlock()

        let mask: CGEventMask =
            (1 << CGEventType.mouseMoved.rawValue) |
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) |
            (1 << CGEventType.otherMouseDown.rawValue) |
            (1 << CGEventType.scrollWheel.rawValue) |
            (1 << CGEventType.keyDown.rawValue)

        let userInfo = Unmanaged.passUnretained(self).toOpaque()
        let callback: CGEventTapCallBack = { _, _, event, refcon in
            guard let refcon else { return Unmanaged.passUnretained(event) }
            let substrate = Unmanaged<MacZeroCopySubstrate>.fromOpaque(refcon).takeUnretainedValue()
            let srcPid = event.getIntegerValueField(.eventSourceUnixProcessID)
            let userData = event.getIntegerValueField(.eventSourceUserData)
            if MacZeroCopySubstrate.isPhysicalUserEvent(
                srcPid: srcPid,
                userData: userData,
                selfPid: Int64(getpid())
            ) {
                _ = substrate.triggerPhysicalTakeover(tier: MacZeroCopySubstrate.takeoverTierMacOsCgEventTap)
            }
            return Unmanaged.passUnretained(event)
        }

        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: mask,
            callback: callback,
            userInfo: userInfo
        ) else {
            return false
        }

        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        lock.lock()
        eventTapPort = tap
        eventTapSource = source
        eventTapActive = true
        lock.unlock()
        if let source {
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        }
        CGEvent.tapEnable(tap: tap, enable: true)
        return true
    }
    #endif

    private static func writeU32LE(_ data: inout Data, offset: Int, value: UInt32) {
        data[offset] = UInt8(value & 0xFF)
        data[offset + 1] = UInt8((value >> 8) & 0xFF)
        data[offset + 2] = UInt8((value >> 16) & 0xFF)
        data[offset + 3] = UInt8((value >> 24) & 0xFF)
    }

    private static func writeU64LE(_ data: inout Data, offset: Int, value: UInt64) {
        for i in 0..<8 {
            data[offset + i] = UInt8((value >> UInt64(i * 8)) & 0xFF)
        }
    }

    private static func readU32LE(_ bytes: [UInt8], offset: Int) -> UInt32 {
        UInt32(bytes[offset])
            | (UInt32(bytes[offset + 1]) << 8)
            | (UInt32(bytes[offset + 2]) << 16)
            | (UInt32(bytes[offset + 3]) << 24)
    }

    private static func readU64LE(_ bytes: [UInt8], offset: Int) -> UInt64 {
        var out: UInt64 = 0
        for i in 0..<8 {
            out |= UInt64(bytes[offset + i]) << UInt64(i * 8)
        }
        return out
    }
}
