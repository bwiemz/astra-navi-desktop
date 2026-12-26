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
    /// Called when a recording reached its longest time and ended by itself.
    public var onTimeUp: (@MainActor () -> Void)?

    private var recorder: AVAudioRecorder?
    private var recordingURL: URL?
    private let synthesizer = AVSpeechSynthesizer()
    /// What she is saying at the moment.
    private var utterance: AVSpeechUtterance?

    public override init() {
        super.init()
        synthesizer.delegate = self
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
        stopSpeaking()
        let allowed = await requestMicrophonePermission()
        guard allowed else {
            lastError = "Astra may not use the microphone. Allow it in the watch's Settings."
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
            rec.delegate = self
            rec.prepareToRecord()
            // Cap recording duration at 60 seconds (~1.92 MiB at 16 kHz mono 16-bit PCM).
            guard rec.record(forDuration: 60.0) else {
                lastError = "The microphone didn't start. Try again."
                giveSoundBack()
                return false
            }
            recorder = rec
            recordingURL = fileURL
            isRecording = true
            lastError = nil
            return true
        } catch {
            lastError = "The microphone didn't start. Try again."
            giveSoundBack()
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
        giveSoundBack()

        guard let url = recordingURL else { return nil }
        recordingURL = nil
        defer { try? FileManager.default.removeItem(at: url) }

        guard let data = try? Data(contentsOf: url),
              !data.isEmpty,
              data.count <= StationRequests.maxVoiceBytes
        else {
            lastError = "Nothing was heard. Try again."
            return nil
        }
        return data
    }

    /// Reads Astra's short Push-to-Talk reply aloud through the Apple Watch speaker/AirPods.
    public func speakReply(_ text: String) {
        let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty, !isRecording else { return }
        stopSpeaking()
        // The category of a recording is heard in Silent Mode too. This one is not.
        try? AVAudioSession.sharedInstance().setCategory(.soloAmbient)
        let utterance = AVSpeechUtterance(string: String(clean.prefix(400)))
        utterance.rate = AVSpeechUtteranceDefaultSpeechRate
        self.utterance = utterance
        isSpeaking = true
        synthesizer.speak(utterance)
    }

    public func stopSpeaking() {
        guard utterance != nil else { return }
        synthesizer.stopSpeaking(at: .immediate)
        speakingEnded()
    }

    private func speakingEnded() {
        utterance = nil
        isSpeaking = false
        giveSoundBack()
    }

    /// The end of an earlier answer says nothing about the one that is being read now.
    private func speakingEnded(_ which: ObjectIdentifier) {
        guard let utterance, ObjectIdentifier(utterance) == which else { return }
        speakingEnded()
    }

    /// Music that was turned down or stopped for the two of them comes back.
    private func giveSoundBack() {
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }

    private func recordingEnded(_ which: ObjectIdentifier) {
        guard isRecording, let recorder, ObjectIdentifier(recorder) == which else { return }
        onTimeUp?()
    }
}

extension WatchAudioBridge: AVAudioRecorderDelegate {
    nonisolated public func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
        let which = ObjectIdentifier(recorder)
        Task { @MainActor [weak self] in self?.recordingEnded(which) }
    }
}

extension WatchAudioBridge: AVSpeechSynthesizerDelegate {
    nonisolated public func speechSynthesizer(
        _ synthesizer: AVSpeechSynthesizer,
        didFinish utterance: AVSpeechUtterance
    ) {
        let which = ObjectIdentifier(utterance)
        Task { @MainActor [weak self] in self?.speakingEnded(which) }
    }
}
#endif
