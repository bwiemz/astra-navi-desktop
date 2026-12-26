import Foundation
import XCTest
@testable import AstraStationCore

/// `Fixtures/station-outbox-protocol.json`, read from where it lies in the source tree.
///
/// The desktop's `tests/iosOutboxProtocol.test.ts` reads the same file and plays its
/// exchanges against a real Station, so what these tests are answered with is what a Station
/// really answers, and what they require the outbox to send is what a Station really takes.
struct ProtocolFixture {
    enum Problem: Error, CustomStringConvertible {
        case shape(String)

        var description: String {
            switch self {
            case let .shape(what): return "The protocol fixture has no usable \(what)."
            }
        }
    }

    struct Item {
        let kind: OfflineOutboxQueue.EntryKind
        /// The message's own. A command has none in the file.
        let id: UUID
        let text: String
        let commandName: String?
        let commandArgs: [String: String]?
    }

    struct Exchange {
        let method: String
        let path: String
        /// Header values still carrying their placeholders (`Bearer {deviceToken}`).
        let headers: [String: String]
        let body: NSDictionary
        let status: Int
        let answer: Data
    }

    struct Refused: Equatable {
        let text: String
        let status: Int
        let reason: String
    }

    struct Scenario {
        let name: String
        let queue: [Item]
        let exchanges: [Exchange]
        /// The session signing in again yields (a placeholder), or nil when it yields none.
        let renewal: String?
        let sent: Int
        let refused: [Refused]
        let heldBack: String?
        let left: [String]
        let askedToSignInAgain: Int
    }

    struct Shape {
        let min: Int
        let max: Int
    }

    struct Row {
        let status: Int
        let need: String?
        let meaning: String
    }

    let tokenStorageKey: String
    let sessionHook: String
    let messageHandler: String
    let deviceTokenShape: Shape
    let sessionShape: Shape
    let address: String
    let deviceToken: String
    let session: String
    let newerSession: String
    let certificateDER: Data
    let certificateSha256: String
    let anotherSha256: String
    let rows: [Row]
    let scenarios: [Scenario]

