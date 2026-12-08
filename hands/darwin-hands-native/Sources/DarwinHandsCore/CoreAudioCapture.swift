import Dispatch
import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif
#if os(macOS)
#if canImport(CoreAudio)
import CoreAudio
#endif
#if canImport(AudioToolbox)
import AudioToolbox
#endif
#if canImport(AVFoundation)
import AVFoundation
#endif
#endif

// MARK: - Capture Configuration & Validation (Pure Swift, Cross-Platform Testable)

public enum AudioCaptureSource: String, Codable, Sendable, Equatable {
    case mic = "mic"
    case system = "system"
}

public enum AudioCaptureFormat: String, Codable, Sendable, Equatable {
    case s16le = "s16le"
    case f32le = "f32le"
}

public enum AudioPermissionState: String, Codable, Sendable, Equatable {
    case authorized = "authorized"
    case denied = "denied"
    case restricted = "restricted"
    case notDetermined = "not_determined"
    case requiresRuntimeProbe = "requires_runtime_probe"
    case unsupported = "unsupported"
}

public enum AudioCaptureValidationError: Error, Sendable, Equatable, CustomStringConvertible {
    case invalidSampleRate(Int)
    case invalidChannels(Int)
    case invalidSource(String)
    case invalidFormat(String)
    case invalidPid(String)
    case missingFlagValue(String)
    case unknownArgument(String)

    public var description: String {
        switch self {
        case .invalidSampleRate(let rate):
            return "Invalid sample rate \(rate): must be between \(AudioCaptureConfig.minSampleRateHz) and \(AudioCaptureConfig.maxSampleRateHz) Hz."
        case .invalidChannels(let ch):
            return "Invalid channel count \(ch): must be between \(AudioCaptureConfig.minChannels) and \(AudioCaptureConfig.maxChannels)."
        case .invalidSource(let src):
            return "Invalid audio capture source \"\(src)\": expected \"mic\" or \"system\"."
        case .invalidFormat(let fmt):
            return "Invalid PCM format \"\(fmt)\": expected \"s16le\" or \"f32le\"."
        case .invalidPid(let raw):
            return "Invalid PID \"\(raw)\": expected a positive integer process ID."
        case .missingFlagValue(let flag):
            return "Missing value for argument \"\(flag)\"."
        case .unknownArgument(let arg):
            return "Unknown capture-audio argument: \"\(arg)\"."
        }
    }
}

public struct AudioCaptureConfig: Codable, Sendable, Equatable {
    public static let minSampleRateHz: Int = 8_000
    public static let maxSampleRateHz: Int = 48_000
    public static let defaultSampleRateHz: Int = 16_000
    public static let minChannels: Int = 1
    public static let maxChannels: Int = 2
    public static let defaultChannels: Int = 1

    public let sampleRateHz: Int
    public let channels: Int
    public let source: AudioCaptureSource
    public let format: AudioCaptureFormat
    public let excludeSelfPid: Bool
    public let excludePids: [Int]

    public init(
        sampleRateHz: Int = AudioCaptureConfig.defaultSampleRateHz,
        channels: Int = AudioCaptureConfig.defaultChannels,
        source: AudioCaptureSource = .mic,
        format: AudioCaptureFormat = .s16le,
        excludeSelfPid: Bool = true,
        excludePids: [Int] = []
    ) throws {
        guard sampleRateHz >= Self.minSampleRateHz && sampleRateHz <= Self.maxSampleRateHz else {
            throw AudioCaptureValidationError.invalidSampleRate(sampleRateHz)
        }
        guard channels >= Self.minChannels && channels <= Self.maxChannels else {
            throw AudioCaptureValidationError.invalidChannels(channels)
        }
        let normalizedPids = try Self.normalizeExcludePids(excludePids)
        self.sampleRateHz = sampleRateHz
        self.channels = channels
        self.source = source
        self.format = format
        self.excludeSelfPid = excludeSelfPid
        self.excludePids = normalizedPids
    }

    /// Validates and deduplicates excluded PIDs while preserving first-seen order.
    public static func normalizeExcludePids(_ pids: [Int]) throws -> [Int] {
        var seen = Set<Int>()
        var normalized: [Int] = []
        normalized.reserveCapacity(pids.count)
        for pid in pids {
            guard pid > 0 && pid <= Int(Int32.max) else {
                throw AudioCaptureValidationError.invalidPid("\(pid)")
            }
            if seen.insert(pid).inserted {
                normalized.append(pid)
            }
        }
        return normalized
    }

    /// Returns the deduplicated list of process IDs to exclude from the CoreAudio Process Tap,
    /// combining `selfPid` (when `excludeSelfPid` is true) with any explicit `--exclude-pid` values.
    public func effectiveExcludedPids(selfPid: Int) -> [Int] {
        var seen = Set<Int>()
        var combined: [Int] = []
        if excludeSelfPid && selfPid > 0 && selfPid <= Int(Int32.max) {
            seen.insert(selfPid)
            combined.append(selfPid)
        }
        for pid in excludePids where pid > 0 && pid <= Int(Int32.max) {
            if seen.insert(pid).inserted {
                combined.append(pid)
            }
        }
        return combined
    }

    public var bytesPerSample: Int {
        switch format {
        case .s16le: return 2
        case .f32le: return 4
        }
    }

    public var bytesPerFrame: Int {
        bytesPerSample * channels
    }

