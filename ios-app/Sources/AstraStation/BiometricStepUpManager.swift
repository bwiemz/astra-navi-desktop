#if os(iOS)
import AstraStationCore
import Combine
import Foundation
import WebKit
#if canImport(LocalAuthentication)
import LocalAuthentication
#endif

/// Local biometric evaluation errors before contacting `POST /unlock`.
public enum BiometricStepUpManagerError: Error, Equatable, Sendable {
    case biometricsUnavailable(String)
    case authenticationFailed(String)
    case missingUnlockKey
}

/// Bridges `window.AstraNaviApp.requestBiometricStepUp()` (and unlock-key helpers) inside the
/// paired Station's `WKWebView` to native Face ID / Touch ID (`LAContext`) + Keychain storage.
///
/// Security invariants:
/// - Injected at `.atDocumentStart`, `forMainFrameOnly: true`.
/// - Every inbound message MUST pass `frameInfo.isMainFrame` AND `StationAddress.isOrigin(...)`.
/// - Every outbound JS callback re-checks the WebView's active `url` origin and JSON-encodes
///   all string arguments so zero script injection is possible.
public enum BiometricStepUpBridge {
    public static let handlerName = "astraBiometricStepUp"

    /// Generates the main-frame user script installed immediately after `StationPageBridge.script`.
    public static func script(biometricsAvailable: Bool, hasStoredKey: Bool) -> String {
        let canBio = biometricsAvailable ? "true" : "false"
        let hasKeyLiteral = hasStoredKey ? "true" : "false"
        return """
        (function () {
          "use strict";
          var state = { canBio: \(canBio), hasKey: \(hasKeyLiteral) };
          window.__astraBiometricState = state;
          function post(payload) {
            try { window.webkit.messageHandlers.\(handlerName).postMessage(payload); }
            catch (e) { /* outside iOS wrapper */ }
          }
          var target = window.AstraNaviApp || {};
          target.canUnlock = function () { return state.canBio === true; };
          target.hasKey = function () { return state.hasKey === true; };
          target.requestBiometricStepUp = function () {
            post({ action: "requestBiometricStepUp" });
          };
          target.unlock = function () {
            post({ action: "unlock" });
          };
          target.keepKey = function (key) {
            if (typeof key === "string" && key.length >= 40) {
              post({ action: "keepKey", key: key });
            } else if (typeof window.astraNaviKeyKept === "function") {
              window.astraNaviKeyKept(false);
            }
          };
          target.forgetKey = function () {
            state.hasKey = false;
            post({ action: "forgetKey" });
          };
          window.AstraNaviApp = target;
        })();
        """
    }

    /// JSON-encodes a single string as a safe JS string literal (`"..."`).
    public static func jsStringLiteral(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let encoded = String(data: data, encoding: .utf8),
              encoded.count >= 2
        else {
            return "\"\""
        }
        return String(encoded.dropFirst().dropLast())
    }
}

/// Manages iOS Face ID / Touch ID (`LAContext`) verification gating Keychain unlock-key retrieval
/// and `<= 5m` fresh-biometric step-up (`POST /unlock`) for `/approve`, `/api/command`, and
/// `decide_recovery`.
@MainActor
public final class BiometricStepUpManager: ObservableObject {
    public static let shared = BiometricStepUpManager()

    @Published public private(set) var isAuthenticating = false
    @Published public private(set) var lastError: String?

    public let policy: BiometricStepUpPolicy
    private let keyPresenceCheck: () -> Bool

    public init(
        policy: BiometricStepUpPolicy = .shared,
        keyPresenceCheck: @escaping () -> Bool = {
            guard let stored = KeychainSecretStore().read(BiometricStepUpPolicy.unlockKeySecretName) else {
                return false
            }
            return BiometricStepUpPolicy.isValidUnlockKey(stored)
        }
    ) {
        self.policy = policy
        self.keyPresenceCheck = keyPresenceCheck
    }

    /// Synchronous Keychain presence check safe for `WKWebViewConfiguration` setup at document start.
    public var hasStoredUnlockKeySync: Bool {
        keyPresenceCheck()
    }

