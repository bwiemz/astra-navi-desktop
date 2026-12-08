import Foundation

/// Canonical authentication method tracked by desktop `StationAccount` (`src/core/stationAccount.ts`).
public enum StationAuthMethod: String, Codable, Equatable, Sendable {
    case biometric
    case passphrase
}

/// Wire payload returned by `POST /unlock` and `POST /sign-in`.
/// Matches `src/core/station.ts` (`signInRoute`).
public struct StationUnlockResponse: Codable, Equatable, Sendable {
    public let session: String
    public let unlock: Bool
    public let authMethod: StationAuthMethod
    public let freshAuthAt: Int64
    public let freshAuthMaxAgeMs: Int

    enum CodingKeys: String, CodingKey {
        case session
        case unlock
        case authMethod
        case freshAuthAt
        case freshAuthMaxAgeMs
    }

    public init(
        session: String,
        unlock: Bool = true,
        authMethod: StationAuthMethod = .biometric,
        freshAuthAt: Int64,
        freshAuthMaxAgeMs: Int = BiometricStepUpPolicy.defaultFreshAuthMaxAgeMs
    ) {
        self.session = session
        self.unlock = unlock
        self.authMethod = authMethod
        self.freshAuthAt = freshAuthAt
        self.freshAuthMaxAgeMs = freshAuthMaxAgeMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        session = try c.decode(String.self, forKey: .session)
        unlock = try c.decodeIfPresent(Bool.self, forKey: .unlock) ?? true
        authMethod = try c.decodeIfPresent(StationAuthMethod.self, forKey: .authMethod) ?? .biometric
        if let v = try? c.decodeIfPresent(Int64.self, forKey: .freshAuthAt) {
            freshAuthAt = v
        } else if let d = try? c.decodeIfPresent(Double.self, forKey: .freshAuthAt) {
            freshAuthAt = Int64(d)
        } else {
            freshAuthAt = Int64(Date().timeIntervalSince1970 * 1000)
        }
        freshAuthMaxAgeMs =
            try c.decodeIfPresent(Int.self, forKey: .freshAuthMaxAgeMs)
            ?? BiometricStepUpPolicy.defaultFreshAuthMaxAgeMs
    }
}

/// Outcome of refreshing fresh biometric verification via `POST /unlock { key }`.
public enum BiometricStepUpOutcome: Equatable, Sendable {
    case refreshed(
        session: String,
        authMethod: StationAuthMethod,
        freshAuthAt: Int64,
        freshAuthMaxAgeMs: Int
    )
    case missingUnlockKey
    /// The Station rejected the unlock key with `401` (password changed or key revoked);
    /// the revoked key has already been purged from the Keychain (`SecretStore`).
    case revokedUnlockKey(String)
    case unpaired
    case rateLimited(String)
    case refused(status: Int, reason: String)
    case unreachable(String)
}

