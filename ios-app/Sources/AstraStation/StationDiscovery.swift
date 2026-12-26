#if os(iOS)
import AstraStationCore
import Combine
import Foundation
import Network

/// Looks for Astra Navi on the home network (`_astranavi._tcp`, `src/core/mdns.ts`) for a few
/// seconds, when asked to.
///
/// What is found fills in an address in the set-up form and nothing else: anybody on the
/// network could answer, so the certificate's fingerprint still comes from the PC's screen.
@MainActor
final class StationDiscovery: ObservableObject {
    struct DiscoveredStation: Identifiable, Equatable {
        let name: String
        /// `192.168.1.10:47821`. The Station answers to addresses, not to `.local` names.
        let address: String

        var id: String { address }
    }

    enum Phase: Equatable {
        case idle
        case searching
        /// Over, with whatever was found.
        case done
    }

    static let searchSeconds: UInt64 = 8

    @Published private(set) var stations: [DiscoveredStation] = []
    @Published private(set) var phase: Phase = .idle

    private var browser: NWBrowser?
    private var lookups: [String: NWConnection] = [:]
    private var end: Task<Void, Never>?

    func search() {
        stop()
        stations = []
        phase = .searching
        let browser = NWBrowser(for: .bonjour(type: "_astranavi._tcp", domain: "local."), using: .tcp)
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            let endpoints = results.map(\.endpoint)
            Task { @MainActor [weak self] in
                guard let self, self.phase == .searching else { return }
                for endpoint in endpoints { self.lookUp(endpoint) }
            }
        }
        browser.start(queue: .main)
        self.browser = browser
        end = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: Self.searchSeconds * 1_000_000_000)
            guard !Task.isCancelled else { return }
            self?.finish()
        }
    }

    func stop() {
        end?.cancel()
        end = nil
        browser?.cancel()
        browser = nil
        for connection in lookups.values { connection.cancel() }
        lookups = [:]
        if phase == .searching { phase = .done }
    }

    private func finish() {
        end = nil
        stop()
    }

    /// Asks the system which address a service has. A connection is opened for that and closed
    /// at once; nothing is sent over it.
    private func lookUp(_ endpoint: NWEndpoint) {
        guard case let .service(name, _, _, _) = endpoint, lookups[name] == nil, lookups.count < 8 else { return }
        let parameters = NWParameters.tcp
        if let ip = parameters.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options {
            ip.version = .v4
        }
        let connection = NWConnection(to: endpoint, using: parameters)
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            guard case .ready = state else { return }
            let found = Self.address(of: connection?.currentPath?.remoteEndpoint)
            connection?.cancel()
            guard let found else { return }
            Task { @MainActor [weak self] in
                self?.add(DiscoveredStation(name: name, address: found))
            }
        }
        lookups[name] = connection
        connection.start(queue: .main)
    }

    private func add(_ station: DiscoveredStation) {
        guard phase == .searching, !stations.contains(where: { $0.id == station.id }) else { return }
        stations.append(station)
    }

    /// Only an address the phone would use anyway: private, with a port.
    private nonisolated static func address(of endpoint: NWEndpoint?) -> String? {
        guard case let .hostPort(host, port)? = endpoint, case let .ipv4(ip) = host else { return nil }
        // An address bound to an interface is written `192.168.1.10%en0`.
        let bare = "\(ip)".split(separator: "%").first.map(String.init) ?? ""
        let text = "\(bare):\(port.rawValue)"
        return StationAddress("https://\(text)/") == nil ? nil : text
    }
}
#endif
