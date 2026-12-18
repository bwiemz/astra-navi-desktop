import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

public enum NativeFrameConstants {
    public static let magic: [UInt8] = [0x41, 0x4E, 0x48, 0x46] // "ANHF"
    public static let protocolVersion: UInt8 = 1
    public static let protocolVersionV2: UInt8 = 2
    public static let headerBytes: Int = 12
    public static let maxFrameBytes: Int = 4 * 1024 * 1024
    public static let pcmHeaderBytes: Int = 12
    public static let helperVersion: String = "1.0.0"

    public static func isSupportedVersion(_ version: UInt8) -> Bool {
        version == protocolVersion || version == protocolVersionV2
    }

    public static let flagNone: UInt16 = 0x0000
    public static let flagEndOfStream: UInt16 = 0x0001
    public static let flagPrivacyRedacted: UInt16 = 0x0002

    public static let pcmFlagPcm16Le: UInt32 = 0x0000_0000
    public static let pcmFlagF32Le: UInt32 = 0x0000_0001
    public static let pcmFlagLoopback: UInt32 = 0x0000_0002
    public static let pcmFlagMicrophone: UInt32 = 0x0000_0004
}

public enum NativeFrameType: UInt8, Sendable, Equatable {
    case hello = 0x01
    case jsonRpcReq = 0x02
    case jsonRpcRes = 0x03
    case binaryAudioPcm = 0x04
    case event = 0x05
    case ping = 0x06
    case pong = 0x07
    case shmemControl = 0x08
    case actionRingCmd = 0x09
    case captureDamageMeta = 0x0A
    case takeoverSignal = 0x0B
    case error = 0x7F
}

public struct NativeFrame: Sendable, Equatable {
    public let version: UInt8
    public let type: NativeFrameType
    public let flags: UInt16
    public let payload: Data

    public init(
        version: UInt8 = NativeFrameConstants.protocolVersion,
        type: NativeFrameType,
        flags: UInt16 = NativeFrameConstants.flagNone,
        payload: Data
    ) {
        self.version = version
        self.type = type
        self.flags = flags
        self.payload = payload
    }
}

public struct BinaryAudioPcmChunk: Sendable, Equatable {
    public let sampleRateHz: UInt32
    public let channels: UInt16
    public let bitsPerSample: UInt16
    public let streamFlags: UInt32
    public let pcm: Data

    public init(
        sampleRateHz: UInt32,
        channels: UInt16,
        bitsPerSample: UInt16,
        streamFlags: UInt32,
        pcm: Data
    ) {
        self.sampleRateHz = sampleRateHz
        self.channels = channels
        self.bitsPerSample = bitsPerSample
        self.streamFlags = streamFlags
        self.pcm = pcm
    }
}

public enum NativeFramingError: Error, Sendable, Equatable {
    case badMagic
    case unsupportedVersion(UInt8)
    case invalidType(UInt8)
    case frameTooLarge(Int)
    case truncated
    case invalidPcmPayload(String)

    public var code: String {
        switch self {
        case .badMagic: return "BAD_MAGIC"
        case .unsupportedVersion: return "UNSUPPORTED_VERSION"
        case .invalidType: return "INVALID_TYPE"
        case .frameTooLarge: return "FRAME_TOO_LARGE"
        case .truncated: return "TRUNCATED_FRAME"
        case .invalidPcmPayload: return "INVALID_PCM_PAYLOAD"
        }
    }

    public var message: String {
        switch self {
        case .badMagic:
            return "Invalid ANHF frame magic header."
        case .unsupportedVersion(let v):
            return "Unsupported ANHF protocol version: \(v)."
        case .invalidType(let t):
            return String(format: "Unsupported ANHF frame type: 0x%02x.", t)
        case .frameTooLarge(let n):
            return "Frame payload (\(n) bytes) exceeds limit (\(NativeFrameConstants.maxFrameBytes) bytes)."
        case .truncated:
            return "Unexpected EOF inside binary frame."
        case .invalidPcmPayload(let detail):
            return detail
        }
    }
}

public func encodeNativeFrame(
    _ frame: NativeFrame,
    maxFrameBytes: Int = NativeFrameConstants.maxFrameBytes
) throws -> Data {
    let cap = min(NativeFrameConstants.maxFrameBytes, max(0, maxFrameBytes))
    guard NativeFrameConstants.isSupportedVersion(frame.version) else {
        throw NativeFramingError.unsupportedVersion(frame.version)
    }
    guard frame.payload.count <= cap else {
        throw NativeFramingError.frameTooLarge(frame.payload.count)
    }
    var out = Data(capacity: NativeFrameConstants.headerBytes + frame.payload.count)
    out.append(contentsOf: NativeFrameConstants.magic)
    out.append(frame.version)
    out.append(frame.type.rawValue)
    out.append(UInt8((frame.flags >> 8) & 0xFF))
    out.append(UInt8(frame.flags & 0xFF))
    let len = UInt32(frame.payload.count)
    out.append(UInt8((len >> 24) & 0xFF))
    out.append(UInt8((len >> 16) & 0xFF))
    out.append(UInt8((len >> 8) & 0xFF))
    out.append(UInt8(len & 0xFF))
    out.append(frame.payload)
    return out
}

