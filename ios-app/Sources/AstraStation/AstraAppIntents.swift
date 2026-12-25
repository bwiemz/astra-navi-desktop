#if os(iOS) && canImport(AppIntents)
import AppIntents
import AstraStationCore
import Foundation
#if canImport(WidgetKit)
import WidgetKit
#endif

public extension Notification.Name {
    /// Posted when `StartVoicePttIntent` (from WidgetKit, Control Center, Lock Screen, or Action Button)
    /// opens the app to talk to her.
    static let astraStartVoicePttRequested = Notification.Name("app.astranavi.station.startVoicePttRequested")
}

private enum AstraIntentStationConfig {
    static let droppedWords = "This phone is no longer paired with that PC, so this was neither sent nor kept."

    /// Loads non-secret Station pairing metadata (`astra_station_url`, `astra_station_cert_sha256`)
    /// into `StationCredentialStore.shared` before running an intent over pinned TLS, and returns
    /// that pairing: iOS may have started the app for this alone.
    static func paired() async -> PairedStation {
        let shared = UserDefaults(suiteName: CompanionWidgetSnapshot.appGroupSuite)
        let address =
            shared?.string(forKey: "astra_station_url")
            ?? UserDefaults.standard.string(forKey: "astra_station_url")
            ?? ""
        let pinHex =
            shared?.string(forKey: "astra_station_cert_sha256")
            ?? UserDefaults.standard.string(forKey: "astra_station_cert_sha256")
            ?? ""
        await StationCredentialStore.shared.setStation(address: address, pinHex: pinHex)
        return await StationCredentialStore.shared.paired
    }
}

/// Tells the system that there are intents in this package. The app and the widget extension
/// each name it in a package of their own (`AppEntries/`).
@available(iOS 17.0, *)
public struct AstraStationIntents: AppIntentsPackage {}

@available(iOS 16.0, *)
public struct AskAstraIntent: AppIntent {
    public static var title: LocalizedStringResource = "Ask Astra Navi"
    public static var description = IntentDescription(
        "Sends her a message over your own PC, or keeps it on this phone until Astra is open here and your PC answers."
    )

    /// While the phone is locked neither the queue's file nor the way in to the PC can be read:
    /// nothing could be kept or sent then.
    public static var authenticationPolicy: IntentAuthenticationPolicy { .requiresLocalDeviceAuthentication }

    @Parameter(title: "Prompt")
    public var prompt: String

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        let station = await AstraIntentStationConfig.paired()
        // Sent only as the app itself would send it: to the paired Station's pinned
        // certificate, as the paired device, under the session of whoever signed in on the
        // Station's page while the app has been open. Without one it stays queued.
        guard let (fate, flushed) = await OfflineOutboxQueue.shared.tell(prompt, for: station) else {
            return .result(dialog: "Say what Astra should hear.")
        }
        // What the station refused for good is dropped from the queue, and what it held
        // back for a sign-in is still queued: both are said here.
        var said: [String] = []
        switch fate {
        case .sent:
            said.append("Sent to Astra.")
        case .waits where flushed.heldBack == nil:
            said.append("Kept on this phone. Open Astra once your PC is back: it goes out when you are signed in.")
        case .dropped:
            said.append(AstraIntentStationConfig.droppedWords)
        case .waits, .refused:
            break
        }
        // Held back is what waits. Nothing does once the pairing is over.
        if let notice = fate == .dropped ? flushed.refusalSummary : flushed.notice { said.append(notice) }
        let message = said.joined(separator: "\n")
        return .result(dialog: "\(message)")
    }
}

@available(iOS 16.0, *)
public struct QuickVoiceNoteIntent: AppIntent {
    public static var title: LocalizedStringResource = "Note for Astra"
    public static var description = IntentDescription("Keeps a note on this phone until she can be told.")

    /// While the phone is locked neither the queue's file nor the way in to the PC can be read:
    /// nothing could be kept or sent then.
    public static var authenticationPolicy: IntentAuthenticationPolicy { .requiresLocalDeviceAuthentication }

    @Parameter(title: "Note")
    public var note: String

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        guard !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .result(dialog: "Say what Astra should remember.")
        }
        let station = await AstraIntentStationConfig.paired()
        let told = await OfflineOutboxQueue.shared.tell("Remember note: \(note)", sending: false, for: station)
        guard told?.fate == .waits else {
            return .result(dialog: "\(AstraIntentStationConfig.droppedWords)")
        }
        return .result(dialog: "Kept on this phone. She hears about it when you are signed in.")
    }
}

/// Opens the app to talk to her, from interactive WidgetKit, iOS 18 Control Center, Lock Screen
/// controls, or Action Button. Whether she listens at once is the page's to say, so nothing here
/// promises it. Never approves `pcOnly` actions.
@available(iOS 16.0, *)
public struct StartVoicePttIntent: AppIntent {
    public static var title: LocalizedStringResource = "Talk to Astra"
    public static var description = IntentDescription(
        "Opens Astra on her page, where you can talk to her once you are signed in."
    )
    public static var openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        // The app may only be starting: the wish waits for its page, for a short while.
        await MainActor.run {
            AstraTalkWish.pending.ask()
            NotificationCenter.default.post(name: .astraStartVoicePttRequested, object: nil)
        }
        return .result(dialog: "Opening Astra.")
    }
}

