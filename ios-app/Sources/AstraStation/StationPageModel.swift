#if os(iOS)
import AstraStationCore
import Combine
import Foundation
import Network
import WebKit

/// Where the paired PC's page stands in the web view, and when the app tries it again.
///
/// The page looks after its own connection once it is there (its strip, its outbox). This is
/// for the times when there is no page: the PC is off, asleep or elsewhere, or iOS ended the
/// page's process. Then the app shows a screen of its own and keeps trying.
@MainActor
final class StationPageModel: ObservableObject {
    enum Phase: Equatable {
        case loading
        case ready
        case unreachable(Reason)
    }

    enum Reason: Equatable {
        case noAnswer
        /// The PC showed another certificate than the paired one. Trying again won't help.
        case otherCertificate
        /// The page's process was ended several times in a row.
        case pageStopped
    }

    @Published private(set) var phase: Phase = .loading
    /// Whether somebody is signed in on the page.
    @Published private(set) var signedIn = false
    /// When the next try starts by itself.
    @Published private(set) var retryAt: Date?

    private weak var webView: WKWebView?
    private var load: (@MainActor () -> Void)?
    private var failures = 0
    private var stops: [Date] = []
    private var retryTask: Task<Void, Never>?
    private var monitor: NWPathMonitor?

    /// `load` puts the scripts in place and loads the page from the start.
    func attach(_ webView: WKWebView, load: @escaping @MainActor () -> Void) {
        self.webView = webView
        self.load = load
        watchTheNetwork()
    }

    func detach(_ webView: WKWebView) {
        guard self.webView === webView else { return }
        self.webView = nil
        load = nil
        cancelRetry()
        monitor?.cancel()
        monitor = nil
        phase = .loading
        signedIn = false
        failures = 0
    }

    /// Tries now, and forgets how often it has failed: the person asked.
    func tryNow() {
        failures = 0
        reload()
    }

    /// The app is in front again. A wait that ran on while the phone slept is cut short.
    func cameToFront() {
        if case .unreachable(.noAnswer) = phase { reload() }
    }

    func setSignedIn(_ now: Bool) {
        if signedIn != now { signedIn = now }
    }

    // MARK: - told by the navigation delegate

    func started() {
        cancelRetry()
        signedIn = false
        if phase != .loading { phase = .loading }
    }

    func arrived() {
        failures = 0
        cancelRetry()
        if phase != .ready { phase = .ready }
    }

    func failed(_ reason: Reason) {
        signedIn = false
        failures += 1
        phase = .unreachable(reason)
        if reason != .otherCertificate { scheduleRetry() }
    }

    /// iOS ended the page's process, mostly to get memory back while the app was behind
    /// another one. Loaded again at once; if that keeps happening, only after a wait.
    func pageStopped() {
        let now = Date()
        stops = stops.filter { now.timeIntervalSince($0) < 60 } + [now]
        signedIn = false
        if stops.count < 3 {
            reload()
        } else {
            failed(.pageStopped)
        }
    }

    // MARK: - talking

    /// Opens the page's listening foot. False when the page did not: nobody is signed in,
    /// or it is a page without that function.
    func startTalking() async -> Bool {
        guard signedIn, phase == .ready, let webView else { return false }
        let answer = try? await webView.evaluateJavaScript(StationCompanionBridge.startTalkingScript)
        return (answer as? Bool) ?? false
    }

    // MARK: - trying again

    private func reload() {
        cancelRetry()
        guard let load else { return }
        if phase != .loading { phase = .loading }
        load()
    }

    private func cancelRetry() {
        retryTask?.cancel()
        retryTask = nil
        if retryAt != nil { retryAt = nil }
    }

    private func scheduleRetry() {
        cancelRetry()
        let seconds = StationReconnect.wait(afterFailures: failures)
        retryAt = Date().addingTimeInterval(TimeInterval(seconds))
        retryTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(seconds) * 1_000_000_000)
            guard !Task.isCancelled else { return }
            self?.retryTask = nil
            self?.reload()
        }
    }

    /// Home Wi-Fi or the mesh coming back is a better moment than the end of a wait.
    private func watchTheNetwork() {
        guard monitor == nil else { return }
        let next = NWPathMonitor()
        next.pathUpdateHandler = { [weak self] path in
            let usable = path.status == .satisfied
            Task { @MainActor [weak self] in
                guard let self, usable, case .unreachable(.noAnswer) = self.phase else { return }
                self.reload()
            }
        }
        next.start(queue: DispatchQueue(label: "app.astranavi.station.page.network"))
        monitor = next
    }
}
#endif