public func decodeSingleNativeFrame(
    from data: Data,
    maxFrameBytes: Int = NativeFrameConstants.maxFrameBytes
) throws -> (frame: NativeFrame, bytesConsumed: Int)? {
    guard data.count >= NativeFrameConstants.headerBytes else {
        return nil
    }
    let cap = min(NativeFrameConstants.maxFrameBytes, max(0, maxFrameBytes))
    let bytes = [UInt8](data.prefix(NativeFrameConstants.headerBytes))
    guard bytes[0] == NativeFrameConstants.magic[0],
          bytes[1] == NativeFrameConstants.magic[1],
          bytes[2] == NativeFrameConstants.magic[2],
          bytes[3] == NativeFrameConstants.magic[3] else {
        throw NativeFramingError.badMagic
    }
    let version = bytes[4]
    guard NativeFrameConstants.isSupportedVersion(version) else {
        throw NativeFramingError.unsupportedVersion(version)
    }
    guard let frameType = NativeFrameType(rawValue: bytes[5]) else {
        throw NativeFramingError.invalidType(bytes[5])
    }
    let flags = (UInt16(bytes[6]) << 8) | UInt16(bytes[7])
    let payloadLenU32 =
        (UInt32(bytes[8]) << 24) |
        (UInt32(bytes[9]) << 16) |
        (UInt32(bytes[10]) << 8) |
        UInt32(bytes[11])
    let payloadLen = Int(payloadLenU32)
    guard payloadLen <= cap else {
        throw NativeFramingError.frameTooLarge(payloadLen)
    }
    let total = NativeFrameConstants.headerBytes + payloadLen
    guard data.count >= total else {
        return nil
    }
    let start = data.startIndex + NativeFrameConstants.headerBytes
    let end = data.startIndex + total
    let payload = Data(data[start..<end])
    return (NativeFrame(version: version, type: frameType, flags: flags, payload: payload), total)
}

public final class NativeFrameDecoder {
    private let maxFrameBytes: Int
    private var buffer = Data()

    public init(maxFrameBytes: Int = NativeFrameConstants.maxFrameBytes) {
        self.maxFrameBytes = min(NativeFrameConstants.maxFrameBytes, max(1, maxFrameBytes))
    }

    public func push(_ chunk: Data) throws -> [NativeFrame] {
        guard !chunk.isEmpty else { return [] }
        let maxBuffered = (NativeFrameConstants.headerBytes + maxFrameBytes) * 2
        if buffer.count + chunk.count > maxBuffered {
            buffer.removeAll(keepingCapacity: false)
            throw NativeFramingError.frameTooLarge(buffer.count + chunk.count)
        }
        buffer.append(chunk)

        var frames: [NativeFrame] = []
        do {
            while buffer.count >= NativeFrameConstants.headerBytes {
                guard let decoded = try decodeSingleNativeFrame(from: buffer, maxFrameBytes: maxFrameBytes) else {
                    break
                }
                frames.append(decoded.frame)
                if decoded.bytesConsumed == buffer.count {
                    buffer.removeAll(keepingCapacity: false)
                } else {
                    buffer = Data(buffer.dropFirst(decoded.bytesConsumed))
                }
            }
        } catch {
            buffer.removeAll(keepingCapacity: false)
            throw error
        }
        return frames
    }

    public func reset() {
        buffer.removeAll(keepingCapacity: false)
    }
}

public func encodeBinaryAudioPcmPayload(_ chunk: BinaryAudioPcmChunk) throws -> Data {
    guard chunk.sampleRateHz > 0, chunk.sampleRateHz <= 768_000 else {
        throw NativeFramingError.invalidPcmPayload("Invalid sampleRateHz: \(chunk.sampleRateHz).")
    }
    guard chunk.channels > 0, chunk.channels <= 32 else {
        throw NativeFramingError.invalidPcmPayload("Invalid channel count: \(chunk.channels).")
    }
    guard chunk.bitsPerSample == 16 || chunk.bitsPerSample == 32 else {
        throw NativeFramingError.invalidPcmPayload("Unsupported bitsPerSample: \(chunk.bitsPerSample).")
    }
    var out = Data(capacity: NativeFrameConstants.pcmHeaderBytes + chunk.pcm.count)
    out.append(UInt8((chunk.sampleRateHz >> 24) & 0xFF))
    out.append(UInt8((chunk.sampleRateHz >> 16) & 0xFF))
    out.append(UInt8((chunk.sampleRateHz >> 8) & 0xFF))
    out.append(UInt8(chunk.sampleRateHz & 0xFF))
    out.append(UInt8((chunk.channels >> 8) & 0xFF))
    out.append(UInt8(chunk.channels & 0xFF))
    out.append(UInt8((chunk.bitsPerSample >> 8) & 0xFF))
    out.append(UInt8(chunk.bitsPerSample & 0xFF))
    out.append(UInt8((chunk.streamFlags >> 24) & 0xFF))
    out.append(UInt8((chunk.streamFlags >> 16) & 0xFF))
    out.append(UInt8((chunk.streamFlags >> 8) & 0xFF))
    out.append(UInt8(chunk.streamFlags & 0xFF))
    out.append(chunk.pcm)
    return out
}