    /// Parses and strictly validates CLI arguments for `darwin-hands capture-audio`.
    /// Accepted flags: `--rate <8000..48000>`, `--channels <1..2>`, `--source <mic|system>`,
    /// `--format <s16le|f32le>`, repeatable `--exclude-pid <pid>`.
    public static func parseCLIArgs(_ args: [String]) throws -> AudioCaptureConfig {
        var sampleRateHz = defaultSampleRateHz
        var channels = defaultChannels
        var source: AudioCaptureSource = .mic
        var format: AudioCaptureFormat = .s16le
        var excludePids: [Int] = []

        var idx = 0
        while idx < args.count {
            let raw = args[idx]
            let flag: String
            let inlineValue: String?
            if let eqIdx = raw.firstIndex(of: "=") {
                flag = String(raw[..<eqIdx])
                inlineValue = String(raw[raw.index(after: eqIdx)...])
            } else {
                flag = raw
                inlineValue = nil
            }

            func nextValue() throws -> String {
                if let inlineValue {
                    if inlineValue.isEmpty {
                        throw AudioCaptureValidationError.missingFlagValue(flag)
                    }
                    idx += 1
                    return inlineValue
                }
                guard idx + 1 < args.count else {
                    throw AudioCaptureValidationError.missingFlagValue(flag)
                }
                let value = args[idx + 1]
                idx += 2
                return value
            }

            switch flag {
            case "--rate":
                let val = try nextValue()
                guard let parsed = Int(val) else {
                    throw AudioCaptureValidationError.invalidSampleRate(-1)
                }
                guard parsed >= minSampleRateHz && parsed <= maxSampleRateHz else {
                    throw AudioCaptureValidationError.invalidSampleRate(parsed)
                }
                sampleRateHz = parsed
            case "--channels":
                let val = try nextValue()
                guard let parsed = Int(val) else {
                    throw AudioCaptureValidationError.invalidChannels(-1)
                }
                guard parsed >= minChannels && parsed <= maxChannels else {
                    throw AudioCaptureValidationError.invalidChannels(parsed)
                }
                channels = parsed
            case "--source":
                let val = try nextValue().trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard let parsed = AudioCaptureSource(rawValue: val) else {
                    throw AudioCaptureValidationError.invalidSource(val)
                }
                source = parsed
            case "--format":
                let val = try nextValue().trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                guard let parsed = AudioCaptureFormat(rawValue: val) else {
                    throw AudioCaptureValidationError.invalidFormat(val)
                }
                format = parsed
            case "--exclude-pid":
                let val = try nextValue().trimmingCharacters(in: .whitespacesAndNewlines)
                guard let parsed = Int(val), parsed > 0, parsed <= Int(Int32.max) else {
                    throw AudioCaptureValidationError.invalidPid(val)
                }
                excludePids.append(parsed)
            default:
                throw AudioCaptureValidationError.unknownArgument(raw)
            }
        }

        return try AudioCaptureConfig(
            sampleRateHz: sampleRateHz,
            channels: channels,
            source: source,
            format: format,
            excludeSelfPid: source == .system,
            excludePids: excludePids
        )
    }
}

// MARK: - Sequoia CoreAudio Tap Format Publication Race Retry/Backoff (Pure Swift, Cross-Platform Testable)

public struct TapFormatRetryResult<T: Sendable>: Sendable {
    public let value: T?
    public let attempts: Int
    public let lastStatus: Int32
    public let sleptMs: [UInt32]

    public init(value: T?, attempts: Int, lastStatus: Int32, sleptMs: [UInt32]) {
        self.value = value
        self.attempts = attempts
        self.lastStatus = lastStatus
        self.sleptMs = sleptMs
    }
}

public enum TapFormatRetryHelper {
    public static let defaultMaxAttempts: Int = 5
    public static let minBackoffMs: UInt32 = 20
    public static let maxBackoffMs: UInt32 = 200
    /// FourCharCode `'!obj'` (`kAudioHardwareBadObjectError` = 560947818).
    public static let badObjectErrorStatus: Int32 = 0x216F_626A

    /// Exponential backoff schedule clamped into `[20..200]` ms:
    /// retry 0 -> 20 ms, retry 1 -> 40 ms, retry 2 -> 80 ms, retry 3 -> 160 ms, retry 4+ -> 200 ms.
    public static func backoffDelayMs(forRetryIndex retryIndex: Int) -> UInt32 {
        guard retryIndex >= 0 else { return minBackoffMs }
        let shift = min(retryIndex, 4)
        let raw = minBackoffMs << shift
        return min(maxBackoffMs, max(minBackoffMs, raw))
    }

    /// Executes `operation` with up to `maxAttempts` (default 5) exponential-backoff retries
    /// (`20..200 ms`) when it fails with a retryable status such as macOS Sequoia's transient
    /// `kAudioHardwareBadObjectError` during `coreaudiod` tap publication.
    public static func retryWithBackoff<T: Sendable>(
        maxAttempts: Int = defaultMaxAttempts,
        retryableStatuses: Set<Int32> = [badObjectErrorStatus],
        sleepMs: (UInt32) -> Void = { ms in
            Thread.sleep(forTimeInterval: Double(ms) / 1000.0)
        },
        operation: () -> (value: T?, status: Int32)
    ) -> TapFormatRetryResult<T> {
        let boundedAttempts = max(1, maxAttempts)
        var slept: [UInt32] = []
        var lastStatus: Int32 = 0

        for attempt in 0..<boundedAttempts {
            let outcome = operation()
            lastStatus = outcome.status
            if outcome.status == 0, let val = outcome.value {
                return TapFormatRetryResult(
                    value: val,
                    attempts: attempt + 1,
                    lastStatus: 0,
                    sleptMs: slept
                )
            }
            let isLast = (attempt + 1) >= boundedAttempts
            if isLast || !retryableStatuses.contains(outcome.status) {
                return TapFormatRetryResult(
                    value: nil,
                    attempts: attempt + 1,
                    lastStatus: outcome.status,
                    sleptMs: slept
                )
            }
            let delay = backoffDelayMs(forRetryIndex: attempt)
            slept.append(delay)
            sleepMs(delay)
        }

        return TapFormatRetryResult(
            value: nil,
            attempts: boundedAttempts,
            lastStatus: lastStatus,
            sleptMs: slept
        )
    }
}

// MARK: - Process Tap Aggregate Configuration & Capabilities Models

public struct ProcessTapAggregateConfig: Codable, Sendable, Equatable {
    public let tapUUID: String
    public let aggregateDeviceUID: String
    public let aggregateDeviceName: String
    public let isPrivate: Bool
    public let isExclusive: Bool
    public let muteBehavior: String
    public let driftCompensation: Bool
    public let tapAutoStart: Bool
    public let excludedProcessCount: Int
    public let channels: Int

    public init(
        tapUUID: String,
        aggregateDeviceUID: String,
        aggregateDeviceName: String,
        isPrivate: Bool,
        isExclusive: Bool,
        muteBehavior: String,
        driftCompensation: Bool,
        tapAutoStart: Bool,
        excludedProcessCount: Int,
        channels: Int
    ) {
        self.tapUUID = tapUUID
        self.aggregateDeviceUID = aggregateDeviceUID
        self.aggregateDeviceName = aggregateDeviceName
        self.isPrivate = isPrivate
        self.isExclusive = isExclusive
        self.muteBehavior = muteBehavior
        self.driftCompensation = driftCompensation
        self.tapAutoStart = tapAutoStart
        self.excludedProcessCount = excludedProcessCount
        self.channels = channels
    }

