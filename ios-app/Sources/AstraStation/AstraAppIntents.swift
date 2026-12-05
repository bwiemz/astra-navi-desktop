#if os(iOS) && canImport(AppIntents)
import AppIntents
import AstraStationCore
import Foundation

@available(iOS 16.0, *)
public struct AskAstraIntent: AppIntent {
    public static var title: LocalizedStringResource = "Ask Astra Navi"
    public static var description = IntentDescription(
        "Send a short local request to your paired Astra Navi station or queue it while away."
    )

    @Parameter(title: "Prompt")
    public var prompt: String

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        let outbox = OfflineOutboxQueue.shared
        let saved = await outbox.enqueue(prompt)
        // Sent only as the app itself would send it: to the paired Station's pinned
        // certificate, as the paired device, under the session of whoever signed in on the
        // Station's page while the app has been open. Without one it stays queued.
        let store = StationCredentialStore.shared
        await store.setStation(
            address: UserDefaults.standard.string(forKey: "astra_station_url") ?? "",
            pinHex: UserDefaults.standard.string(forKey: "astra_station_cert_sha256") ?? ""
        )
        let flushed = await outbox.flush(using: store)
        // What the station refused for good is dropped from the queue, and what it held
        // back for a sign-in is still queued: both are said here.
        var said: [String] = []
        if flushed.sent > 0 { said.append("Sent to Astra Navi.") }
        if let notice = flushed.notice { said.append(notice) }
        if !said.isEmpty {
            let message = said.joined(separator: "\n")
            return .result(dialog: "\(message)")
        }
        if saved != nil {
            return .result(dialog: "Queued offline for Astra Navi when back on home Wi-Fi.")
        }
        return .result(dialog: "Please say something to send to Astra Navi.")
    }
}

@available(iOS 16.0, *)
public struct QuickVoiceNoteIntent: AppIntent {
    public static var title: LocalizedStringResource = "Save Quick Note for Astra"
    public static var description = IntentDescription("Queues a quick local note in Astra Station.")

    @Parameter(title: "Note")
    public var note: String

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        _ = await OfflineOutboxQueue.shared.enqueue("Remember note: \(note)")
        return .result(dialog: "Saved note in Astra Station outbox.")
    }
}
#endif