/// Tracks fresh biometric / passphrase presence (`<= 5m` / `300_000 ms`) and orchestrates
/// `POST /unlock { key }` refresh on `401 { need: "fresh-biometric" }`.
///
/// Security invariants:
/// - Unlock keys are stored ONLY in `SecretStore` (iOS/watchOS Keychain,
///   `kSecAttrAccessibleWhenUnlockedThisDeviceOnly`), NEVER in `UserDefaults`.
/// - On `401` unlock failure, the revoked unlock key is immediately purged from `SecretStore`.
/// - Freshness window is strictly bounded to `<= 300_000 ms` (5 minutes), matching
///   `FRESH_AUTH_MAX_AGE_MS` in desktop `src/core/stationAccount.ts`.
public actor BiometricStepUpPolicy {
    /// Hard maximum freshness window in milliseconds (`5 * 60_000 = 300_000 ms`).
    public static let defaultFreshAuthMaxAgeMs = 300_000
    /// `need` discriminator sent by `Station` with `401` when fresh biometric proof expired.
    public static let needsFreshBiometric = "fresh-biometric"
    /// Keychain account name for the device biometric unlock key (never written to `UserDefaults`).
    public static let unlockKeySecretName = "biometric-unlock-key"
    /// Valid unlock key length matching `StationAccount.unlock` (`^[A-Za-z0-9_-]{40,50}$`).
    public static let unlockKeyLength = 40 ... 50

    /// Shared app policy backed by `KeychainSecretStore`.
    public static let shared = BiometricStepUpPolicy(secrets: KeychainSecretStore())

    private let secrets: any SecretStore
    public private(set) var authMethod: StationAuthMethod?
    public private(set) var freshAuthAt: Int64?
    public private(set) var freshAuthMaxAgeMs: Int

    public init(
        secrets: any SecretStore,
        freshAuthMaxAgeMs: Int = BiometricStepUpPolicy.defaultFreshAuthMaxAgeMs
    ) {
        self.secrets = secrets
        self.freshAuthMaxAgeMs = Self.clampedMaxAgeMs(freshAuthMaxAgeMs)
    }

    private static func clampedMaxAgeMs(_ value: Int) -> Int {
        max(1_000, min(value, defaultFreshAuthMaxAgeMs))
    }

    /// Validates that `key` has the exact URL-safe shape accepted by `StationAccount.unlock`.
    public static func isValidUnlockKey(_ key: String) -> Bool {
        StationSecretShape.isURLSafe(key, length: unlockKeyLength)
    }

    /// Parses a `401 { need: "fresh-biometric", maxAgeMs }` Station response and returns `maxAgeMs`,
    /// or `nil` if the response is not a fresh-biometric step-up challenge.
    public static func parseFreshBiometricChallenge(status: Int, data: Data) -> Int? {
        guard status == 401,
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let need = obj["need"] as? String,
              need == needsFreshBiometric
        else {
            return nil
        }
        if let maxAge = obj["maxAgeMs"] as? Int, maxAge > 0 {
            return clampedMaxAgeMs(maxAge)
        }
        if let maxAgeNum = obj["maxAgeMs"] as? NSNumber, maxAgeNum.intValue > 0 {
            return clampedMaxAgeMs(maxAgeNum.intValue)
        }
        return defaultFreshAuthMaxAgeMs
    }

    /// Records a verified authentication timestamp (`biometric` or `passphrase`).
    public func recordAuth(
        method: StationAuthMethod,
        freshAuthAt: Int64,
        maxAgeMs: Int = BiometricStepUpPolicy.defaultFreshAuthMaxAgeMs
    ) {
        self.authMethod = method
        self.freshAuthAt = freshAuthAt
        self.freshAuthMaxAgeMs = Self.clampedMaxAgeMs(maxAgeMs)
    }

    /// Clears in-memory fresh-auth state (e.g. on sign-out or Station change).
    /// Does not remove the Keychain unlock key unless `purgeUnlockKey()` is called.
    public func clearFreshAuth() {
        authMethod = nil
        freshAuthAt = nil
    }

    /// True iff `freshAuthAt` is recorded and `0 <= nowMs - freshAuthAt <= min(freshAuthMaxAgeMs, 300_000)`.
    public func isFresh(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Bool {
        guard let verifiedAt = freshAuthAt else { return false }
        let elapsed = nowMs - verifiedAt
        let maxWindow = Int64(Self.clampedMaxAgeMs(freshAuthMaxAgeMs))
        return elapsed >= 0 && elapsed <= maxWindow
    }

    /// Remaining fresh-auth milliseconds (`0` when stale or unauthenticated).
    public func remainingFreshMs(nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)) -> Int64 {
        guard let verifiedAt = freshAuthAt else { return 0 }
        let elapsed = nowMs - verifiedAt
        let maxWindow = Int64(Self.clampedMaxAgeMs(freshAuthMaxAgeMs))
        guard elapsed >= 0, elapsed <= maxWindow else { return 0 }
        return maxWindow - elapsed
    }

    // MARK: - Keychain Unlock Key Management (Zero UserDefaults)

    /// True when a syntactically valid unlock key is stored in the Keychain (`SecretStore`).
    public func hasStoredUnlockKey() -> Bool {
        guard let stored = secrets.read(Self.unlockKeySecretName) else { return false }
        return Self.isValidUnlockKey(stored)
    }

    /// Reads the stored unlock key from the Keychain (`SecretStore`).
    /// Callers on iOS MUST gate calls to this method behind `LAContext` biometric verification.
    public func readStoredUnlockKey() -> String? {
        guard let stored = secrets.read(Self.unlockKeySecretName),
              Self.isValidUnlockKey(stored)
        else {
            return nil
        }
        return stored
    }

    /// Stores a device unlock key returned by `POST /unlock-key` in the Keychain (`SecretStore`).
    @discardableResult
    public func storeUnlockKey(_ rawKey: String) -> Bool {
        let key = rawKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard Self.isValidUnlockKey(key) else { return false }
        return secrets.write(key, for: Self.unlockKeySecretName)
    }

    /// Permanently removes the stored unlock key from the Keychain (`SecretStore`) and clears
    /// in-memory fresh-auth timestamps.
    @discardableResult
    public func purgeUnlockKey() -> Bool {
        clearFreshAuth()
        return secrets.remove(Self.unlockKeySecretName)
    }

    // MARK: - Live Station Step-Up (`POST /unlock`)

    /// Refreshes `freshAuthAt` (or opens a fresh biometric session) via `POST /unlock { key }`
    /// over SHA-256 pinned TLS.
    ///
    /// - If the Station returns `200`, records `authMethod`, `freshAuthAt`, and `freshAuthMaxAgeMs`
    ///   and notifies `onSessionUpdated` with the active session + device token.
    /// - If the Station returns `401`, immediately **purges** the revoked unlock key from the
    ///   Keychain (`SecretStore`) and returns `.revokedUnlockKey(reason)`.
    public func refreshFreshAuth(
        unlockKey: String? = nil,
        using source: any StationSessionSource,
        onSessionUpdated: (@Sendable (StationPageBridge.HandOver) async -> Void)? = nil,
        transport: StationTransport = .pinned
    ) async -> BiometricStepUpOutcome {
        guard let credentials = await source.credentials() else {
            return .unpaired
        }
        let candidateKey = (unlockKey ?? secrets.read(Self.unlockKeySecretName))?
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let key = candidateKey, Self.isValidUnlockKey(key) else {
            return .missingUnlockKey
        }

        // `POST /unlock` is in `ACCOUNT_ROUTES`: requires Bearer device token, and optionally
        // carries `X-Session` so the Station refreshes `freshAuthAt` in place on the active session.
        guard let request = StationRequests.post(
            path: StationRequests.unlockPath,
            json: ["key": key],
            credentials: credentials,
            requireSession: false
        ) else {
            return .unpaired
        }

        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }

        do {
            let (data, response) = try await pinnedSession.data(for: request)
            guard let http = response as? HTTPURLResponse else {
                return .unreachable("Invalid HTTP response from Station.")
            }

            if (200 ..< 300).contains(http.statusCode) {
                guard let decoded = try? JSONDecoder().decode(StationUnlockResponse.self, from: data),
                      StationSecretShape.isSession(decoded.session)
                else {
                    return .refused(status: http.statusCode, reason: "Could not decode /unlock response.")
                }
                let clampedMaxAge = Self.clampedMaxAgeMs(decoded.freshAuthMaxAgeMs)
                recordAuth(
                    method: decoded.authMethod,
                    freshAuthAt: decoded.freshAuthAt,
                    maxAgeMs: clampedMaxAge
                )
                if let onSessionUpdated {
                    await onSessionUpdated(
                        StationPageBridge.HandOver(
                            session: decoded.session,
                            deviceToken: credentials.deviceToken
                        )
                    )
                }
                return .refreshed(
                    session: decoded.session,
                    authMethod: decoded.authMethod,
                    freshAuthAt: decoded.freshAuthAt,
                    freshAuthMaxAgeMs: clampedMaxAge
                )
            }

            let reason = OfflineOutboxQueue.refusalReason(from: data, status: http.statusCode)
            if http.statusCode == 401 {
                // Fail-closed: purge revoked/rejected unlock key from Keychain immediately.
                _ = purgeUnlockKey()
                return .revokedUnlockKey(reason)
            }
            if http.statusCode == 429 {
                return .rateLimited(reason)
            }
            return .refused(status: http.statusCode, reason: reason)
        } catch {
            return .unreachable(error.localizedDescription)
        }
    }
}