    public static func build(
        channels: Int = AudioCaptureConfig.defaultChannels,
        tapUUID: UUID = UUID(),
        aggregateUUID: UUID = UUID(),
        excludedProcessCount: Int = 0
    ) -> ProcessTapAggregateConfig {
        let clampedChannels = min(AudioCaptureConfig.maxChannels, max(AudioCaptureConfig.minChannels, channels))
        return ProcessTapAggregateConfig(
            tapUUID: tapUUID.uuidString,
            aggregateDeviceUID: "app.astranavi.darwin-hands.tap-aggregate.\(aggregateUUID.uuidString)",
            aggregateDeviceName: "AstraNavi Process Tap Aggregate",
            isPrivate: true,
            isExclusive: true,
            muteBehavior: "unmuted",
            driftCompensation: true,
            tapAutoStart: true,
            excludedProcessCount: max(0, excludedProcessCount),
            channels: clampedChannels
        )
    }

    #if os(macOS) && canImport(CoreAudio)
    @available(macOS 14.2, *)
    public func toCoreAudioDictionary() -> [String: Any] {
        let subTapEntry: [String: Any] = [
            kAudioSubTapUIDKey: tapUUID,
            kAudioSubTapDriftCompensationKey: driftCompensation,
        ]
        return [
            kAudioAggregateDeviceNameKey: aggregateDeviceName,
            kAudioAggregateDeviceUIDKey: aggregateDeviceUID,
            kAudioAggregateDeviceIsPrivateKey: isPrivate,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceSubDeviceListKey: [[String: Any]](),
            kAudioAggregateDeviceTapListKey: [subTapEntry],
            kAudioAggregateDeviceTapAutoStartKey: tapAutoStart,
        ]
    }
    #endif
}

public struct AudioDeviceDescriptor: Codable, Sendable, Equatable {
    public let id: UInt32
    public let name: String
    public let uid: String?
    public let inputChannels: Int
    public let outputChannels: Int
    public let nominalSampleRateHz: Double?

    public init(
        id: UInt32,
        name: String,
        uid: String?,
        inputChannels: Int,
        outputChannels: Int,
        nominalSampleRateHz: Double?
    ) {
        self.id = id
        self.name = name
        self.uid = uid
        self.inputChannels = inputChannels
        self.outputChannels = outputChannels
        self.nominalSampleRateHz = nominalSampleRateHz
    }
}

public struct ProcessTapCapabilityStatus: Codable, Sendable, Equatable {
    public let available: Bool
    public let minMacOSVersion: String
    public let currentOSVersion: String
    public let api: String
    public let aggregateDeviceWiringReady: Bool
    public let permissionState: AudioPermissionState
    public let detail: String

    public init(
        available: Bool,
        minMacOSVersion: String,
        currentOSVersion: String,
        api: String,
        aggregateDeviceWiringReady: Bool,
        permissionState: AudioPermissionState,
        detail: String
    ) {
        self.available = available
        self.minMacOSVersion = minMacOSVersion
        self.currentOSVersion = currentOSVersion
        self.api = api
        self.aggregateDeviceWiringReady = aggregateDeviceWiringReady
        self.permissionState = permissionState
        self.detail = detail
    }
}

public struct AudioCaptureCapabilitiesPayload: Codable, Sendable, Equatable {
    public let platform: String
    public let backend: String
    public let audioQueueInputAvailable: Bool
    public let processTap: ProcessTapCapabilityStatus
    public let microphonePermission: AudioPermissionState
    public let systemAudioPermission: AudioPermissionState
    public let defaultInputDevice: AudioDeviceDescriptor?
    public let defaultOutputDevice: AudioDeviceDescriptor?
    public let supportedSampleRateRange: [Int]
    public let supportedChannelsRange: [Int]
    public let supportedSources: [String]
    public let supportedFormats: [String]

    public init(
        platform: String,
        backend: String,
        audioQueueInputAvailable: Bool,
        processTap: ProcessTapCapabilityStatus,
        microphonePermission: AudioPermissionState,
        systemAudioPermission: AudioPermissionState,
        defaultInputDevice: AudioDeviceDescriptor?,
        defaultOutputDevice: AudioDeviceDescriptor?,
        supportedSampleRateRange: [Int],
        supportedChannelsRange: [Int],
        supportedSources: [String],
        supportedFormats: [String]
    ) {
        self.platform = platform
        self.backend = backend
        self.audioQueueInputAvailable = audioQueueInputAvailable
        self.processTap = processTap
        self.microphonePermission = microphonePermission
        self.systemAudioPermission = systemAudioPermission
        self.defaultInputDevice = defaultInputDevice
        self.defaultOutputDevice = defaultOutputDevice
        self.supportedSampleRateRange = supportedSampleRateRange
        self.supportedChannelsRange = supportedChannelsRange
        self.supportedSources = supportedSources
        self.supportedFormats = supportedFormats
    }
}

// MARK: - Pure Swift PCM DSP & JSON Serialization Helpers

public enum AudioPcmConverter {
    /// Clamps a Float32 sample into `[-1.0, 1.0]`, replacing NaN/Inf with `0.0`.
    public static func clampUnitSample(_ sample: Float) -> Float {
        guard sample.isFinite else { return 0.0 }
        if sample >= 1.0 { return 1.0 }
        if sample <= -1.0 { return -1.0 }
        return sample
    }

    /// Converts a Float32 sample in `[-1.0, 1.0]` to signed 16-bit PCM with symmetric clamping.
    public static func float32ToInt16Sample(_ sample: Float) -> Int16 {
        let clamped = clampUnitSample(sample)
        if clamped <= -1.0 { return Int16.min }
        if clamped >= 1.0 { return Int16.max }
        let scaled = (clamped * 32_767.0).rounded()
        if scaled >= Float(Int16.max) { return Int16.max }
        if scaled <= Float(Int16.min) { return Int16.min }
        return Int16(scaled)
    }

    /// Packs Float32 samples into signed 16-bit little-endian PCM bytes (`s16le`).
    public static func float32ToS16LE(_ samples: [Float]) -> Data {
        var out = Data(capacity: samples.count * 2)
        for sample in samples {
            let pcm16 = float32ToInt16Sample(sample)
            let le = UInt16(bitPattern: pcm16).littleEndian
            out.append(UInt8(truncatingIfNeeded: le))
            out.append(UInt8(truncatingIfNeeded: le >> 8))
        }
        return out
    }

