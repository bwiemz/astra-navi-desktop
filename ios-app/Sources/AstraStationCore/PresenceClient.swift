import CryptoKit
import Foundation

/// Whether the phone is at home, worked out on the phone. What it looks at (the router, the one
/// chosen as home, the PC's Bluetooth) stays there: only the answer is ever sent.
public enum HomeCheck {
    /// - Parameters:
    ///   - router: what `PresenceClient.hashBSSID` makes of the router the phone is connected to.
    ///     Nil when iOS doesn't name it.
    ///   - home: the same of the router chosen as home. Nil while none is: any Wi-Fi counts then.
    /// - Returns: `.unknown` when the phone can't tell. Nothing is sent then: a PC that locks when
    ///   its owner is away must not be told so by a guess.
    public static func state(
        isOnWifi: Bool,
        router: String?,
        home: String?,
        isPCNear: Bool
    ) -> PresenceState {
        if isPCNear { return .home }
        guard isOnWifi else { return .away }
        guard let home, !home.isEmpty else { return .home }
        guard let router else { return .unknown }
        return router == home ? .home : .away
    }
}

/// Wire request body for `POST /api/phone/presence` matching the Companion API Contract. This is
/// all the PC is told: the switch in the app, `README.md` and `docs/PRIVACY_POLICY.md` list it.
public struct PresenceReportPayload: Codable, Equatable, Sendable {
    public let state: PresenceState
    public let source: PresenceSource
    public let deviceName: String
    /// Epoch milliseconds when the reading was observed.
    public let timestamp: Int64
    public let immediate: Bool?

    public init(
        state: PresenceState,
        source: PresenceSource,
        deviceName: String,
        timestamp: Int64,
        immediate: Bool? = nil
    ) {
        self.state = state
        self.source = source
        self.deviceName = deviceName
        self.timestamp = timestamp
        self.immediate = immediate
    }

    public func toJSONObject() -> [String: Any] {
        var obj: [String: Any] = [
            "state": state.rawValue,
            "source": source.rawValue,
            "deviceName": deviceName,
            "timestamp": timestamp,
        ]
        if let immediate { obj["immediate"] = immediate }
        return obj
    }
}

/// Wire response body from `POST /api/phone/presence`.
public struct PresenceReportResponse: Codable, Equatable, Sendable {
    public let ok: Bool
    public let state: String
    public let previousState: String?
    public let changed: Bool
    public let pendingTransition: Bool
    public let action: String
    public let locked: Bool
    public let welcomeBack: WelcomeBackSummary?
    public let at: String?

    enum CodingKeys: String, CodingKey {
        case ok
        case state
        case previousState
        case changed
        case pendingTransition
        case action
        case locked
        case welcomeBack
        case at
    }

    public init(
        ok: Bool,
        state: String,
        previousState: String? = nil,
        changed: Bool,
        pendingTransition: Bool = false,
        action: String,
        locked: Bool = false,
        welcomeBack: WelcomeBackSummary? = nil,
        at: String? = nil
    ) {
        self.ok = ok
        self.state = state
        self.previousState = previousState
        self.changed = changed
        self.pendingTransition = pendingTransition
        self.action = action
        self.locked = locked
        self.welcomeBack = welcomeBack
        self.at = at
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        ok = try c.decodeIfPresent(Bool.self, forKey: .ok) ?? false
        state = try c.decodeIfPresent(String.self, forKey: .state) ?? "unknown"
        previousState = try c.decodeIfPresent(String.self, forKey: .previousState)
        changed = try c.decodeIfPresent(Bool.self, forKey: .changed) ?? false
        pendingTransition = try c.decodeIfPresent(Bool.self, forKey: .pendingTransition) ?? false
        action = try c.decodeIfPresent(String.self, forKey: .action) ?? "none"
        locked = try c.decodeIfPresent(Bool.self, forKey: .locked) ?? false
        welcomeBack = try c.decodeIfPresent(WelcomeBackSummary.self, forKey: .welcomeBack)
        at = try c.decodeIfPresent(String.self, forKey: .at)
    }
}