public func decodeBinaryAudioPcmPayload(_ payload: Data) throws -> BinaryAudioPcmChunk {
    guard payload.count >= NativeFrameConstants.pcmHeaderBytes else {
        throw NativeFramingError.invalidPcmPayload("BINARY_AUDIO_PCM payload shorter than 12-byte header.")
    }
    let h = [UInt8](payload.prefix(NativeFrameConstants.pcmHeaderBytes))
    let sampleRateHz =
        (UInt32(h[0]) << 24) |
        (UInt32(h[1]) << 16) |
        (UInt32(h[2]) << 8) |
        UInt32(h[3])
    let channels = (UInt16(h[4]) << 8) | UInt16(h[5])
    let bitsPerSample = (UInt16(h[6]) << 8) | UInt16(h[7])
    let streamFlags =
        (UInt32(h[8]) << 24) |
        (UInt32(h[9]) << 16) |
        (UInt32(h[10]) << 8) |
        UInt32(h[11])
    guard sampleRateHz > 0, channels > 0, (bitsPerSample == 16 || bitsPerSample == 32) else {
        throw NativeFramingError.invalidPcmPayload("Invalid BINARY_AUDIO_PCM metadata header.")
    }
    let pcm = Data(payload.dropFirst(NativeFrameConstants.pcmHeaderBytes))
    return BinaryAudioPcmChunk(
        sampleRateHz: sampleRateHz,
        channels: channels,
        bitsPerSample: bitsPerSample,
        streamFlags: streamFlags,
        pcm: pcm
    )
}

public enum FdReadFrameResult: Sendable {
    case frame(NativeFrame)
    case eof
    case failure(NativeFramingError)
}

private func readExactFromFd(_ fd: Int32, count: Int) -> (data: Data, gotZeroAtStart: Bool, ok: Bool) {
    if count == 0 {
        return (Data(), false, true)
    }
    var buf = [UInt8](repeating: 0, count: count)
    var offset = 0
    while offset < count {
        let n: Int = buf.withUnsafeMutableBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return -1 }
            #if canImport(Darwin)
            return Darwin.read(fd, base.advanced(by: offset), count - offset)
            #else
            return Glibc.read(fd, base.advanced(by: offset), count - offset)
            #endif
        }
        if n == 0 {
            return (Data(), offset == 0, false)
        }
        if n < 0 {
            if errno == EINTR { continue }
            return (Data(), false, false)
        }
        offset += n
    }
    return (Data(buf), false, true)
}

public func readNativeFrameFromFd(
    _ fd: Int32,
    maxFrameBytes: Int = NativeFrameConstants.maxFrameBytes
) -> FdReadFrameResult {
    let cap = min(NativeFrameConstants.maxFrameBytes, max(0, maxFrameBytes))
    let hdr = readExactFromFd(fd, count: NativeFrameConstants.headerBytes)
    if !hdr.ok {
        return hdr.gotZeroAtStart ? .eof : .failure(.truncated)
    }
    let bytes = [UInt8](hdr.data)
    guard bytes[0] == NativeFrameConstants.magic[0],
          bytes[1] == NativeFrameConstants.magic[1],
          bytes[2] == NativeFrameConstants.magic[2],
          bytes[3] == NativeFrameConstants.magic[3] else {
        return .failure(.badMagic)
    }
    let version = bytes[4]
    guard NativeFrameConstants.isSupportedVersion(version) else {
        return .failure(.unsupportedVersion(version))
    }
    guard let frameType = NativeFrameType(rawValue: bytes[5]) else {
        return .failure(.invalidType(bytes[5]))
    }
    let flags = (UInt16(bytes[6]) << 8) | UInt16(bytes[7])
    let payloadLen = Int(
        (UInt32(bytes[8]) << 24) |
        (UInt32(bytes[9]) << 16) |
        (UInt32(bytes[10]) << 8) |
        UInt32(bytes[11])
    )
    guard payloadLen <= cap else {
        return .failure(.frameTooLarge(payloadLen))
    }
    let body = readExactFromFd(fd, count: payloadLen)
    if !body.ok {
        return .failure(.truncated)
    }
    return .frame(NativeFrame(version: version, type: frameType, flags: flags, payload: body.data))
}

public func writeNativeFrameToFd(_ fd: Int32, frame: NativeFrame) -> Bool {
    guard let encoded = try? encodeNativeFrame(frame) else { return false }
    var offset = 0
    let total = encoded.count
    while offset < total {
        let written: Int = encoded.withUnsafeBytes { rawBuf in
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
        if written == 0 { return false }
        offset += written
    }
    return true
}