    /// Packs Float32 samples into clamped 32-bit little-endian IEEE float PCM bytes (`f32le`).
    public static func float32ToF32LE(_ samples: [Float]) -> Data {
        var out = Data(capacity: samples.count * 4)
        for sample in samples {
            let bits = clampUnitSample(sample).bitPattern.littleEndian
            out.append(UInt8(truncatingIfNeeded: bits))
            out.append(UInt8(truncatingIfNeeded: bits >> 8))
            out.append(UInt8(truncatingIfNeeded: bits >> 16))
            out.append(UInt8(truncatingIfNeeded: bits >> 24))
        }
        return out
    }

    /// Downmixes interleaved multi-channel Float32 samples to mono by averaging all channels per frame.
    public static func downmixInterleavedToMono(_ samples: [Float], inputChannels: Int) -> [Float] {
        guard inputChannels > 0, !samples.isEmpty else { return [] }
        if inputChannels == 1 {
            return samples.map { clampUnitSample($0) }
        }
        let frameCount = samples.count / inputChannels
        guard frameCount > 0 else { return [] }
        var mono = [Float]()
        mono.reserveCapacity(frameCount)
        let invChannels = 1.0 / Float(inputChannels)
        for frame in 0..<frameCount {
            let base = frame * inputChannels
            var sum: Float = 0.0
            for ch in 0..<inputChannels {
                let s = samples[base + ch]
                if s.isFinite {
                    sum += s
                }
            }
            mono.append(clampUnitSample(sum * invChannels))
        }
        return mono
    }

    /// Downmixes non-interleaved channel buffers to mono by averaging channels at each frame index.
    public static func downmixNonInterleavedToMono(_ channelBuffers: [[Float]]) -> [Float] {
        guard let first = channelBuffers.first, !first.isEmpty else { return [] }
        let frameCount = channelBuffers.map(\.count).min() ?? 0
        guard frameCount > 0 else { return [] }
        let chCount = channelBuffers.count
        if chCount == 1 {
            return first.prefix(frameCount).map { clampUnitSample($0) }
        }
        var mono = [Float]()
        mono.reserveCapacity(frameCount)
        let inv = 1.0 / Float(chCount)
        for i in 0..<frameCount {
            var sum: Float = 0.0
            for ch in 0..<chCount {
                let s = channelBuffers[ch][i]
                if s.isFinite {
                    sum += s
                }
            }
            mono.append(clampUnitSample(sum * inv))
        }
        return mono
    }

    /// Interleaves non-interleaved channel buffers into a single interleaved array.
    public static func interleaveChannels(_ channelBuffers: [[Float]]) -> [Float] {
        let chCount = channelBuffers.count
        guard chCount > 0 else { return [] }
        let frameCount = channelBuffers.map(\.count).min() ?? 0
        guard frameCount > 0 else { return [] }
        var interleaved = [Float]()
        interleaved.reserveCapacity(frameCount * chCount)
        for frame in 0..<frameCount {
            for ch in 0..<chCount {
                interleaved.append(clampUnitSample(channelBuffers[ch][frame]))
            }
        }
        return interleaved
    }

    /// Converts interleaved Float32 audio between channel counts (`1` or `2`).
    public static func convertChannelsInterleaved(
        _ samples: [Float],
        fromChannels: Int,
        toChannels: Int
    ) -> [Float] {
        guard fromChannels > 0, toChannels > 0, !samples.isEmpty else { return [] }
        if fromChannels == toChannels {
            return samples.map { clampUnitSample($0) }
        }
        if toChannels == 1 {
            return downmixInterleavedToMono(samples, inputChannels: fromChannels)
        }
        let frameCount = samples.count / fromChannels
        guard frameCount > 0 else { return [] }
        var out = [Float]()
        out.reserveCapacity(frameCount * toChannels)
        if fromChannels == 1 {
            for frame in 0..<frameCount {
                let s = clampUnitSample(samples[frame])
                for _ in 0..<toChannels {
                    out.append(s)
                }
            }
            return out
        }
        for frame in 0..<frameCount {
            let base = frame * fromChannels
            for ch in 0..<toChannels {
                let srcIdx = base + min(ch, fromChannels - 1)
                out.append(clampUnitSample(samples[srcIdx]))
            }
        }
        return out
    }

    /// Linearly resamples interleaved Float32 PCM when source sample rate differs from target rate.
    public static func resampleLinear(
        _ samples: [Float],
        channels: Int,
        fromRate: Double,
        toRate: Double
    ) -> [Float] {
        guard channels > 0, fromRate > 0, toRate > 0, !samples.isEmpty else { return [] }
        let inputFrames = samples.count / channels
        guard inputFrames > 0 else { return [] }
        if abs(fromRate - toRate) < 0.5 {
            return samples
        }
        let ratio = fromRate / toRate
        let outputFrames = max(1, Int((Double(inputFrames) / ratio).rounded(.down)))
        var out = [Float]()
        out.reserveCapacity(outputFrames * channels)
        for outIdx in 0..<outputFrames {
            let srcPos = Double(outIdx) * ratio
            let idx0 = min(inputFrames - 1, Int(srcPos))
            let idx1 = min(inputFrames - 1, idx0 + 1)
            let frac = Float(srcPos - Double(idx0))
            let base0 = idx0 * channels
            let base1 = idx1 * channels
            for ch in 0..<channels {
                let s0 = clampUnitSample(samples[base0 + ch])
                let s1 = clampUnitSample(samples[base1 + ch])
                out.append(clampUnitSample(s0 + (s1 - s0) * frac))
            }
        }
        return out
    }

    /// Full Float32 conversion pipeline: channel adaptation -> linear resample -> s16le/f32le packing.
    public static func convertFloatBufferToOutputPcm(
        samples: [Float],
        inputChannels: Int,
        inputSampleRate: Double,
        config: AudioCaptureConfig
    ) -> Data {
        let chAdapted = convertChannelsInterleaved(
            samples,
            fromChannels: max(1, inputChannels),
            toChannels: config.channels
        )
        let resampled = resampleLinear(
            chAdapted,
            channels: config.channels,
            fromRate: inputSampleRate > 0 ? inputSampleRate : Double(config.sampleRateHz),
            toRate: Double(config.sampleRateHz)
        )
        switch config.format {
        case .s16le:
            return float32ToS16LE(resampled)
        case .f32le:
            return float32ToF32LE(resampled)
        }
    }