/// Outcome of reporting Home/Away presence to the paired Station.
public enum PresenceReportOutcome: Equatable, Sendable {
    case reported(PresenceReportResponse)
    case deduplicated
    case unpaired
    case disabled
    case rejected(status: Int, reason: String)
    case unreachable(String)
}

/// Sends Home/Away presence updates to `POST /api/phone/presence` over a TLS-pinned session, with
/// duplicate-report suppression.
public actor PresenceClient {
    private let minRepeatIntervalMs: Int64
    private var lastSentState: PresenceState?
    private var lastSentAtMs: Int64?

    public init(minRepeatIntervalMs: Int64 = 15_000) {
        self.minRepeatIntervalMs = max(0, minRepeatIntervalMs)
    }

    /// Normalizes a Wi-Fi BSSID (`AA:BB:CC:DD:EE:FF`) and returns its 64-hex SHA-256 digest: what
    /// the phone keeps of the home router and compares (`HomeCheck`). It never leaves the phone.
    /// Whoever has the hash can find the address again, so it is no less private than that.
    public static func hashBSSID(_ rawBssid: String) -> String? {
        let trimmed = rawBssid.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !trimmed.isEmpty else { return nil }
        let parts = trimmed.split(separator: ":")
        let normalized: String
        if parts.count == 6, parts.allSatisfy({ $0.count <= 2 && $0.allSatisfy(\.isHexDigit) }) {
            normalized = parts.map { $0.count == 1 ? "0\($0)" : String($0) }.joined(separator: ":")
        } else {
            normalized = trimmed
        }
        return SHA256.hash(data: Data(normalized.utf8))
            .map { String(format: "%02x", $0) }
            .joined()
    }

    /// Resets deduplication state (e.g. after re-pairing).
    public func reset() {
        lastSentState = nil
        lastSentAtMs = nil
    }

    /// Reports a Home or Away transition using `Bearer` authentication (no `X-Session` needed
    /// for background presence, matching `POST /api/phone/presence`).
    public func report(
        state: PresenceState,
        source: PresenceSource,
        deviceName: String,
        timestampMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000),
        immediate: Bool? = nil,
        using credentialsSource: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> PresenceReportOutcome {
        guard state == .home || state == .away else {
            return .rejected(status: 400, reason: "Presence state must be home or away.")
        }
        if immediate != true,
           let lastState = lastSentState,
           let lastAt = lastSentAtMs,
           lastState == state,
           timestampMs - lastAt < minRepeatIntervalMs
        {
            return .deduplicated
        }
        guard let credentials = await credentialsSource.credentials() else {
            return .unpaired
        }
        let cleanName = String(
            deviceName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(60)
        )
        let effectiveName = cleanName.isEmpty ? "iPhone" : cleanName
        let payload = PresenceReportPayload(
            state: state,
            source: source,
            deviceName: effectiveName,
            timestamp: timestampMs,
            immediate: immediate
        )
        guard let request = StationRequests.post(
            path: StationRequests.phonePresencePath,
            json: payload.toJSONObject(),
            credentials: credentials,
            requireSession: false
        ) else {
            return .unpaired
        }

        let session = transport.makeSession(credentials.pin)
        defer { session.finishTasksAndInvalidate() }

        do {
            let (data, response) = try await session.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .unreachable("Invalid response from Station.")
            }
            if (200 ..< 300).contains(http.statusCode) {
                let decoded = (try? JSONDecoder().decode(PresenceReportResponse.self, from: data))
                    ?? PresenceReportResponse(ok: true, state: state.rawValue, changed: false, action: "none")
                lastSentState = state
                lastSentAtMs = timestampMs
                return .reported(decoded)
            }
            if http.statusCode == 403 {
                return .disabled
            }
            let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
            return .rejected(status: http.statusCode, reason: reason)
        } catch {
            return .unreachable(error.localizedDescription)
        }
    }
}