    /// True when the device has enrolled Face ID or Touch ID hardware.
    public var isBiometricsAvailable: Bool {
        #if canImport(LocalAuthentication)
        let context = LAContext()
        var error: NSError?
        return context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &error)
        #else
        return false
        #endif
    }

    /// True when a syntactically valid unlock key is stored in the Keychain.
    public func hasStoredUnlockKey() async -> Bool {
        await policy.hasStoredUnlockKey()
    }

    /// Stores a Station unlock key in the Keychain (never `UserDefaults`).
    @discardableResult
    public func storeUnlockKey(_ key: String) async -> Bool {
        await policy.storeUnlockKey(key)
    }

    /// Purges the stored unlock key from the Keychain and clears in-memory fresh-auth state.
    public func purgeUnlockKey() async {
        _ = await policy.purgeUnlockKey()
    }

    /// Prompts Face ID / Touch ID (`deviceOwnerAuthenticationWithBiometrics`) and, ONLY upon
    /// success, reads the unlock key from the Keychain (`BiometricStepUpPolicy`).
    public func retrieveUnlockKeyWithBiometrics(
        reason: String = "Verify with Face ID or Touch ID to approve this Astra Station action."
    ) async -> Result<String, BiometricStepUpManagerError> {
        guard await policy.hasStoredUnlockKey() else {
            lastError = "No biometric unlock key is enrolled. Enable biometric unlock in Station settings."
            return .failure(.missingUnlockKey)
        }

        #if canImport(LocalAuthentication)
        isAuthenticating = true
        defer { isAuthenticating = false }

        let context = LAContext()
        context.localizedFallbackTitle = ""
        var canErr: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthenticationWithBiometrics, error: &canErr) else {
            let msg = canErr?.localizedDescription ?? "Face ID / Touch ID is not available on this device."
            lastError = msg
            return .failure(.biometricsUnavailable(msg))
        }

        do {
            let verified = try await context.evaluatePolicy(
                .deviceOwnerAuthenticationWithBiometrics,
                localizedReason: reason
            )
            guard verified else {
                let msg = "Biometric verification was not completed."
                lastError = msg
                return .failure(.authenticationFailed(msg))
            }
        } catch {
            let msg = error.localizedDescription
            lastError = msg
            return .failure(.authenticationFailed(msg))
        }

        guard let key = await policy.readStoredUnlockKey() else {
            let msg = "Stored unlock key is missing or invalid."
            lastError = msg
            return .failure(.missingUnlockKey)
        }
        lastError = nil
        return .success(key)
        #else
        let msg = "LocalAuthentication is not available on this platform."
        lastError = msg
        return .failure(.biometricsUnavailable(msg))
        #endif
    }

    /// Runs Face ID / Touch ID verification and posts `POST /unlock { key }` over pinned TLS
    /// to refresh the Station's `<= 5m` `freshAuthAt` window. Automatically updates
    /// `StationCredentialStore` on success and purges revoked keys from Keychain on `401`.
    public func performStepUpRefresh(
        reason: String = "Verify with Face ID or Touch ID to refresh Astra Station approval access.",
        using store: StationCredentialStore = .shared,
        transport: StationTransport = .pinned
    ) async -> BiometricStepUpOutcome {
        let keyResult = await retrieveUnlockKeyWithBiometrics(reason: reason)
        switch keyResult {
        case let .success(key):
            let giver = await store.credentials()?.pin
            return await policy.refreshFreshAuth(
                unlockKey: key,
                using: store,
                onSessionUpdated: { handOver in
                    await store.take(handOver, from: giver)
                },
                transport: transport
            )
        case .failure(.missingUnlockKey):
            return .missingUnlockKey
        case let .failure(.biometricsUnavailable(msg)):
            return .refused(status: 0, reason: msg)
        case let .failure(.authenticationFailed(msg)):
            return .refused(status: 0, reason: msg)
        }
    }
}

/// Strictly origin- and main-frame-scoped `WKScriptMessageHandler` for `BiometricStepUpBridge`.
@MainActor
final class BiometricStepUpMessageHandler: NSObject, WKScriptMessageHandler {
    var address: StationAddress?
    weak var webView: WKWebView?
    private let manager: BiometricStepUpManager