    /// Encodes a Codable value to UTF-8 JSON without escaping forward slashes (`d7c411e` invariant).
    public static func encodeJsonWithoutEscapedSlashes<T: Encodable>(_ value: T) throws -> Data {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.withoutEscapingSlashes, .sortedKeys]
        return try encoder.encode(value)
    }
}

// MARK: - POSIX FD Helpers

private func writeStderrMessage(_ message: String) {
    let data = Data((message.hasSuffix("\n") ? message : message + "\n").utf8)
    _ = writeAllBytesToFd(STDERR_FILENO, data: data)
}

private func writeAllBytesToFd(_ fd: Int32, data: Data) -> Bool {
    guard !data.isEmpty else { return true }
    var offset = 0
    let total = data.count
    while offset < total {
        let written: Int = data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return -1 }
            #if canImport(Darwin)
            return Darwin.write(fd, base.advanced(by: offset), total - offset)
            #else
            return Glibc.write(fd, base.advanced(by: offset), total - offset)
            #endif
        }
        if written < 0 {
            if errno == EINTR { continue }
            return false
        }
        if written == 0 {
            return false
        }
        offset += written
    }
    return true
}

// MARK: - macOS CoreAudio / AudioToolbox Capture Engine

#if os(macOS) && canImport(AudioToolbox)
private func makeLinearPcmAsbd(for config: AudioCaptureConfig) -> AudioStreamBasicDescription {
    let bitsPerChannel: UInt32
    let formatFlags: AudioFormatFlags
    switch config.format {
    case .s16le:
        bitsPerChannel = 16
        formatFlags = kLinearPCMFormatFlagIsSignedInteger | kLinearPCMFormatFlagIsPacked
    case .f32le:
        bitsPerChannel = 32
        formatFlags = kLinearPCMFormatFlagIsFloat | kLinearPCMFormatFlagIsPacked
    }
    let channelsPerFrame = UInt32(config.channels)
    let bytesPerFrame = (bitsPerChannel / 8) * channelsPerFrame
    return AudioStreamBasicDescription(
        mSampleRate: Float64(config.sampleRateHz),
        mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: formatFlags,
        mBytesPerPacket: bytesPerFrame,
        mFramesPerPacket: 1,
        mBytesPerFrame: bytesPerFrame,
        mChannelsPerFrame: channelsPerFrame,
        mBitsPerChannel: bitsPerChannel,
        mReserved: 0
    )
}

private func darwinAudioQueueInputCallback(
    inUserData: UnsafeMutableRawPointer?,
    inAQ: AudioQueueRef,
    inBuffer: AudioQueueBufferRef,
    inStartTime: UnsafePointer<AudioTimeStamp>,
    inNumberPacketDescriptions: UInt32,
    inPacketDescs: UnsafePointer<AudioStreamPacketDescription>?
) {
    guard let inUserData else { return }
    let session = Unmanaged<AudioQueueMicCaptureSession>.fromOpaque(inUserData).takeUnretainedValue()
    session.handleInputBuffer(queue: inAQ, buffer: inBuffer)
}

private final class AudioQueueMicCaptureSession: @unchecked Sendable {
    private let config: AudioCaptureConfig
    private let outputFd: Int32
    private let stopSemaphore: DispatchSemaphore
    private let lock = NSLock()
    private var audioQueue: AudioQueueRef?
    private var stopped = false

    init(config: AudioCaptureConfig, outputFd: Int32, stopSemaphore: DispatchSemaphore) {
        self.config = config
        self.outputFd = outputFd
        self.stopSemaphore = stopSemaphore
    }

    deinit {
        stop()
    }

    func start() -> OSStatus {
        var format = makeLinearPcmAsbd(for: config)
        var queue: AudioQueueRef?
        let userData = Unmanaged.passUnretained(self).toOpaque()
        let createStatus = AudioQueueNewInput(
            &format,
            darwinAudioQueueInputCallback,
            userData,
            nil,
            nil,
            0,
            &queue
        )
        guard createStatus == noErr, let createdQueue = queue else {
            return createStatus == noErr ? -1 : createStatus
        }

        lock.lock()
        self.audioQueue = createdQueue
        lock.unlock()

        // ~50ms per buffer (minimum 1024 bytes), 3 rotating buffers.
        let framesPerBuffer = max(256, config.sampleRateHz / 20)
        let bufferByteSize = UInt32(max(1024, framesPerBuffer * config.bytesPerFrame))
        let bufferCount = 3

        for _ in 0..<bufferCount {
            var bufferRef: AudioQueueBufferRef?
            let allocStatus = AudioQueueAllocateBuffer(createdQueue, bufferByteSize, &bufferRef)
            guard allocStatus == noErr, let allocated = bufferRef else {
                stop()
                return allocStatus == noErr ? -1 : allocStatus
            }
            let enqueueStatus = AudioQueueEnqueueBuffer(createdQueue, allocated, 0, nil)
            guard enqueueStatus == noErr else {
                stop()
                return enqueueStatus
            }
        }

        let startStatus = AudioQueueStart(createdQueue, nil)
        if startStatus != noErr {
            stop()
            return startStatus
        }
        return noErr
    }

    func handleInputBuffer(queue: AudioQueueRef, buffer: AudioQueueBufferRef) {
        lock.lock()
        let isStopped = stopped
        lock.unlock()
        if isStopped { return }

        let byteCount = Int(buffer.pointee.mAudioDataByteSize)
        if byteCount > 0 {
            let chunk = Data(bytes: buffer.pointee.mAudioData, count: byteCount)
            if !writeAllBytesToFd(outputFd, data: chunk) {
                lock.lock()
                stopped = true
                lock.unlock()
                stopSemaphore.signal()
                return
            }
        }

        lock.lock()
        let stillRunning = !stopped
        lock.unlock()
        if stillRunning {
            _ = AudioQueueEnqueueBuffer(queue, buffer, 0, nil)
        }
    }

    func stop() {
        lock.lock()
        stopped = true
        let queue = audioQueue
        audioQueue = nil
        lock.unlock()

        if let queue {
            _ = AudioQueueStop(queue, true)
            _ = AudioQueueDispose(queue, true)
        }
    }
}
#endif

