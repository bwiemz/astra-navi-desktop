import Foundation
import XCTest
@testable import AstraStationCore

/// Stands in for the Station at the `URLProtocol` layer: every request a stubbed session
/// makes is written down and answered from a script, and nothing touches a network.
final class StationStub: URLProtocol {
    enum Answer {
        case http(status: Int, body: Data)
        /// No answer at all: the request fails as it does out of range.
        case failure(URLError.Code)
    }

    struct Seen {
        let request: URLRequest
        let body: Data
    }

    private static let lock = NSLock()
    private static var script: [Answer] = []
    private static var seen: [Seen] = []

    /// Starts over: forgets what was seen and answers the next requests with `answers`, in
    /// order. A request beyond the script fails, and still counts as seen.
    static func play(_ answers: [Answer]) {
        lock.lock()
        defer { lock.unlock() }
        script = answers
        seen = []
    }

    static func requests() -> [Seen] {
        lock.lock()
        defer { lock.unlock() }
        return seen
    }

    static func unplayed() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return script.count
    }

    private static func take(_ made: Seen) -> Answer? {
        lock.lock()
        defer { lock.unlock() }
        seen.append(made)
        return script.isEmpty ? nil : script.removeFirst()
    }

    /// The body of a request as `URLProtocol` sees it: a stream, not `httpBody`.
    private static func body(of request: URLRequest) -> Data {
        if let body = request.httpBody { return body }
        guard let stream = request.httpBodyStream else { return Data() }
        stream.open()
        defer { stream.close() }
        let size = 4096
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: size)
        while stream.hasBytesAvailable {
            let count = stream.read(&buffer, maxLength: size)
            if count <= 0 { break }
            data.append(contentsOf: buffer[0 ..< count])
        }
        return data
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        let made = Seen(request: request, body: Self.body(of: request))
        guard let answer = Self.take(made), let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        switch answer {
        case let .http(status, body):
            guard let response = HTTPURLResponse(
                url: url,
                statusCode: status,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "application/json; charset=utf-8"]
            ) else {
                client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
                return
            }
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        case let .failure(code):
            client?.urlProtocol(self, didFailWithError: URLError(code))
        }
    }

    override func stopLoading() {}
}

/// Which pins a transport was asked to make sessions for.
final class PinLog: @unchecked Sendable {
    private let lock = NSLock()
    private var pins: [StationPin] = []

    func note(_ pin: StationPin) {
        lock.lock()
        defer { lock.unlock() }
        pins.append(pin)
    }

    func all() -> [StationPin] {
        lock.lock()
        defer { lock.unlock() }
        return pins
    }
}

extension StationTransport {
    /// The real transport's configuration and pinned delegate, with the stub answering in
    /// place of the network.
    static func stubbed(log: PinLog = PinLog()) -> StationTransport {
        StationTransport { pin in
            log.note(pin)
            let configuration = StationTransport.configuration()
            configuration.protocolClasses = [StationStub.self]
            return URLSession(
                configuration: configuration,
                delegate: PinnedSessionDelegate(pin: pin),
                delegateQueue: nil
            )
        }
    }
}

/// A sign-in source for the outbox's tests: it has what it is given, and signing in again
/// yields what it is told to yield.
actor StubSource: StationSessionSource {
    private var current: StationCredentials?
    private let renewed: StationCredentials?
    private(set) var askedToRenew = 0

    init(current: StationCredentials?, renewed: StationCredentials? = nil) {
        self.current = current
        self.renewed = renewed
    }

    func credentials() -> StationCredentials? {
        current
    }

    func renew(after rejected: StationCredentials) -> StationCredentials? {
        askedToRenew += 1
        if let renewed { current = renewed }
        return renewed
    }
}

/// A file for one test's queue, in a folder of its own under the temporary directory.
func temporaryQueueFile() -> URL {
    FileManager.default.temporaryDirectory
        .appendingPathComponent("astra-outbox-tests-\(UUID().uuidString)", isDirectory: true)
        .appendingPathComponent("outbox.json")
}

func removeQueueFile(_ file: URL) {
    try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
}

/// Parses JSON bytes into an object that can be compared with one from the fixture.
func jsonObject(_ data: Data) -> NSDictionary? {
    (try? JSONSerialization.jsonObject(with: data)) as? NSDictionary
}