/// Background-safe Bearer-only status refresh for interactive WidgetKit, Siri, and Lock Screen.
/// Surfaces mission progress and pending counts cleanly without exposing private prose or
/// ever approving `pcOnly` items from the Lock Screen.
@available(iOS 16.0, *)
public struct QuickMissionStatusIntent: AppIntent {
    public static var title: LocalizedStringResource = "What is Astra doing?"
    public static var description = IntentDescription(
        "Asks your PC what she is working on and whether she needs your OK."
    )
    public static var openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        let station = await AstraIntentStationConfig.paired()
        let client = WatchApprovalClient()
        let outcome = await client.fetchCompanionState(requireSession: false, using: station)

        switch outcome {
        case let .ok(state):
            let pendingHandoff: PendingHandoffCard?
            if case let .ok(handoffResp) = await client.fetchPendingHandoff(using: station) {
                pendingHandoff = handoffResp.pending
            } else {
                pendingHandoff = nil
            }
            let snapshot = CompanionWidgetSnapshot(from: state, pendingHandoff: pendingHandoff)
            if await station.isCurrent {
                snapshot.save()
                #if canImport(WidgetKit)
                WidgetCenter.shared.reloadAllTimelines()
                #endif
            }
            if snapshot.pendingRecoveryCount > 0, snapshot.pendingRecoveryPcOnly {
                return .result(dialog: "She found a way on. Answer this at your PC.")
            }
            if snapshot.pendingApprovalsCount > 0 {
                return .result(
                    dialog: "Astra needs your OK. Open the app to see for what."
                )
            }
            if let title = snapshot.activeMissionTitle {
                return .result(
                    dialog: "She is working on \(title): \(snapshot.activeMissionDoneSteps) of \(snapshot.activeMissionTotalSteps) steps done."
                )
            }
            return .result(dialog: "She's here. Nothing is waiting for you.")
        case .unpaired:
            return .result(dialog: "\(OfflineOutboxQueue.notPairedNotice)")
        case let .signInRequired(reason):
            return .result(dialog: "\(reason)")
        case let .refused(_, reason):
            return .result(dialog: "\(reason)")
        case .unreachable:
            return .result(dialog: "Your PC didn't answer. It may be off or asleep.")
        }
    }
}

/// Toggles Hands-Off / Manual Do-Not-Disturb pause (`POST /api/companion/dnd`) over pinned TLS.
/// Safe for Lock Screen & Control Center — strictly NEVER triggers `pcOnly` approvals.
@available(iOS 16.0, *)
public struct ToggleHandsOffPauseIntent: AppIntent {
    public static var title: LocalizedStringResource = "Quiet, please"
    public static var description = IntentDescription(
        "Tells Astra to keep quiet, or lets her speak up again. It never answers a question of hers."
    )
    public static var openAppWhenRun: Bool = false

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        let station = await AstraIntentStationConfig.paired()
        guard let credentials = await station.credentials() else {
            return .result(dialog: "\(OfflineOutboxQueue.notPairedNotice)")
        }
        guard credentials.session != nil else {
            return .result(dialog: "Open Astra and sign in first.")
        }

        let currentSnapshot = CompanionWidgetSnapshot.load()
        let nextPaused = !currentSnapshot.dndActive
        guard let request = StationRequests.post(
            path: StationRequests.companionDndPath,
            json: ["manualDnd": nextPaused],
            credentials: credentials
        ) else {
            return .result(dialog: "Open Astra and sign in first.")
        }

        let pinnedSession = StationTransport.pinned.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        do {
            let (data, response) = try await pinnedSession.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .result(dialog: "Your PC answered in a way Astra doesn't know.")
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
                if await station.isCurrent {
                    updated.save()
                    #if canImport(WidgetKit)
                    WidgetCenter.shared.reloadAllTimelines()
                    #endif
                }
                return .result(dialog: nextPaused ? "She keeps quiet now." : "She speaks up again.")
            }
            if http.statusCode == 401 {
                return .result(dialog: "Open Astra and sign in first.")
            }
            let message = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["error"] as? String
            let fallbackMessage = message ?? "Your PC said no (\(http.statusCode))."
            return .result(dialog: "\(fallbackMessage)")
        } catch {
            return .result(dialog: "Your PC didn't answer. It may be off or asleep.")
        }
    }
}

// The device token is in the app's Keychain and the session in the app's memory: a widget's
// button has to run in the app, not in the widget's process. This is how iOS is told so.
@available(iOS 16.4, *)
@available(iOSApplicationExtension, unavailable)
extension QuickMissionStatusIntent: ForegroundContinuableIntent {}

@available(iOS 16.4, *)
@available(iOSApplicationExtension, unavailable)
extension ToggleHandsOffPauseIntent: ForegroundContinuableIntent {}
#endif