#if os(macOS) && canImport(CoreAudio)
@available(macOS 14.2, *)
private struct TapInputFormat: Sendable {
    let sampleRate: Double
    let channels: Int
    let isFloat: Bool
    let isSignedInt16: Bool
    let isNonInterleaved: Bool
}

@available(macOS 14.2, *)
private final class ProcessTapSystemCaptureSession: @unchecked Sendable {
    private let config: AudioCaptureConfig
    private let outputFd: Int32
    private let stopSemaphore: DispatchSemaphore
    private let ioQueue = DispatchQueue(label: "app.astranavi.darwin-hands.process-tap.io")
    private let writerQueue = DispatchQueue(label: "app.astranavi.darwin-hands.process-tap.writer")
    private let lock = NSLock()
    private var tapID = AudioObjectID(kAudioObjectUnknown)
    private var aggregateDeviceID = AudioObjectID(kAudioObjectUnknown)
    private var ioProcID: AudioDeviceIOProcID?
    private var stopped = false

    init(config: AudioCaptureConfig, outputFd: Int32, stopSemaphore: DispatchSemaphore) {
        self.config = config
        self.outputFd = outputFd
        self.stopSemaphore = stopSemaphore
    }

    deinit {
        stop()
    }

    private static func translatePidToProcessObject(_ targetPid: pid_t) -> AudioObjectID? {
        guard targetPid > 0 else { return nil }
        var pid = targetPid
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyTranslatePIDToProcessObject,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var processObj = AudioObjectID(kAudioObjectUnknown)
        var dataSize = UInt32(MemoryLayout<AudioObjectID>.size)
        let qualifierSize = UInt32(MemoryLayout<pid_t>.size)
        let status = withUnsafePointer(to: &pid) { pidPtr in
            AudioObjectGetPropertyData(
                AudioObjectID(kAudioObjectSystemObject),
                &addr,
                qualifierSize,
                pidPtr,
                &dataSize,
                &processObj
            )
        }
        guard status == noErr, processObj != AudioObjectID(kAudioObjectUnknown) else {
            return nil
        }
        return processObj
    }

