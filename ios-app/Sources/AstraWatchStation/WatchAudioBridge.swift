#if os(watchOS)
import AstraStationCore
import AVFoundation
import Combine
import Foundation

/// watchOS Push-to-Talk audio capture (16 kHz mono 16-bit PCM WAV) and reply speech output.
///
/// Enforces the same 60-second / 2 MiB ceiling as desktop `src/core/voiceWav.ts` and deletes
/// the temporary clip immediately after reading its bytes.
@MainActor
public final class WatchAudioBridge: NSObject, ObservableObject {
    @Published public private(set) var isRecording = false
    @Published public private(set) var isSpeaking = false
    @Published public private(set) var lastError: String?

    private var recorder: AVAudioRecorder?
    private var recordingURL: URL?
    private let synthesizer = AVSpeechSynthesizer()

    public override init() {
        super.init()
    }

    public func requestMicrophonePermission() async -> Bool {
        await withCheckedContinuation { continuation in
            AVAudioSession.sharedInstance().requestRecordPermission { granted in
                continuation.resume(returning: granted)
            }
        }
    }

    /// Starts recording 16 kHz mono 16-bit PCM WAV to a temporary file.
    public func startRecording() async -> Bool {
        guard !isRecording else { return true }
        let allowed = await requestMicrophonePermission()
        guard allowed else {
            lastError = "Microphone permission denied on Apple Watch."
            return false
        }

        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord, mode: .spokenAudio, options: [.duckOthers])
            try session.setActive(true)

            let fileURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("astra-watch-ptt-\(UUID().uuidString).wav")
            let settings: [String: Any] = [
                AVFormatIDKey: Int(kAudioFormatLinearPCM),
                AVSampleRateKey: 16_000.0,
                AVNumberOfChannelsKey: 1,
                AVLinearPCMBitDepthKey: 16,
                AVLinearPCMIsBigEndianKey: false,
                AVLinearPCMIsFloatKey: false,
            ]
            let rec = try AVAudioRecorder(url: fileURL, settings: settings)
            rec.prepareToRecord()
            // Cap recording duration at 60 seconds (~1.92 MiB at 16 kHz mono 16-bit PCM).
            guard rec.record(forDuration: 60.0) else {
                lastError = "Could not start Apple Watch microphone."
                return false
            }
            recorder = rec
            recordingURL = fileURL
            isRecording = true
            lastError = nil
            return true
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    /// Stops recording and returns the WAV bytes (capped at `StationRequests.maxVoiceBytes`).
    public func stopRecording() -> Data? {
        guard let rec = recorder else {
            isRecording = false
            return nil
        }
        rec.stop()
        recorder = nil
        isRecording = false

        guard let url = recordingURL else { return nil }
        recordingURL = nil
        defer { try? FileManager.default.removeItem(at: url) }

        guard let data = try? Data(contentsOf: url),
              !data.isEmpty,
              data.count <= StationRequests.maxVoiceBytes
        else {
            lastError = "Recording empty or exceeded 2 MiB limit."
            return nil
        }
        return data
    }

    /// Reads Astra's short Push-to-Talk reply aloud through the Apple Watch speaker/AirPods.
    public func speakReply(_ text: String) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        if synthesizer.isSpeaking {
            synthesizer.stopSpeaking(at: .immediate)
        }
        let utterance = AVSpeechUtterance(string: String(clean.prefix(400)))
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        isSpeaking = true
        synthesizer.speak(utterance)
    }

    public func stopSpeaking() {
        synthesizer.stopSpeaking(at: .immediate)
        isSpeaking = false
    }
}
#endif