    static let url = URL(fileURLWithPath: #filePath)
        .deletingLastPathComponent()
        .appendingPathComponent("Fixtures")
        .appendingPathComponent("station-outbox-protocol.json")

    static func load() throws -> ProtocolFixture {
        let data = try Data(contentsOf: url)
        return try ProtocolFixture(root: dictionary(try JSONSerialization.jsonObject(with: data), "root"))
    }

    /// Puts the sample token and sessions where a value names them in braces.
    func filled(_ text: String) -> String {
        text.replacingOccurrences(of: "{deviceToken}", with: deviceToken)
            .replacingOccurrences(of: "{session}", with: session)
            .replacingOccurrences(of: "{newerSession}", with: newerSession)
    }

    /// The sample credentials, under the given session (still with its placeholder) or none.
    func credentials(session placeholder: String?) throws -> StationCredentials {
        guard let station = StationAddress(address),
              let pin = StationPin(certificateSha256),
              let made = StationCredentials(
                  address: station,
                  pin: pin,
                  deviceToken: deviceToken,
                  session: placeholder.map(filled)
              )
        else {
            throw Problem.shape("sample credentials")
        }
        return made
    }

    private init(root: [String: Any]) throws {
        let page = try Self.dictionary(root["page"], "page")
        tokenStorageKey = try Self.string(page["tokenStorageKey"], "page.tokenStorageKey")
        sessionHook = try Self.string(page["sessionHook"], "page.sessionHook")
        messageHandler = try Self.string(page["messageHandler"], "page.messageHandler")

        let shapes = try Self.dictionary(root["shapes"], "shapes")
        deviceTokenShape = try Self.shape(shapes["deviceToken"], "shapes.deviceToken")
        sessionShape = try Self.shape(shapes["session"], "shapes.session")

        let sample = try Self.dictionary(root["sample"], "sample")
        address = try Self.string(sample["address"], "sample.address")
        deviceToken = try Self.string(sample["deviceToken"], "sample.deviceToken")
        session = try Self.string(sample["session"], "sample.session")
        newerSession = try Self.string(sample["newerSession"], "sample.newerSession")

        let certificate = try Self.dictionary(root["certificate"], "certificate")
        let encoded = try Self.string(certificate["derBase64"], "certificate.derBase64")
        guard let der = Data(base64Encoded: encoded) else {
            throw Problem.shape("certificate.derBase64 (not base64)")
        }
        certificateDER = der
        certificateSha256 = try Self.string(certificate["sha256"], "certificate.sha256")
        anotherSha256 = try Self.string(certificate["anotherSha256"], "certificate.anotherSha256")

        let answers = try Self.dictionary(root["answers"], "answers")
        rows = try Self.list(answers["rows"], "answers.rows").map { raw in
            let row = try Self.dictionary(raw, "answers.rows[]")
            return Row(
                status: try Self.integer(row["status"], "answers.rows[].status"),
                need: row["need"] as? String,
                meaning: try Self.string(row["meaning"], "answers.rows[].meaning")
            )
        }

        scenarios = try Self.list(root["scenarios"], "scenarios").map { raw in
            try Self.scenario(try Self.dictionary(raw, "scenarios[]"))
        }
    }

    private static func uuid(_ raw: Any?, _ what: String) throws -> UUID {
        guard let id = UUID(uuidString: try string(raw, what)) else { throw Problem.shape(what) }
        return id
    }

    private static func scenario(_ raw: [String: Any]) throws -> Scenario {
        let name = try string(raw["name"], "scenario name")
        let queue: [Item] = try list(raw["queue"], "\(name).queue").map { rawItem in
            let item = try dictionary(rawItem, "\(name).queue[]")
            let kindName = try string(item["kind"], "\(name).queue[].kind")
            guard let kind = OfflineOutboxQueue.EntryKind(rawValue: kindName) else {
                throw Problem.shape("\(name).queue[].kind (\(kindName))")
            }
            return Item(
                kind: kind,
                id: try kind == .command ? UUID() : uuid(item["id"], "\(name).queue[].id"),
                text: try string(item["text"], "\(name).queue[].text"),
                commandName: item["commandName"] as? String,
                commandArgs: item["commandArgs"] as? [String: String]
            )
        }
        let exchanges: [Exchange] = try list(raw["exchanges"], "\(name).exchanges").map { rawExchange in
            let exchange = try dictionary(rawExchange, "\(name).exchanges[]")
            let request = try dictionary(exchange["request"], "\(name) request")
            let response = try dictionary(exchange["response"], "\(name) response")
            guard let headers = request["headers"] as? [String: String] else {
                throw Problem.shape("\(name) request.headers")
            }
            return Exchange(
                method: try string(request["method"], "\(name) request.method"),
                path: try string(request["path"], "\(name) request.path"),
                headers: headers,
                body: try dictionary(request["body"], "\(name) request.body") as NSDictionary,
                status: try integer(response["status"], "\(name) response.status"),
                answer: try JSONSerialization.data(
                    withJSONObject: try dictionary(response["body"], "\(name) response.body")
                )
            )
        }
        let outcome = try dictionary(raw["outcome"], "\(name).outcome")
        let refused: [Refused] = try list(outcome["refused"], "\(name).outcome.refused").map { rawRefusal in
            let refusal = try dictionary(rawRefusal, "\(name).outcome.refused[]")
            return Refused(
                text: try string(refusal["text"], "\(name) refused text"),
                status: try integer(refusal["status"], "\(name) refused status"),
                reason: try string(refusal["reason"], "\(name) refused reason")
            )
        }
        guard let left = outcome["left"] as? [String] else {
            throw Problem.shape("\(name).outcome.left")
        }
        return Scenario(
            name: name,
            queue: queue,
            exchanges: exchanges,
            renewal: raw["renewal"] as? String,
            sent: try integer(outcome["sent"], "\(name).outcome.sent"),
            refused: refused,
            heldBack: outcome["heldBack"] as? String,
            left: left,
            askedToSignInAgain: try integer(
                outcome["askedToSignInAgain"],
                "\(name).outcome.askedToSignInAgain"
            )
        )
    }

    private static func shape(_ value: Any?, _ what: String) throws -> Shape {
        let raw = try dictionary(value, what)
        return Shape(min: try integer(raw["min"], "\(what).min"), max: try integer(raw["max"], "\(what).max"))
    }

    private static func dictionary(_ value: Any?, _ what: String) throws -> [String: Any] {
        guard let found = value as? [String: Any] else { throw Problem.shape(what) }
        return found
    }

    private static func list(_ value: Any?, _ what: String) throws -> [Any] {
        guard let found = value as? [Any] else { throw Problem.shape(what) }
        return found
    }

    private static func string(_ value: Any?, _ what: String) throws -> String {
        guard let found = value as? String else { throw Problem.shape(what) }
        return found
    }

    private static func integer(_ value: Any?, _ what: String) throws -> Int {
        guard let found = value as? Int else { throw Problem.shape(what) }
        return found
    }
}
