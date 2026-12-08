#if os(iOS) && canImport(AppIntents)
import AppIntents
import AstraStationCore
import Foundation
#if canImport(WidgetKit)
import WidgetKit
#endif

public extension Notification.Name {
    /// Posted when `StartVoicePttIntent` (from WidgetKit, Control Center, Lock Screen, or Action Button)
    /// opens Astra Station requesting an immediate voice Push-to-Talk session.
    static let astraStartVoicePttRequested = Notification.Name("app.astranavi.station.startVoicePttRequested")
}

private enum AstraIntentStationConfig {
    /// Loads non-secret Station pairing metadata (`astra_station_url`, `astra_station_cert_sha256`)
    /// into `StationCredentialStore.shared` before running an intent over pinned TLS.
    static func syncAddressAndPin(into store: StationCredentialStore) async {
        let shared = UserDefaults(suiteName: CompanionWidgetSnapshot.appGroupSuite)
        let address =
            shared?.string(forKey: "astra_station_url")
            ?? UserDefaults.standard.string(forKey: "astra_station_url")
            ?? ""
        let pinHex =
            shared?.string(forKey: "astra_station_cert_sha256")
            ?? UserDefaults.standard.string(forKey: "astra_station_cert_sha256")
            ?? ""
        await store.setStation(address: address, pinHex: pinHex)
    }
}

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

/// Opens Astra Station directly into local voice Push-to-Talk from interactive WidgetKit,
/// iOS 18 Control Center, Lock Screen controls, or Action Button. Never approves `pcOnly` actions.
@available(iOS 16.0, *)
public struct StartVoicePttIntent: AppIntent {
    public static var title: LocalizedStringResource = "Talk to Astra"
    public static var description = IntentDescription(
        "Opens Astra Station to start a local voice Push-to-Talk turn over pinned TLS."
    )
    public static var openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        await MainActor.run {
            NotificationCenter.default.post(name: .astraStartVoicePttRequested, object: nil)
        }
        return .result(dialog: "Opening Astra Station voice push-to-talk.")
    }
}

/// Background-safe Bearer-only status refresh for interactive WidgetKit, Siri, and Lock Screen.
/// Surfaces mission progress and pending counts cleanly without exposing private prose or
/// ever approving `pcOnly` items from the Lock Screen.
@available(iOS 16.0, *)
public struct QuickMissionStatusIntent: AppIntent {
    public static var title: LocalizedStringResource = "Check Astra Mission Status"
    public static var description = IntentDescription(
        "Refreshes Astra's current mission status and widget snapshot from your paired PC over pinned TLS."
    )
    public static var openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        let store = StationCredentialStore.shared
        await AstraIntentStationConfig.syncAddressAndPin(into: store)
        let client = WatchApprovalClient()
        let outcome = await client.fetchCompanionState(requireSession: false, using: store)

        switch outcome {
        case let .ok(state):
            let pendingHandoff: PendingHandoffCard?
            if case let .ok(handoffResp) = await client.fetchPendingHandoff(using: store) {
                pendingHandoff = handoffResp.pending
            } else {
                pendingHandoff = nil
            }
            let snapshot = CompanionWidgetSnapshot(from: state, pendingHandoff: pendingHandoff)
            snapshot.save()
            #if canImport(WidgetKit)
            WidgetCenter.shared.reloadAllTimelines()
            #endif
            if snapshot.pendingRecoveryCount > 0, snapshot.pendingRecoveryPcOnly {
                return .result(dialog: "Astra has a sensitive recovery waiting. Approve on PC only.")
            }
            if snapshot.pendingApprovalsCount > 0 {
                return .result(
                    dialog: "Astra has \(snapshot.pendingApprovalsCount) mission approval(s) waiting. Open Astra Station to review."
                )
            }
            if let title = snapshot.activeMissionTitle {
                return .result(
                    dialog: "Astra is running \(title) (\(snapshot.activeMissionDoneSteps) of \(snapshot.activeMissionTotalSteps) steps)."
                )
            }
            return .result(dialog: "Astra is \(snapshot.displayStatus.rawValue.lowercased()) (\(snapshot.mood.displayLabel)).")
        case .unpaired:
            return .result(dialog: "\(OfflineOutboxQueue.notPairedNotice)")
        case let .signInRequired(reason):
            return .result(dialog: "\(reason)")
        case let .refused(_, reason):
            return .result(dialog: "\(reason)")
        case .unreachable:
            return .result(dialog: "Paired PC Station is currently unreachable.")
        }
    }
}

