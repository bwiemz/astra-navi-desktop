#if os(iOS)
import AstraStationCore
import SwiftUI
import WebKit

/// Holds the web view to the paired Station's certificate, exactly as `PinnedSessionDelegate`
/// holds a `URLSession` to it.
@MainActor
final class PinnedNavigationDelegate: NSObject, WKNavigationDelegate {
    private let pinned: PinnedSessionDelegate

    init(pinnedSha256Hex: String) {
        pinned = PinnedSessionDelegate(expectedSha256Hex: pinnedSha256Hex)
        super.init()
    }

    func webView(
        _ webView: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let (disposition, credential) = pinned.answer(
            toAuthenticationMethod: challenge.protectionSpace.authenticationMethod,
            serverTrust: challenge.protectionSpace.serverTrust
        )
        completionHandler(disposition, credential)
    }
}

/// Handles `getUserMedia` camera & microphone capture permission requests inside `WKWebView`
/// for the Station page's AR Desk Mode and Push-to-Talk voice controls.
///
/// Fail-closed: permissions are granted ONLY to the paired Station's exact HTTPS origin in the
/// main frame. Any subframe or foreign origin is explicitly denied.
@MainActor
final class StationUIDelegate: NSObject, WKUIDelegate {
    var address: StationAddress?

    init(address: StationAddress?) {
        self.address = address
        super.init()
    }

    @available(iOS 15.0, *)
    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        guard frame.isMainFrame,
              let address,
              address.isOrigin(scheme: origin.`protocol`, host: origin.host, port: origin.port)
        else {
            decisionHandler(.deny)
            return
        }
        decisionHandler(.grant)
    }
}

/// Takes what the Station's page hands over when its user signs in or out (see
/// `StationPageBridge`) and puts it in the store the outbox sends with. Only the paired
/// Station's own page, in the main frame, is listened to.
@MainActor
final class StationBridgeHandler: NSObject, WKScriptMessageHandler {
    /// The paired Station the web view was last sent to. Nil (an address that is not a
    /// Station's): nothing is listened to.
    var address: StationAddress?
    private let onSignedIn: @MainActor () -> Void

    init(address: StationAddress?, onSignedIn: @escaping @MainActor () -> Void) {
        self.address = address
        self.onSignedIn = onSignedIn
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        let origin = message.frameInfo.securityOrigin
        guard message.name == StationPageBridge.handlerName,
              message.frameInfo.isMainFrame,
              let address,
              address.isOrigin(scheme: origin.`protocol`, host: origin.host, port: origin.port),
              let handOver = StationPageBridge.handOver(from: message.body)
        else {
            return
        }
        let signedIn = handOver.session != nil
        let then = onSignedIn
        Task { @MainActor in
            await StationCredentialStore.shared.take(handOver)
            if signedIn { then() }
        }
    }
}

/// Edge-to-edge non-persistent WKWebView shell for Astra Station with pinned LAN TLS validation,
/// origin-scoped camera/microphone capture permissions for AR Desk Mode & PTT, and ARKit bridge.
public struct StationWebView: UIViewRepresentable {
    public let url: URL
    public let pinnedSha256Hex: String
    private let onSignedIn: @MainActor () -> Void
    private let onARCommand: @MainActor (ARDeskBridge.Command) -> Void

    /// - Parameters:
    ///   - onSignedIn: called each time the page's user has signed in, once the session is in
    ///     the shared store: the moment to flush queued outbox items and sync offline turns.
    ///   - onARCommand: called when the paired Station page invokes native ARKit Desk Mode.
    public init(
        url: URL,
        pinnedSha256Hex: String,
        onSignedIn: @escaping @MainActor () -> Void = {},
        onARCommand: @escaping @MainActor (ARDeskBridge.Command) -> Void = { _ in }
    ) {
        self.url = url
        self.pinnedSha256Hex = pinnedSha256Hex
        self.onSignedIn = onSignedIn
        self.onARCommand = onARCommand
    }

    @MainActor
    public final class Coordinator {
        var navigation: PinnedNavigationDelegate
        let ui: StationUIDelegate
        let bridge: StationBridgeHandler
        let biometricBridge: BiometricStepUpMessageHandler
        let arBridge: ARDeskMessageHandler
        /// The address the web view was last sent to by the app (not where the page has
        /// since gone by itself).
        var loaded: URL
        var loadedPin: String

        init(
            url: URL,
            pinnedSha256Hex: String,
            onSignedIn: @escaping @MainActor () -> Void,
            onARCommand: @escaping @MainActor (ARDeskBridge.Command) -> Void
        ) {
            let stationAddress = StationAddress(url: url)
            navigation = PinnedNavigationDelegate(pinnedSha256Hex: pinnedSha256Hex)
            ui = StationUIDelegate(address: stationAddress)
            bridge = StationBridgeHandler(address: stationAddress, onSignedIn: onSignedIn)
            biometricBridge = BiometricStepUpMessageHandler(address: stationAddress)
            arBridge = ARDeskMessageHandler(address: stationAddress, onCommand: onARCommand)
            loaded = url
            loadedPin = pinnedSha256Hex
        }
    }

    @MainActor
    public func makeCoordinator() -> Coordinator {
        Coordinator(
            url: url,
            pinnedSha256Hex: pinnedSha256Hex,
            onSignedIn: onSignedIn,
            onARCommand: onARCommand
        )
    }

    @MainActor
    public func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.userContentController.addUserScript(
            WKUserScript(
                source: StationPageBridge.script,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
        config.userContentController.addUserScript(
            WKUserScript(
                source: BiometricStepUpBridge.script(
                    biometricsAvailable: BiometricStepUpManager.shared.isBiometricsAvailable,
                    hasStoredKey: BiometricStepUpManager.shared.hasStoredUnlockKeySync
                ),
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
        config.userContentController.addUserScript(
            WKUserScript(
                source: ARDeskBridge.script,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
        config.userContentController.add(
            context.coordinator.bridge,
            name: StationPageBridge.handlerName
        )
        config.userContentController.add(
            context.coordinator.biometricBridge,
            name: BiometricStepUpBridge.handlerName
        )
        config.userContentController.add(
            context.coordinator.arBridge,
            name: ARDeskBridge.handlerName
        )
        let webView = WKWebView(frame: .zero, configuration: config)
        context.coordinator.biometricBridge.webView = webView
        webView.navigationDelegate = context.coordinator.navigation
        webView.uiDelegate = context.coordinator.ui
        webView.scrollView.contentInsetAdjustmentBehavior = .automatic
        webView.load(URLRequest(url: url))
        return webView
    }

    @MainActor
    public func updateUIView(_ webView: WKWebView, context: Context) {
        // Only when the app is given another address or TLS pin. The page is not loaded again
        // for anything else (an alert shown over it, say): that would end its sign-in.
        guard context.coordinator.loaded != url || context.coordinator.loadedPin != pinnedSha256Hex else {
            return
        }
        context.coordinator.loaded = url
        context.coordinator.loadedPin = pinnedSha256Hex
        let stationAddress = StationAddress(url: url)
        context.coordinator.navigation = PinnedNavigationDelegate(pinnedSha256Hex: pinnedSha256Hex)
        webView.navigationDelegate = context.coordinator.navigation
        context.coordinator.bridge.address = stationAddress
        context.coordinator.biometricBridge.address = stationAddress
        context.coordinator.biometricBridge.webView = webView
        context.coordinator.arBridge.address = stationAddress
        context.coordinator.ui.address = stationAddress
        webView.load(URLRequest(url: url))
    }
}
#endif
