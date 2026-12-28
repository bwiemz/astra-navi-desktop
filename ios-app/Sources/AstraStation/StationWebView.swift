#if os(iOS)
import AstraStationCore
import SwiftUI
import UIKit
import WebKit

// Every completion handler below is `@MainActor`, as WebKit declares them since the iOS 18 SDK.
// Declared otherwise, a method is only "nearly" the delegate's and may never be called: the
// certificate check would then be skipped without an error.

/// Holds the web view to the paired Station's certificate, exactly as `PinnedSessionDelegate`
/// holds a `URLSession` to it, keeps the main frame on the Station's own page, and tells the
/// app how loading went.
@MainActor
final class PinnedNavigationDelegate: NSObject, WKNavigationDelegate {
    private let pinned: PinnedSessionDelegate
    private let address: StationAddress?
    private weak var model: StationPageModel?
    /// The server showed another certificate during the load under way.
    private var refusedCertificate = false

    init(pinnedSha256Hex: String, address: StationAddress?, model: StationPageModel) {
        pinned = PinnedSessionDelegate(expectedSha256Hex: pinnedSha256Hex)
        self.address = address
        self.model = model
        super.init()
    }

    func webView(
        _ webView: WKWebView,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping @MainActor (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        let space = challenge.protectionSpace
        let (disposition, credential) = pinned.answer(
            toAuthenticationMethod: space.authenticationMethod,
            serverTrust: space.serverTrust
        )
        if disposition == .cancelAuthenticationChallenge,
           space.authenticationMethod == NSURLAuthenticationMethodServerTrust
        {
            refusedCertificate = true
        }
        completionHandler(disposition, credential)
    }

    /// The app is one page of one PC. A link that leads elsewhere opens in the browser, where
    /// its address can be seen; nothing else ever takes the page's place.
    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
    ) {
        if let frame = navigationAction.targetFrame, !frame.isMainFrame {
            decisionHandler(.allow)
            return
        }
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        if navigationAction.targetFrame != nil, isStation(url) {
            decisionHandler(.allow)
            return
        }
        decisionHandler(.cancel)
        if navigationAction.navigationType == .linkActivated, url.scheme?.lowercased() == "https" {
            UIApplication.shared.open(url)
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        refusedCertificate = false
        model?.started()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        model?.arrived()
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        report(error)
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        report(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        model?.pageStopped()
    }

    private func isStation(_ url: URL) -> Bool {
        guard let address, let scheme = url.scheme, let host = url.host else { return false }
        return address.isOrigin(scheme: scheme, host: host, port: url.port ?? 0)
    }

    private func report(_ error: Error) {
        if refusedCertificate {
            model?.failed(.otherCertificate)
            return
        }
        let problem = error as NSError
        // Cancelled by a newer load, or by the policy above: the page that was there stays.
        if problem.domain == NSURLErrorDomain, problem.code == NSURLErrorCancelled { return }
        if problem.domain == "WebKitErrorDomain", problem.code == 102 { return }
        model?.failed(.noAnswer)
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

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping @MainActor (WKPermissionDecision) -> Void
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
    /// The certificate of the PC that page is from.
    var pin: StationPin?
    private weak var model: StationPageModel?
    private let onSignedIn: @MainActor () -> Void

    init(address: StationAddress?, model: StationPageModel, onSignedIn: @escaping @MainActor () -> Void) {
        self.address = address
        self.model = model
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
        model?.setSignedIn(signedIn)
        let then = onSignedIn
        let from = pin
        Task { @MainActor in
            // Nobody is signed in by the page of a PC that is no longer the paired one.
            let isIn = await StationCredentialStore.shared.take(handOver, from: from)
            if isIn { then() }
        }
    }
}

/// Takes the page's other messages (see `StationCompanionBridge`): the pairing it holds, and
/// the wish to see the app's own settings. The same page, the same two checks.
@MainActor
final class StationCompanionHandler: NSObject, WKScriptMessageHandler {
    var address: StationAddress?
    var pin: StationPin?
    /// Called when the token the page is seeded with has changed.
    var onTokenChanged: (@MainActor () -> Void)?
    private let onMessage: @MainActor (StationCompanionBridge.Message) -> Void

    init(address: StationAddress?, onMessage: @escaping @MainActor (StationCompanionBridge.Message) -> Void) {
        self.address = address
        self.onMessage = onMessage
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        let origin = message.frameInfo.securityOrigin
        guard message.name == StationCompanionBridge.handlerName,
              message.frameInfo.isMainFrame,
              let address,
              address.isOrigin(scheme: origin.`protocol`, host: origin.host, port: origin.port),
              let said = StationCompanionBridge.message(from: message.body)
        else {
            return
        }
        let from = pin
        switch said {
        case let .paired(deviceToken):
            Task { @MainActor in
                await StationCredentialStore.shared.takeDeviceToken(deviceToken, from: from)
                self.onTokenChanged?()
                self.onMessage(said)
            }
        case .unpaired:
            Task { @MainActor in
                // Another PC may be the paired one by now: its pairing is not over.
                guard await StationCredentialStore.shared.forget(from: from) else { return }
                self.onTokenChanged?()
                self.onMessage(said)
            }
        case .openSettings, .voice:
            onMessage(said)
        }
    }
}

/// Edge-to-edge non-persistent WKWebView shell for Astra Station with pinned LAN TLS validation,
/// origin-scoped camera/microphone capture permissions for AR Desk Mode & PTT, and ARKit bridge.
struct StationWebView: UIViewRepresentable {
    let url: URL
    let pinnedSha256Hex: String
    let model: StationPageModel
    /// Called each time the page's user has signed in, once the session is in the shared
    /// store: the moment to flush queued outbox items and sync offline turns.
    let onSignedIn: @MainActor () -> Void
    let onCompanionMessage: @MainActor (StationCompanionBridge.Message) -> Void
    /// Called when the paired Station page invokes native ARKit Desk Mode.
    let onARCommand: @MainActor (ARDeskBridge.Command) -> Void

    @MainActor
    final class Coordinator {
        var navigation: PinnedNavigationDelegate
        let ui: StationUIDelegate
        let bridge: StationBridgeHandler
        let companion: StationCompanionHandler
        let biometricBridge: BiometricStepUpMessageHandler
        let arBridge: ARDeskMessageHandler
        let model: StationPageModel
        /// The address the web view was last sent to by the app (not where the page has
        /// since gone by itself).
        var loaded: URL
        var loadedPin: String

        init(view: StationWebView) {
            let address = StationAddress(url: view.url)
            model = view.model
            navigation = PinnedNavigationDelegate(
                pinnedSha256Hex: view.pinnedSha256Hex,
                address: address,
                model: view.model
            )
            ui = StationUIDelegate(address: address)
            bridge = StationBridgeHandler(address: address, model: view.model, onSignedIn: view.onSignedIn)
            companion = StationCompanionHandler(address: address, onMessage: view.onCompanionMessage)
            bridge.pin = StationPin(view.pinnedSha256Hex)
            companion.pin = bridge.pin
            biometricBridge = BiometricStepUpMessageHandler(address: address)
            arBridge = ARDeskMessageHandler(address: address, onCommand: view.onARCommand)
            loaded = view.url
            loadedPin = view.pinnedSha256Hex
        }

        /// The scripts carry what is true when they are put in place (the device token, whether
        /// an unlock key is kept), so they are put in place anew before every load.
        func installScripts(in controller: WKUserContentController) {
            controller.removeAllUserScripts()
            var sources: [String] = []
            if let address = StationAddress(url: loaded),
               let pin = StationPin(loadedPin),
               let token = StationCredentialStore.deviceToken(for: pin, in: KeychainSecretStore()),
               let seed = StationCompanionBridge.seedScript(deviceToken: token, address: address)
            {
                sources.append(seed)
            }
            sources.append(StationPageBridge.script)
            sources.append(
                BiometricStepUpBridge.script(
                    biometricsAvailable: BiometricStepUpManager.shared.isBiometricsAvailable,
                    hasStoredKey: BiometricStepUpManager.shared.hasStoredUnlockKeySync
                )
            )
            sources.append(ARDeskBridge.script)
            sources.append(StationCompanionBridge.script)
            for source in sources {
                controller.addUserScript(
                    WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: true)
                )
            }
        }

        func load(_ webView: WKWebView) {
            installScripts(in: webView.configuration.userContentController)
            webView.load(
                URLRequest(url: loaded, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
            )
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(view: self)
    }

    func makeUIView(context: Context) -> WKWebView {
        let coordinator = context.coordinator
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.applicationNameForUserAgent = "AstraNaviApp/1"
        let controller = config.userContentController
        controller.add(coordinator.bridge, name: StationPageBridge.handlerName)
        controller.add(coordinator.companion, name: StationCompanionBridge.handlerName)
        controller.add(coordinator.biometricBridge, name: BiometricStepUpBridge.handlerName)
        controller.add(coordinator.arBridge, name: ARDeskBridge.handlerName)

        let webView = WKWebView(frame: .zero, configuration: config)
        // The page's own ground until it has drawn itself: no white flash in dark mode.
        webView.isOpaque = false
        webView.backgroundColor = UIColor.astraPage
        webView.scrollView.backgroundColor = UIColor.astraPage
        webView.underPageBackgroundColor = UIColor.astraPage
        webView.scrollView.contentInsetAdjustmentBehavior = .automatic
        webView.navigationDelegate = coordinator.navigation
        webView.uiDelegate = coordinator.ui
        coordinator.biometricBridge.webView = webView
        coordinator.companion.onTokenChanged = { [weak coordinator, weak webView] in
            guard let coordinator, let webView else { return }
            coordinator.installScripts(in: webView.configuration.userContentController)
        }
        coordinator.model.attach(webView) { [weak coordinator, weak webView] in
            guard let coordinator, let webView else { return }
            coordinator.load(webView)
        }
        coordinator.load(webView)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        let coordinator = context.coordinator
        // Only when the app is given another address or TLS pin. The page is not loaded again
        // for anything else (an alert shown over it, say): that would end its sign-in.
        guard coordinator.loaded != url || coordinator.loadedPin != pinnedSha256Hex else { return }
        coordinator.loaded = url
        coordinator.loadedPin = pinnedSha256Hex
        let address = StationAddress(url: url)
        coordinator.navigation = PinnedNavigationDelegate(
            pinnedSha256Hex: pinnedSha256Hex,
            address: address,
            model: coordinator.model
        )
        webView.navigationDelegate = coordinator.navigation
        coordinator.bridge.address = address
        coordinator.bridge.pin = StationPin(pinnedSha256Hex)
        coordinator.companion.address = address
        coordinator.companion.pin = coordinator.bridge.pin
        coordinator.biometricBridge.address = address
        coordinator.biometricBridge.webView = webView
        coordinator.arBridge.address = address
        coordinator.ui.address = address
        coordinator.load(webView)
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.stopLoading()
        let controller = webView.configuration.userContentController
        controller.removeAllUserScripts()
        controller.removeAllScriptMessageHandlers()
        // After this update of the views: the model may not publish during it.
        let model = coordinator.model
        Task { @MainActor in model.detach(webView) }
    }
}
#endif