/// Toggles Hands-Off / Manual Do-Not-Disturb pause (`POST /api/companion/dnd`) over pinned TLS.
/// Safe for Lock Screen & Control Center — strictly NEVER triggers `pcOnly` approvals.
@available(iOS 16.0, *)
public struct ToggleHandsOffPauseIntent: AppIntent {
    public static var title: LocalizedStringResource = "Toggle Astra Hands-Off Pause"
    public static var description = IntentDescription(
        "Pauses or resumes Astra companion alerts (Manual Do-Not-Disturb) on your paired PC. Never performs approvals."
    )
    public static var openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        let store = StationCredentialStore.shared
        await AstraIntentStationConfig.syncAddressAndPin(into: store)
        guard let credentials = await store.credentials() else {
            return .result(dialog: "\(OfflineOutboxQueue.notPairedNotice)")
        }
        guard credentials.session != nil else {
            return .result(dialog: "Open Astra Station and sign in to toggle Hands-Off pause.")
        }

        let currentSnapshot = CompanionWidgetSnapshot.load()
        let nextPaused = !currentSnapshot.dndActive
        guard let request = StationRequests.post(
            path: StationRequests.companionDndPath,
            json: ["manualDnd": nextPaused],
            credentials: credentials
        ) else {
            return .result(dialog: "Open Astra Station and sign in to toggle Hands-Off pause.")
        }

        let pinnedSession = StationTransport.pinned.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        do {
            let (data, response) = try await pinnedSession.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .result(dialog: "Invalid response from Astra Station.")
            }
            if (200 ..< 300).contains(http.statusCode) {
                let updated = CompanionWidgetSnapshot(
                    mood: currentSnapshot.mood,
                    displayStatus: currentSnapshot.displayStatus,
                    activeMissionTitle: currentSnapshot.activeMissionTitle,
                    activeMissionDoneSteps: currentSnapshot.activeMissionDoneSteps,
                    activeMissionTotalSteps: currentSnapshot.activeMissionTotalSteps,
                    pendingApprovalsCount: currentSnapshot.pendingApprovalsCount,
                    pendingRecoveryCount: currentSnapshot.pendingRecoveryCount,
                    pendingRecoveryPcOnly: currentSnapshot.pendingRecoveryPcOnly,
                    pendingRecoveryStepNumber: currentSnapshot.pendingRecoveryStepNumber,
                    pendingRecoveryAttempt: currentSnapshot.pendingRecoveryAttempt,
                    pendingRecoveryMaxAttempts: currentSnapshot.pendingRecoveryMaxAttempts,
                    pendingHandoffTitle: currentSnapshot.pendingHandoffTitle,
                    pendingHandoffTicketId: currentSnapshot.pendingHandoffTicketId,
                    dndActive: nextPaused,
                    gameName: currentSnapshot.gameName,
                    unreadNotifications: currentSnapshot.unreadNotifications,
                    queuedNotifications: currentSnapshot.queuedNotifications,
                    presenceState: currentSnapshot.presenceState,
                    updatedAt: Date()
                )
                updated.save()
                #if canImport(WidgetKit)
                WidgetCenter.shared.reloadAllTimelines()
                #endif
                return .result(dialog: nextPaused ? "Astra Hands-Off pause enabled." : "Astra Hands-Off pause resumed.")
            }
            if http.statusCode == 401 {
                return .result(dialog: "Open Astra Station and sign in to toggle Hands-Off pause.")
            }
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            let fallbackMessage = message ?? "Station refused Hands-Off pause toggle (HTTP \(http.statusCode))."
            return .result(dialog: "\(fallbackMessage)")
        } catch {
            return .result(dialog: "Could not reach paired PC Station.")
        }
    }
}
#endif
