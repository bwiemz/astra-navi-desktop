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

/// Edge-to-edge non-persistent WKWebView shell for Astra Station with pinned LAN TLS validation.
public struct StationWebView: UIViewRepresentable {
    public let url: URL
    public let pinnedSha256Hex: String
    private let onSignedIn: @MainActor () -> Void

    /// - Parameter onSignedIn: called each time the page's user has signed in, once the
    ///   session is in the shared store: the moment to send what is queued.
    public init(
        url: URL,
        pinnedSha256Hex: String,
        onSignedIn: @escaping @MainActor () -> Void = {}
    ) {
        self.url = url
        self.pinnedSha256Hex = pinnedSha256Hex
        self.onSignedIn = onSignedIn
    }

    @MainActor
    public final class Coordinator {
        let navigation: PinnedNavigationDelegate
        let bridge: StationBridgeHandler
        /// The address the web view was last sent to by the app (not where the page has
        /// since gone by itself).
        var loaded: URL

        init(url: URL, pinnedSha256Hex: String, onSignedIn: @escaping @MainActor () -> Void) {
            navigation = PinnedNavigationDelegate(pinnedSha256Hex: pinnedSha256Hex)
            bridge = StationBridgeHandler(address: StationAddress(url: url), onSignedIn: onSignedIn)
            loaded = url
        }
    }

    @MainActor
    public func makeCoordinator() -> Coordinator {
        Coordinator(url: url, pinnedSha256Hex: pinnedSha256Hex, onSignedIn: onSignedIn)
    }

    @MainActor
    public func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        config.userContentController.addUserScript(
            WKUserScript(
                source: StationPageBridge.script,
                injectionTime: .atDocumentStart,
                forMainFrameOnly: true
            )
        )
        config.userContentController.add(
            context.coordinator.bridge,
            name: StationPageBridge.handlerName
        )
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator.navigation
        webView.scrollView.contentInsetAdjustmentBehavior = .automatic
        webView.load(URLRequest(url: url))
        return webView
    }

    @MainActor
    public func updateUIView(_ webView: WKWebView, context: Context) {
        // Only when the app is given another address. The page is not loaded again for
        // anything else (an alert shown over it, say): that would end its sign-in.
        guard context.coordinator.loaded != url else { return }
        context.coordinator.loaded = url
        context.coordinator.bridge.address = StationAddress(url: url)
        webView.load(URLRequest(url: url))
    }
}
#endif
