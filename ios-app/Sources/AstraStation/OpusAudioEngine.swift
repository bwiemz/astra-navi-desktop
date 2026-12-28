#if os(iOS)
import AstraStationCore
import AVFoundation
import Foundation

/// Zero-dependency iOS 20 ms Opus streaming audio engine backed by `AVAudioSession` (`.playAndRecord`
/// + `.voiceChat`), `AVAudioEngine` with Apple hardware VoiceProcessingIO AEC enabled on both input
/// and output nodes, `AVAudioConverter` (`kAudioFormatOpus`, 48 kHz mono 20 ms `AVAudioCompressedBuffer`),
/// and `AVAudioPlayerNode` streaming playback with instant `bargeInFlush()`.
public final class OpusAudioEngine: @unchecked Sendable {
    public enum EngineError: Error, Equatable, Sendable {
        case unsupportedAudioFormat
        case converterUnavailable
    }

    public static let sampleRate: Double = Double(VoiceStreamConfig.opusSampleRate)
    public static let channels: AVAudioChannelCount = 1
    public static let frameCapacity: AVAudioFrameCount = AVAudioFrameCount(VoiceStreamConfig.opusFrameSamples)

    private let lock = NSLock()
    private let engine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private var encodeConverter: AVAudioConverter?
    private var decodeConverter: AVAudioConverter?
    private var opusFormat: AVAudioFormat?
    private var pcmPlaybackFormat: AVAudioFormat?
    private var running = false
    private var onEncodedFrame: (@Sendable (Data) -> Void)?

    public init() {}

    /// Starts full-duplex 48 kHz mono 20 ms Opus capture & playback with hardware AEC enabled.
    public func start(onEncodedFrame: @escaping @Sendable (Data) -> Void) throws {
        lock.lock()
        if running {
            lock.unlock()
            return
        }
        lock.unlock()

        let session = AVAudioSession.sharedInstance()
        try session.setCategory(
            .playAndRecord,
            mode: .voiceChat,
            options: [.allowBluetooth, .defaultToSpeaker]
        )
        try session.setPreferredSampleRate(Self.sampleRate)
        try session.setPreferredIOBufferDuration(Double(VoiceStreamConfig.frameDurationMs) / 1000.0)
        try session.setActive(true)

        let inputNode = engine.inputNode
        let outputNode = engine.outputNode
        try inputNode.setVoiceProcessingEnabled(true)
        try outputNode.setVoiceProcessingEnabled(true)

        guard let targetPcmFormat = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: Self.sampleRate,
            channels: Self.channels,
            interleaved: false
        ) else {
            throw EngineError.unsupportedAudioFormat
        }

        var opusAsbd = AudioStreamBasicDescription(
            mSampleRate: Self.sampleRate,
            mFormatID: kAudioFormatOpus,
            mFormatFlags: 0,
            mBytesPerPacket: 0,
            mFramesPerPacket: UInt32(VoiceStreamConfig.opusFrameSamples),
            mBytesPerFrame: 0,
            mChannelsPerFrame: Self.channels,
            mBitsPerChannel: 0,
            mReserved: 0
        )
        guard let compressedFormat = AVAudioFormat(streamDescription: &opusAsbd) else {
            throw EngineError.unsupportedAudioFormat
        }

        let hwInputFormat = inputNode.outputFormat(forBus: 0)
        let tapFormat = hwInputFormat.sampleRate > 0 ? hwInputFormat : targetPcmFormat
        guard let encConv = AVAudioConverter(from: tapFormat, to: compressedFormat),
              let decConv = AVAudioConverter(from: compressedFormat, to: targetPcmFormat)
        else {
            throw EngineError.converterUnavailable
        }
        encConv.bitRate = 24_000

        if !engine.attachedNodes.contains(playerNode) {
            engine.attach(playerNode)
        }
        engine.connect(playerNode, to: engine.mainMixerNode, format: targetPcmFormat)

        lock.lock()
        self.encodeConverter = encConv
        self.decodeConverter = decConv
        self.opusFormat = compressedFormat
        self.pcmPlaybackFormat = targetPcmFormat
        self.onEncodedFrame = onEncodedFrame
        self.running = true
        lock.unlock()

        inputNode.removeTap(onBus: 0)
        inputNode.installTap(
            onBus: 0,
            bufferSize: Self.frameCapacity,
            format: tapFormat
        ) { [weak self] buffer, _ in
            self?.handleCapturedInputBuffer(buffer)
        }