    init(address: StationAddress?, manager: BiometricStepUpManager = .shared) {
        self.address = address
        self.manager = manager
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        let origin = message.frameInfo.securityOrigin
        guard message.name == BiometricStepUpBridge.handlerName,
              message.frameInfo.isMainFrame,
              let address,
              address.isOrigin(scheme: origin.`protocol`, host: origin.host, port: origin.port),
              let dict = message.body as? [String: Any],
              let action = dict["action"] as? String
        else {
            return
        }

        switch action {
        case "requestBiometricStepUp":
            handleBiometricPrompt(isStepUp: true, expectedAddress: address)
        case "unlock":
            handleBiometricPrompt(isStepUp: false, expectedAddress: address)
        case "keepKey":
            guard let rawKey = dict["key"] as? String else {
                deliverKeyKept(false, expectedAddress: address)
                return
            }
            Task { @MainActor in
                let saved = await self.manager.storeUnlockKey(rawKey)
                self.deliverKeyKept(saved, expectedAddress: address)
            }
        case "forgetKey":
            Task { @MainActor in
                await self.manager.purgeUnlockKey()
                self.syncHasKeyFlag(false, expectedAddress: address)
            }
        default:
            break
        }
    }

    private func isWebViewOnExpectedOrigin(_ expectedAddress: StationAddress) -> Bool {
        guard let currentURL = webView?.url,
              let scheme = currentURL.scheme,
              let host = currentURL.host
        else {
            return false
        }
        return expectedAddress.isOrigin(
            scheme: scheme,
            host: host,
            port: currentURL.port ?? 0
        )
    }

    private func handleBiometricPrompt(isStepUp: Bool, expectedAddress: StationAddress) {
        let promptReason = isStepUp
            ? "Verify with Face ID or Touch ID to approve this Astra Station action."
            : "Unlock Astra Station with Face ID or Touch ID."

        Task { @MainActor in
            let result = await self.manager.retrieveUnlockKeyWithBiometrics(reason: promptReason)
            guard self.isWebViewOnExpectedOrigin(expectedAddress), let webView = self.webView else {
                return
            }
            switch result {
            case let .success(key):
                let lit = BiometricStepUpBridge.jsStringLiteral(key)
                let js: String
                if isStepUp {
                    js = """
                    if (window.AstraStationBridge && typeof window.AstraStationBridge.onBiometricStepUpKey === "function") {
                      window.AstraStationBridge.onBiometricStepUpKey(\(lit));
                    } else if (typeof window.astraNaviUnlocked === "function") {
                      window.astraNaviUnlocked(\(lit));
                    }
                    """
                } else {
                    js = """
                    if (typeof window.astraNaviUnlocked === "function") {
                      window.astraNaviUnlocked(\(lit));
                    }
                    """
                }
                _ = try? await webView.evaluateJavaScript(js)
            case let .failure(err):
                let reasonText: String
                switch err {
                case let .biometricsUnavailable(msg), let .authenticationFailed(msg):
                    reasonText = msg
                case .missingUnlockKey:
                    reasonText = "No biometric unlock key is stored on this iPhone. Sign in with your password."
                }
                let lit = BiometricStepUpBridge.jsStringLiteral(reasonText)
                let js: String
                if isStepUp {
                    js = """
                    if (window.AstraStationBridge && typeof window.AstraStationBridge.onBiometricStepUpFailed === "function") {
                      window.AstraStationBridge.onBiometricStepUpFailed(\(lit));
                    } else if (typeof window.astraNaviUnlockFailed === "function") {
                      window.astraNaviUnlockFailed();
                    }
                    """
                } else {
                    js = """
                    if (typeof window.astraNaviUnlockFailed === "function") {
                      window.astraNaviUnlockFailed();
                    }
                    """
                }
                _ = try? await webView.evaluateJavaScript(js)
            }
        }
    }

    private func deliverKeyKept(_ kept: Bool, expectedAddress: StationAddress) {
        guard isWebViewOnExpectedOrigin(expectedAddress), let webView else { return }
        let flag = kept ? "true" : "false"
        let js = """
        if (window.__astraBiometricState) { window.__astraBiometricState.hasKey = \(flag); }
        if (typeof window.astraNaviKeyKept === "function") { window.astraNaviKeyKept(\(flag)); }
        """
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    private func syncHasKeyFlag(_ hasKey: Bool, expectedAddress: StationAddress) {
        guard isWebViewOnExpectedOrigin(expectedAddress), let webView else { return }
        let flag = hasKey ? "true" : "false"
        let js = "if (window.__astraBiometricState) { window.__astraBiometricState.hasKey = \(flag); }"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }
}
#endif
