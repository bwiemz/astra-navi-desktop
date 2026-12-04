import Foundation

/// Thread-safe, disk-backed capped offline outbox queue for Astra Station iOS.
///
/// Stores pending user utterances or voice-note transcripts locally while away from home
/// Wi-Fi, and replays them only to a validated RFC1918/link-local/mDNS LAN station host.
public actor OfflineOutboxQueue {
    public enum EntryKind: String, Codable, Sendable {
        case say
        case command
        case note
    }

    public struct OutboxItem: Codable, Identifiable, Equatable, Sendable {
        public let id: UUID
        public let kind: EntryKind
        public let text: String
        public let commandName: String?
        public let commandArgs: [String: String]?
        public let createdAt: Date

        public init(
            id: UUID = UUID(),
            kind: EntryKind = .say,
            text: String,
            commandName: String? = nil,
            commandArgs: [String: String]? = nil,
            createdAt: Date = Date()
        ) {
            self.id = id
            self.kind = kind
            self.text = text
            self.commandName = commandName
            self.commandArgs = commandArgs
            self.createdAt = createdAt
        }
    }

    private let fileURL: URL
    private let maxItems: Int
    private var items: [OutboxItem]

    public init(fileURL: URL? = nil, maxItems: Int = 25) {
        let baseDir =
            fileURL
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
                .appendingPathComponent("AstraStation", isDirectory: true)
                .appendingPathComponent("outbox.json")
            ?? URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("astra-outbox.json")
        self.fileURL = baseDir
        self.maxItems = max(1, maxItems)
        if let data = try? Data(contentsOf: baseDir),
           let decoded = try? JSONDecoder().decode([OutboxItem].self, from: data)
        {
            self.items = decoded
        } else {
            self.items = []
        }
    }

    public func enqueue(
        _ rawText: String,
        kind: EntryKind = .say,
        commandName: String? = nil,
        commandArgs: [String: String]? = nil
    ) -> OutboxItem? {
        let clean = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }
        let clipped = String(clean.prefix(2000))
        let item = OutboxItem(
            kind: kind,
            text: clipped,
            commandName: commandName?.trimmingCharacters(in: .whitespacesAndNewlines),
            commandArgs: commandArgs
        )
        items.append(item)
        if items.count > maxItems {
            items.removeFirst(items.count - maxItems)
        }
        persist()
        return item
    }

    public func list() -> [OutboxItem] {
        items
    }

    public func remove(id: UUID) {
        items.removeAll { $0.id == id }
        persist()
    }

    /// One queued item the station refused for good, with what it said.
    public struct Refusal: Equatable, Sendable {
        public let item: OutboxItem
        public let status: Int
        public let reason: String
    }

    /// What one flush did: how many items were delivered, and which were refused and dropped.
    public struct FlushResult: Equatable, Sendable {
        public var sent: Int = 0
        public var refused: [Refusal] = []
        /// What the station said when it turned this device away (not signed in, no account,
        /// no longer paired): everything is still queued, and this is what to do about it.
        public var heldBack: String?

        /// Everything the user should be told about this flush, or nil when there is nothing.
        public var notice: String? {
            let parts = [refusalSummary, heldBack.map { "Still queued: \($0)" }].compactMap { $0 }
            return parts.isEmpty ? nil : parts.joined(separator: "\n")
        }

        /// Words for the user naming each refused item and why, or nil when none was refused.
        public var refusalSummary: String? {
            guard !refused.isEmpty else { return nil }
            return refused.map { refusal in
                let text = refusal.item.text
                let shown = text.count > 80 ? String(text.prefix(80)) + "\u{2026}" : text
                return "Not sent: \u{201C}\(shown)\u{201D}. \(refusal.reason)"
            }.joined(separator: "\n")
        }
    }

    /// What the station's answer means for one queued item.
    public enum Answer: Equatable, Sendable {
        /// Delivered: removed from the queue.
        case sent
        /// No answer, busy (429), timed out (408), a fault that may pass (5xx other than
        /// 501), or this device turned away (401; 403 saying what the device needs): kept,
        /// and the flush stops until the next one.
        case later
        /// Refused for good (any other 4xx, 501, or an answer that is none of these):
        /// dropped and told, so it does not hold up what is queued behind it.
        case refused
    }

    /// - Parameter need: the station's JSON `need`, which it sends when what is missing is
    ///   this device's sign-in or account rather than anything about the item.
    public static func answer(forStatus status: Int, need: String? = nil) -> Answer {
        if (200 ..< 300).contains(status) { return .sent }
        // About the device, not the item: dropping it would empty the queue for a sign-in.
        if status == 401 || (status == 403 && need != nil) { return .later }
        if status == 408 || status == 429 { return .later }
        if (500 ..< 600).contains(status), status != 501 { return .later }
        return .refused
    }

    /// The station's JSON `need` (`sign-in`, `account`), if it sent one.
    static func need(in data: Data) -> String? {
        let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        guard let need = object?["need"] as? String, !need.isEmpty else { return nil }
        return need
    }

    /// The station's own words for a refusal (its JSON `error`), or a plain one.
    static func refusalReason(from data: Data, status: Int) -> String {
        if let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let error = object["error"] as? String
        {
            let clean = error.trimmingCharacters(in: .whitespacesAndNewlines)
            if !clean.isEmpty { return String(clean.prefix(300)) }
        }
        let name = HTTPURLResponse.localizedString(forStatusCode: status)
        return "The station refused it (HTTP \(status), \(name))."
    }

    @discardableResult
    public func flush(
        to baseURL: URL,
        bearerToken: String,
        sessionToken: String? = nil,
        pinnedSession: URLSession = .shared
    ) async -> FlushResult {
        var result = FlushResult()
        guard Self.isPrivateLanURL(baseURL), !items.isEmpty else { return result }
        let sayURL = baseURL.appendingPathComponent("say")
        let commandURL = baseURL.appendingPathComponent("api/command")

        sending: for item in items {
            let targetURL = item.kind == .command ? commandURL : sayURL
            var request = URLRequest(url: targetURL)
            request.httpMethod = "POST"
            request.timeoutInterval = 8
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            if !bearerToken.isEmpty {
                request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
            }
            if let sessionToken, !sessionToken.isEmpty {
                request.setValue(sessionToken, forHTTPHeaderField: "X-Session")
            }
            let payload: [String: Any]
            if item.kind == .command {
                payload = [
                    "command": item.commandName ?? item.text,
                    "args": item.commandArgs ?? ["text": item.text],
                ]
            } else {
                payload = ["text": item.text]
            }
            guard let body = try? JSONSerialization.data(withJSONObject: payload) else {
                remove(id: item.id)
                continue
            }
            request.httpBody = body
            do {
                let (data, response) = try await pinnedSession.data(for: request)
                guard let http = response as? HTTPURLResponse else { break sending }
                let need = Self.need(in: data)
                switch Self.answer(forStatus: http.statusCode, need: need) {
                case .sent:
                    remove(id: item.id)
                    result.sent += 1
                case .later:
                    if http.statusCode == 401 || need != nil {
                        result.heldBack = Self.refusalReason(from: data, status: http.statusCode)
                    }
                    break sending
                case .refused:
                    remove(id: item.id)
                    let reason = Self.refusalReason(from: data, status: http.statusCode)
                    result.refused.append(
                        Refusal(item: item, status: http.statusCode, reason: reason)
                    )
                }
            } catch {
                // No answer at all (out of range, the PC off): kept for the next flush.
                break sending
            }
        }
        return result
    }

    public static func isPrivateLanURL(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased(), !host.isEmpty else { return false }
        if host == "localhost" || host == "127.0.0.1" || host.hasSuffix(".local") {
            return true
        }
        let octets = host.split(separator: ".").compactMap { Int($0) }
        guard octets.count == 4, octets.allSatisfy({ (0 ... 255).contains($0) }) else {
            return false
        }
        if octets[0] == 10 { return true }
        if octets[0] == 172, (16 ... 31).contains(octets[1]) { return true }
        if octets[0] == 192, octets[1] == 168 { return true }
        if octets[0] == 100, (64 ... 127).contains(octets[1]) { return true }
        return false
    }

    private func persist() {
        let dir = fileURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        if let data = try? JSONEncoder().encode(items) {
            try? data.write(to: fileURL, options: [.atomic, .completeFileProtection])
        }
    }
}