        engine.prepare()
        try engine.start()
        if !playerNode.isPlaying {
            playerNode.play()
        }
    }

    /// Plays a piece of her spoken reply as what the Station said it is.
    public func enqueuePlayback(_ audio: Data, format: VoiceReplyFormat) {
        switch format.codec {
        case .opus:
            enqueueOpusPlayback(audio)
        case .pcm16:
            enqueuePcm16Playback(audio, sampleRate: format.sampleRate)
        }
    }

    /// Schedules 16-bit little-endian mono PCM on `AVAudioPlayerNode`, brought to its rate.
    private func enqueuePcm16Playback(_ audio: Data, sampleRate: Int) {
        let sent = audio.count / 2
        guard sent > 0, sampleRate > 0, audio.count <= VoiceStreamClient.maxFrameBytes else {
            return
        }
        lock.lock()
        let isRunning = running
        let pcmFormat = pcmPlaybackFormat
        lock.unlock()
        guard isRunning, let pcmFormat else { return }

        let samples: [Float] = audio.withUnsafeBytes { raw in
            (0..<sent).map { i in
                let bits = raw.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
                return Float(Int16(littleEndian: bits)) / 32_768
            }
        }
        // Linear interpolation is enough here: the rates offered divide the player's 48 kHz.
        let step = Double(sampleRate) / pcmFormat.sampleRate
        let count = max(1, Int((Double(sent) / step).rounded()))
        guard let buffer = AVAudioPCMBuffer(pcmFormat: pcmFormat, frameCapacity: AVAudioFrameCount(count)),
              let channel = buffer.floatChannelData?[0]
        else {
            return
        }
        for i in 0..<count {
            let position = Double(i) * step
            let before = min(sent - 1, Int(position))
            let after = min(sent - 1, before + 1)
            let share = Float(position - Double(before))
            channel[i] = samples[before] + (samples[after] - samples[before]) * share
        }
        buffer.frameLength = AVAudioFrameCount(count)
        if !playerNode.isPlaying {
            playerNode.play()
        }
        playerNode.scheduleBuffer(buffer, completionHandler: nil)
    }

    /// Decodes an incoming raw 20 ms Opus packet and schedules it on `AVAudioPlayerNode`.
    public func enqueueOpusPlayback(_ opusPacket: Data) {
        guard !opusPacket.isEmpty, opusPacket.count <= VoiceStreamClient.maxFrameBytes else {
            return
        }
        lock.lock()
        let isRunning = running
        let converter = decodeConverter
        let compressedFormat = opusFormat
        let pcmFormat = pcmPlaybackFormat
        lock.unlock()
        guard isRunning, let converter, let compressedFormat, let pcmFormat else {
            return
        }

        let maxPacketSize = max(opusPacket.count, converter.maximumOutputPacketSize, 1_275)
        let compressedBuffer = AVAudioCompressedBuffer(
            format: compressedFormat,
            packetCapacity: 1,
            maximumPacketSize: maxPacketSize
        )
        compressedBuffer.byteLength = UInt32(opusPacket.count)
        compressedBuffer.packetCount = 1
        opusPacket.withUnsafeBytes { rawBytes in
            guard let base = rawBytes.baseAddress else { return }
            compressedBuffer.data.copyMemory(from: base, byteCount: opusPacket.count)
        }
        compressedBuffer.packetDescriptions?.pointee = AudioStreamPacketDescription(
            mStartOffset: 0,
            mVariableFramesInPacket: 0,
            mDataByteSize: UInt32(opusPacket.count)
        )

        guard let pcmBuffer = AVAudioPCMBuffer(
            pcmFormat: pcmFormat,
            frameCapacity: Self.frameCapacity
        ) else {
            return
        }

        var supplied = false
        var convError: NSError?
        let status = converter.convert(to: pcmBuffer, error: &convError) { _, outStatus in
            if supplied {
                outStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            outStatus.pointee = .haveData
            return compressedBuffer
        }
        guard status != .error, convError == nil, pcmBuffer.frameLength > 0 else {
            return
        }
        if !playerNode.isPlaying {
            playerNode.play()
        }
        playerNode.scheduleBuffer(pcmBuffer, completionHandler: nil)
    }

    /// Instant barge-in flush: clears queued playback immediately while keeping output volume
    /// intact so VoiceProcessingIO's AEC reference remains accurate.
    public func bargeInFlush() {
        playerNode.stop()
        playerNode.reset()
        lock.lock()
        let isRunning = running
        lock.unlock()
        if isRunning {
            playerNode.play()
        }
    }

    /// Cleanly tears down capture tap, player node, audio engine, and `AVAudioSession`.
    public func stop() {
        lock.lock()
        running = false
        onEncodedFrame = nil
        encodeConverter = nil
        decodeConverter = nil
        opusFormat = nil
        pcmPlaybackFormat = nil
        lock.unlock()

        engine.inputNode.removeTap(onBus: 0)
        playerNode.stop()
        playerNode.reset()
        engine.stop()
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func handleCapturedInputBuffer(_ pcmBuffer: AVAudioPCMBuffer) {
        guard pcmBuffer.frameLength > 0 else { return }
        lock.lock()
        let isRunning = running
        let converter = encodeConverter
        let compressedFormat = opusFormat
        let callback = onEncodedFrame
        lock.unlock()
        guard isRunning, let converter, let compressedFormat, let callback else {
            return
        }

        let maxPacketSize = max(converter.maximumOutputPacketSize, 1_275)
        let compressedBuffer = AVAudioCompressedBuffer(
            format: compressedFormat,
            packetCapacity: 1,
            maximumPacketSize: maxPacketSize
        )
        var supplied = false
        var convError: NSError?
        let status = converter.convert(to: compressedBuffer, error: &convError) { _, outStatus in
            if supplied {
                outStatus.pointee = .noDataNow
                return nil
            }
            supplied = true
            outStatus.pointee = .haveData
            return pcmBuffer
        }
        guard status != .error,
              convError == nil,
              compressedBuffer.byteLength > 0,
              Int(compressedBuffer.byteLength) <= VoiceStreamClient.maxFrameBytes
        else {
            return
        }
        let encoded = Data(bytes: compressedBuffer.data, count: Int(compressedBuffer.byteLength))
        callback(encoded)
    }
}
#endif