    private static func queryTapInputFormat(_ tapID: AudioObjectID, fallbackConfig: AudioCaptureConfig) -> TapInputFormat {
        let badObjectStatus = OSStatus(truncatingIfNeeded: kAudioHardwareBadObjectError)
        let retryResult: TapFormatRetryResult<TapInputFormat> = TapFormatRetryHelper.retryWithBackoff(
            maxAttempts: TapFormatRetryHelper.defaultMaxAttempts,
            retryableStatuses: [badObjectStatus]
        ) {
            var asbd = AudioStreamBasicDescription()
            var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
            var addr = AudioObjectPropertyAddress(
                mSelector: kAudioTapPropertyFormat,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            let status = AudioObjectGetPropertyData(tapID, &addr, 0, nil, &size, &asbd)
            if status == noErr, asbd.mSampleRate > 0, asbd.mChannelsPerFrame > 0 {
                let isFloat = (asbd.mFormatFlags & kLinearPCMFormatFlagIsFloat) != 0
                let isSignedInt16 = ((asbd.mFormatFlags & kLinearPCMFormatFlagIsSignedInteger) != 0) && asbd.mBitsPerChannel == 16
                let isNonInterleaved = (asbd.mFormatFlags & kLinearPCMFormatFlagIsNonInterleaved) != 0
                let fmt = TapInputFormat(
                    sampleRate: asbd.mSampleRate,
                    channels: Int(asbd.mChannelsPerFrame),
                    isFloat: isFloat,
                    isSignedInt16: isSignedInt16,
                    isNonInterleaved: isNonInterleaved
                )
                return (value: fmt, status: noErr)
            }
            return (value: nil, status: status == noErr ? badObjectStatus : status)
        }
        if let resolved = retryResult.value {
            return resolved
        }
        return TapInputFormat(
            sampleRate: Double(fallbackConfig.sampleRateHz),
            channels: 2,
            isFloat: true,
            isSignedInt16: false,
            isNonInterleaved: false
        )
    }

    func start() -> OSStatus {
        let selfPid = Int(ProcessInfo.processInfo.processIdentifier)
        let pidsToExclude = config.effectiveExcludedPids(selfPid: selfPid)
        var excludedProcesses: [AudioObjectID] = []
        var seenObjects = Set<AudioObjectID>()
        for pid in pidsToExclude {
            if let procObj = Self.translatePidToProcessObject(pid_t(pid)),
               seenObjects.insert(procObj).inserted {
                excludedProcesses.append(procObj)
            }
        }

        let tapUUID = UUID()
        let tapDesc = CATapDescription(stereoGlobalTapButExcludeProcesses: excludedProcesses)
        tapDesc.uuid = tapUUID
        tapDesc.name = "AstraNavi System Audio Tap"
        tapDesc.muteBehavior = .unmuted
        tapDesc.isPrivate = true
        tapDesc.isExclusive = true

        var createdTapID = AudioObjectID(kAudioObjectUnknown)
        let tapStatus = AudioHardwareCreateProcessTap(tapDesc, &createdTapID)
        guard tapStatus == noErr, createdTapID != AudioObjectID(kAudioObjectUnknown) else {
            return tapStatus == noErr ? -1 : tapStatus
        }

        lock.lock()
        self.tapID = createdTapID
        lock.unlock()

        let inputFormat = Self.queryTapInputFormat(createdTapID, fallbackConfig: config)
        let aggConfig = ProcessTapAggregateConfig.build(
            channels: config.channels,
            tapUUID: tapUUID,
            excludedProcessCount: excludedProcesses.count
        )
        let aggDict = aggConfig.toCoreAudioDictionary()

        var createdAggID = AudioObjectID(kAudioObjectUnknown)
        let aggStatus = AudioHardwareCreateAggregateDevice(aggDict as CFDictionary, &createdAggID)
        guard aggStatus == noErr, createdAggID != AudioObjectID(kAudioObjectUnknown) else {
            stop()
            return aggStatus == noErr ? -1 : aggStatus
        }

        lock.lock()
        self.aggregateDeviceID = createdAggID
        lock.unlock()

        let captureConfig = self.config
        var createdIOProc: AudioDeviceIOProcID?
        let ioStatus = AudioDeviceCreateIOProcIDWithBlock(
            &createdIOProc,
            createdAggID,
            ioQueue
        ) { [weak self] _, inInputData, _, _, _ in
            guard let self else { return }
            self.handleInputAudioBufferList(inInputData, inputFormat: inputFormat, config: captureConfig)
        }

        guard ioStatus == noErr, let procID = createdIOProc else {
            stop()
            return ioStatus == noErr ? -1 : ioStatus
        }

        lock.lock()
        self.ioProcID = procID
        lock.unlock()

        let startStatus = AudioDeviceStart(createdAggID, procID)
        if startStatus != noErr {
            stop()
            return startStatus
        }
        return noErr
    }

    private func handleInputAudioBufferList(
        _ inInputData: UnsafePointer<AudioBufferList>,
        inputFormat: TapInputFormat,
        config: AudioCaptureConfig
    ) {
        lock.lock()
        let isStopped = stopped
        lock.unlock()
        if isStopped { return }

        let ablPointer = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
        guard ablPointer.count > 0 else { return }

        var floatSamples: [Float] = []
        var effectiveChannels = max(1, inputFormat.channels)

        if inputFormat.isNonInterleaved && ablPointer.count > 1 && inputFormat.isFloat {
            var channelArrays: [[Float]] = []
            channelArrays.reserveCapacity(ablPointer.count)
            for buf in ablPointer {
                guard let mData = buf.mData, buf.mDataByteSize > 0 else { continue }
                let count = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
                guard count > 0 else { continue }
                let typed = mData.assumingMemoryBound(to: Float.self)
                channelArrays.append(Array(UnsafeBufferPointer(start: typed, count: count)))
            }
            guard !channelArrays.isEmpty else { return }
            effectiveChannels = channelArrays.count
            floatSamples = AudioPcmConverter.interleaveChannels(channelArrays)
        } else if let firstBuf = ablPointer.first, let mData = firstBuf.mData, firstBuf.mDataByteSize > 0 {
            if firstBuf.mNumberChannels > 0 {
                effectiveChannels = Int(firstBuf.mNumberChannels)
            }
            if inputFormat.isSignedInt16 {
                let sampleCount = Int(firstBuf.mDataByteSize) / MemoryLayout<Int16>.size
                guard sampleCount > 0 else { return }
                let typed = mData.assumingMemoryBound(to: Int16.self)
                floatSamples.reserveCapacity(sampleCount)
                for i in 0..<sampleCount {
                    floatSamples.append(Float(typed[i]) / 32_768.0)
                }
            } else {
                let sampleCount = Int(firstBuf.mDataByteSize) / MemoryLayout<Float>.size
                guard sampleCount > 0 else { return }
                let typed = mData.assumingMemoryBound(to: Float.self)
                floatSamples = Array(UnsafeBufferPointer(start: typed, count: sampleCount))
            }
        }

        guard !floatSamples.isEmpty else { return }
        let outPcm = AudioPcmConverter.convertFloatBufferToOutputPcm(
            samples: floatSamples,
            inputChannels: effectiveChannels,
            inputSampleRate: inputFormat.sampleRate,
            config: config
        )
        guard !outPcm.isEmpty else { return }

        let fd = self.outputFd
        writerQueue.async { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let alreadyStopped = self.stopped
            self.lock.unlock()
            if alreadyStopped { return }
            if !writeAllBytesToFd(fd, data: outPcm) {
                self.lock.lock()
                self.stopped = true
                self.lock.unlock()
                self.stopSemaphore.signal()
            }
        }
    }

    func stop() {
        lock.lock()
        stopped = true
        let procID = ioProcID
        let aggID = aggregateDeviceID
        let tID = tapID
        ioProcID = nil
        aggregateDeviceID = AudioObjectID(kAudioObjectUnknown)
        tapID = AudioObjectID(kAudioObjectUnknown)
        lock.unlock()

        if aggID != AudioObjectID(kAudioObjectUnknown), let procID {
            _ = AudioDeviceStop(aggID, procID)
            _ = AudioDeviceDestroyIOProcID(aggID, procID)
        }
        if aggID != AudioObjectID(kAudioObjectUnknown) {
            _ = AudioHardwareDestroyAggregateDevice(aggID)
        }
        if tID != AudioObjectID(kAudioObjectUnknown) {
            _ = AudioHardwareDestroyProcessTap(tID)
        }
    }
}
#endif

// MARK: - CoreAudio Capture Backend Facade

public enum CoreAudioCaptureBackend {
    public static func currentOSVersionString() -> String {
        let v = ProcessInfo.processInfo.operatingSystemVersion
        return "\(v.majorVersion).\(v.minorVersion).\(v.patchVersion)"
    }

    public static func queryMicrophonePermission() -> AudioPermissionState {
        #if os(macOS) && canImport(AVFoundation)
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized:
            return .authorized
        case .denied:
            return .denied
        case .restricted:
            return .restricted
        case .notDetermined:
            return .notDetermined
        @unknown default:
            return .notDetermined
        }
        #else
        return .unsupported
        #endif
    }

    #if os(macOS) && canImport(CoreAudio)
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

    private static func queryDeviceCFStringProperty(_ deviceID: AudioObjectID, selector: AudioObjectPropertySelector) -> String? {
        var addr = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var unmanagedValue: Unmanaged<CFString>?
        var size = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        let status = withUnsafeMutablePointer(to: &unmanagedValue) { ptr in
            AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, ptr)
        }
        guard status == noErr, let cfStr = unmanagedValue?.takeRetainedValue() else {
            return nil
        }
        return cfStr as String
    }

    private static func queryDeviceNominalSampleRate(_ deviceID: AudioObjectID) -> Double? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyNominalSampleRate,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var sampleRate: Float64 = 0
        var size = UInt32(MemoryLayout<Float64>.size)
        guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &sampleRate) == noErr,
              sampleRate.isFinite,
              sampleRate > 0 else {
            return nil
        }
        return sampleRate
    }

    private static func queryDefaultDevice(selector: AudioObjectPropertySelector) -> AudioDeviceDescriptor? {
        var addr = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var deviceID = AudioDeviceID(kAudioObjectUnknown)
        var size = UInt32(MemoryLayout<AudioDeviceID>.size)
        let status = AudioObjectGetPropertyData(
            AudioObjectID(kAudioObjectSystemObject),
            &addr,
            0,
            nil,
            &size,
            &deviceID
        )
        guard status == noErr, deviceID != AudioDeviceID(kAudioObjectUnknown) else {
            return nil
        }
        let name = queryDeviceCFStringProperty(deviceID, selector: kAudioObjectPropertyName) ?? "CoreAudio Device"
        let uid = queryDeviceCFStringProperty(deviceID, selector: kAudioDevicePropertyDeviceUID)
        let inputChannels = queryDeviceChannelCount(deviceID, scope: kAudioDevicePropertyScopeInput)
        let outputChannels = queryDeviceChannelCount(deviceID, scope: kAudioDevicePropertyScopeOutput)
        let nominalSampleRateHz = queryDeviceNominalSampleRate(deviceID)
        return AudioDeviceDescriptor(
            id: deviceID,
            name: name,
            uid: uid,
            inputChannels: inputChannels,
            outputChannels: outputChannels,
            nominalSampleRateHz: nominalSampleRateHz
        )
    }
    #endif

    public static func queryDefaultInputDevice() -> AudioDeviceDescriptor? {
        #if os(macOS) && canImport(CoreAudio)
        return queryDefaultDevice(selector: kAudioHardwarePropertyDefaultInputDevice)
        #else
        return nil
        #endif
    }

    public static func queryDefaultOutputDevice() -> AudioDeviceDescriptor? {
        #if os(macOS) && canImport(CoreAudio)
        return queryDefaultDevice(selector: kAudioHardwarePropertyDefaultOutputDevice)
        #else
        return nil
        #endif
    }

    public static func queryProcessTapStatus() -> ProcessTapCapabilityStatus {
        let osVer = currentOSVersionString()
        #if os(macOS) && canImport(CoreAudio)
        if #available(macOS 14.2, *) {
            let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
            desc.uuid = UUID()
            desc.muteBehavior = .unmuted
            desc.isPrivate = true
            desc.isExclusive = true
            let aggConfig = ProcessTapAggregateConfig.build(channels: 1, tapUUID: desc.uuid)
            let aggDict = aggConfig.toCoreAudioDictionary()
            let wiringReady = !aggDict.isEmpty
            return ProcessTapCapabilityStatus(
                available: true,
                minMacOSVersion: "14.2",
                currentOSVersion: osVer,
                api: "CoreAudio.CATapDescription/AudioHardwareCreateProcessTap",
                aggregateDeviceWiringReady: wiringReady,
                permissionState: .requiresRuntimeProbe,
                detail: "macOS \(osVer) CoreAudio Process Tap + private Aggregate Device capture ready (excluded=\(desc.processes.count), permission verified on live tap start)."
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
            detail: "CoreAudio Process Tap is only available on macOS 14.2+."
        )
        #endif
    }

    public static func queryCapabilities() -> AudioCaptureCapabilitiesPayload {
        let tapStatus = queryProcessTapStatus()
        let micPerm = queryMicrophonePermission()
        let defaultIn = queryDefaultInputDevice()
        let defaultOut = queryDefaultOutputDevice()

        #if os(macOS) && canImport(AudioToolbox)
        let audioQueueAvailable = true
        let backendName = "coreaudio"
        var sources = ["mic"]
        if tapStatus.available {
            sources.append("system")
        }
        #else
        let audioQueueAvailable = false
        let backendName = "unavailable"
        let sources: [String] = []
        #endif

        return AudioCaptureCapabilitiesPayload(
            platform: "darwin",
            backend: backendName,
            audioQueueInputAvailable: audioQueueAvailable,
            processTap: tapStatus,
            microphonePermission: micPerm,
            systemAudioPermission: tapStatus.permissionState,
            defaultInputDevice: defaultIn,
            defaultOutputDevice: defaultOut,
            supportedSampleRateRange: [AudioCaptureConfig.minSampleRateHz, AudioCaptureConfig.maxSampleRateHz],
            supportedChannelsRange: [AudioCaptureConfig.minChannels, AudioCaptureConfig.maxChannels],
            supportedSources: sources,
            supportedFormats: [AudioCaptureFormat.s16le.rawValue, AudioCaptureFormat.f32le.rawValue]
        )
    }

    /// Streams raw PCM (`s16le` or `f32le`) to `outputFd` until SIGTERM, SIGINT, or broken pipe (EPIPE).
    public static func runCaptureLoop(
        config: AudioCaptureConfig,
        outputFd: Int32 = STDOUT_FILENO
    ) -> Int32 {
        #if os(macOS) && canImport(CoreAudio) && canImport(AudioToolbox)
        // Ignore default signal actions so DispatchSource handles SIGTERM/SIGINT and EPIPE tears down cleanly.
        _ = signal(SIGTERM, SIG_IGN)
        _ = signal(SIGINT, SIG_IGN)
        _ = signal(SIGPIPE, SIG_IGN)

        let stopSemaphore = DispatchSemaphore(value: 0)
        let signalQueue = DispatchQueue(label: "app.astranavi.darwin-hands.capture.signals")
        let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: signalQueue)
        let intSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: signalQueue)
        termSource.setEventHandler {
            stopSemaphore.signal()
        }
        intSource.setEventHandler {
            stopSemaphore.signal()
        }
        termSource.resume()
        intSource.resume()
        defer {
            termSource.cancel()
            intSource.cancel()
        }

        switch config.source {
        case .mic:
            let micPermission = queryMicrophonePermission()
            if micPermission == .denied || micPermission == .restricted {
                writeStderrMessage("Microphone capture refused: macOS permission state is \(micPermission.rawValue).")
                return 1
            }
            let session = AudioQueueMicCaptureSession(
                config: config,
                outputFd: outputFd,
                stopSemaphore: stopSemaphore
            )
            let status = session.start()
            guard status == noErr else {
                writeStderrMessage("CoreAudio AudioQueue mic capture failed to start (OSStatus=\(status)).")
                return 1
            }
            defer { session.stop() }
            stopSemaphore.wait()
            return 0

        case .system:
            if #available(macOS 14.2, *) {
                let session = ProcessTapSystemCaptureSession(
                    config: config,
                    outputFd: outputFd,
                    stopSemaphore: stopSemaphore
                )
                let status = session.start()
                guard status == noErr else {
                    writeStderrMessage("CoreAudio Process Tap system capture failed to start (OSStatus=\(status)).")
                    return 1
                }
                defer { session.stop() }
                stopSemaphore.wait()
                return 0
            } else {
                writeStderrMessage("System audio capture via CoreAudio Process Tap requires macOS 14.2 or later.")
                return 1
            }
        }
        #else
        writeStderrMessage("CoreAudio capture is only supported on macOS.")
        return 1
        #endif
    }
}
