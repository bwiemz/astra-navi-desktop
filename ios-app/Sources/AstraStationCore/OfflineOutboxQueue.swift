import Foundation

/// Thread-safe, disk-backed capped offline outbox queue for Astra Station iOS.
///
/// Stores pending user utterances or voice-note transcripts locally while away from home
/// Wi-Fi, and sends them to the paired Station only: over a connection pinned to the
/// certificate stored at pairing, as the paired device, under a signed-in session.
///
/// Every item names the PC it is for. It is sent to that one, and it is kept only while that
/// pairing lasts.
public actor OfflineOutboxQueue {
    /// The app's one queue, over the default file. Everything in the app that queues or
    /// sends uses this, so two copies never overwrite each other's file.
    public static let shared = OfflineOutboxQueue()

    public enum EntryKind: String, Codable, Sendable {
        case say
        case command
        case note
        case approval
        case offlineTurn
    }

    public struct OutboxItem: Codable, Identifiable, Equatable, Sendable {
        /// Goes to the PC with the words (`StationRequests.messageIdKey`).
        public let id: UUID
        public let kind: EntryKind
        public let text: String
        public let commandName: String?
        public let commandArgs: [String: String]?
        public let approvalId: String?
        public let approvalAllow: Bool?
        public let offlineTurn: OfflineTurnPayload?
        public let createdAt: Date
        /// The certificate fingerprint of the PC it is for. Nil when no PC was paired yet, and
        /// for what an earlier build kept: those wait for whichever comes.
        public let station: String?

        public init(
            id: UUID = UUID(),
            kind: EntryKind = .say,
            text: String,
            commandName: String? = nil,
            commandArgs: [String: String]? = nil,
            approvalId: String? = nil,
            approvalAllow: Bool? = nil,
            offlineTurn: OfflineTurnPayload? = nil,
            createdAt: Date = Date(),
            station: String? = nil
        ) {
            self.id = id
            self.kind = kind
            self.text = text
            self.commandName = commandName
            self.commandArgs = commandArgs
            self.approvalId = approvalId
            self.approvalAllow = approvalAllow
            self.offlineTurn = offlineTurn
            self.createdAt = createdAt
            self.station = station
        }

        func isFor(_ pin: StationPin) -> Bool {
            station == nil || station == pin.hex
        }
    }

    private let fileURL: URL
    private let maxItems: Int
    private var items: [OutboxItem] {
        get {
            readIfNeeded()
            return known
        }
        set { known = newValue }
    }
    private var known: [OutboxItem]
    /// True while the file is there and can't be read: iOS and watchOS also start the app while the
    /// device is locked. It is tried again with every use, and never written over until then.
    private var isUnread: Bool
    /// True while a flush is under way: a second one started meanwhile sends nothing, so no
    /// item is ever sent twice.
    private var flushing = false

    public init(fileURL: URL? = nil, maxItems: Int = 25) {
        let baseDir =
            fileURL
            ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
                .appendingPathComponent("AstraStation", isDirectory: true)
                .appendingPathComponent("outbox.json")
            ?? URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("astra-outbox.json")
        self.fileURL = baseDir
        self.maxItems = max(1, maxItems)
        let kept = Self.read(baseDir)
        self.known = kept ?? []
        self.isUnread = kept == nil
    }

    /// Nil when there is a file that can't be read now. One that makes no sense is an empty one.
    private static func read(_ file: URL) -> [OutboxItem]? {
        guard FileManager.default.fileExists(atPath: file.path) else { return [] }
        guard let data = try? Data(contentsOf: file) else { return nil }
        return (try? JSONDecoder().decode([OutboxItem].self, from: data)) ?? []
    }

    private func readIfNeeded() {
        guard isUnread, let kept = Self.read(fileURL) else { return }
        isUnread = false
        let since = known
        known = Array((kept + since).suffix(maxItems))
        if !since.isEmpty { persist() }
    }

    // MARK: - keeping something for one PC

    /// Keeps words for the PC they were said to. Nil, and nothing of them stays, when they are
    /// empty or that pairing is over. `id` is the message's own when it was sent before.
    public func enqueue(
        _ rawText: String,
        kind: EntryKind = .say,
        id: UUID = UUID(),
        for station: PairedStation
    ) async -> OutboxItem? {
        await keep(enqueue(rawText, kind: kind, id: id, pin: station.pin)) { await station.isCurrent }
    }

    /// Keeps an answer to a question of the PC that asked it. Nil as above.
    public func enqueueApproval(
        id approvalId: String,
        allow: Bool,
        title: String = "Mission approval",
        for station: PairedStation
    ) async -> OutboxItem? {
        await keep(enqueueApproval(id: approvalId, allow: allow, title: title, pin: station.pin)) {
            await station.isCurrent
        }
    }

    /// Keeps a turn that was talked without the PC, for the PC it is to be told to. Nil as above.
    public func enqueueOfflineTurn(_ turn: OfflineTurnPayload, for station: PairedStation) async -> OutboxItem? {
        await keep(enqueueOfflineTurn(turn, pin: station.pin)) { await station.isCurrent }
    }

    /// The same for what was sent and didn't get through: only while `source` still gives the PC
    /// it was sent to.
    func enqueue(
        _ text: String,
        id: UUID,
        after sent: StationCredentials,
        from source: any StationSessionSource
    ) async -> OutboxItem? {
        await keep(enqueue(text, id: id, pin: sent.pin)) { await source.credentials()?.pin == sent.pin }
    }

    func enqueueApproval(
        id: String,
        allow: Bool,
        title: String,
        after sent: StationCredentials,
        from source: any StationSessionSource
    ) async -> OutboxItem? {
        await keep(enqueueApproval(id: id, allow: allow, title: title, pin: sent.pin)) {
            await source.credentials()?.pin == sent.pin
        }
    }

    /// Asked once the item is in the queue: a pairing that ends after the answer empties the
    /// queue after it too, so nothing is missed in between.
    private func keep(_ item: OutboxItem?, while lasts: () async -> Bool) async -> OutboxItem? {
        guard let item else { return nil }
        if await lasts() { return item }
        remove(id: item.id)
        return nil
    }

    func enqueue(
        _ rawText: String,
        kind: EntryKind = .say,
        id: UUID = UUID(),
        commandName: String? = nil,
        commandArgs: [String: String]? = nil,
        pin: StationPin? = nil
    ) -> OutboxItem? {
        let clean = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return nil }
        let clipped = String(clean.prefix(2000))
        // A name that is only spaces is no name: the text then stands for it.
        let name = commandName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let item = OutboxItem(
            id: id,
            kind: kind,
            text: clipped,
            commandName: (name?.isEmpty ?? true) ? nil : name,
            commandArgs: commandArgs,
            station: pin?.hex
        )
        items.append(item)
        if items.count > maxItems {
            items.removeFirst(items.count - maxItems)
        }
        persist()
        return item
    }

    /// Queues a one-tap Watch/iOS approval decision for offline retry, deduplicated by `id`.
    /// Rejects malformed approval IDs fail-closed.
    func enqueueApproval(
        id approvalId: String,
        allow: Bool,
        title: String = "Mission approval",
        pin: StationPin? = nil
    ) -> OutboxItem? {
        guard ApprovalCard.isValidApprovalId(approvalId) else { return nil }
        let label = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let actionWord = allow ? "Approve" : "Deny"
        let displayText = label.isEmpty ? "\(actionWord) \(approvalId)" : "\(actionWord): \(String(label.prefix(120)))"
        // Idempotent replacement: at most one queued decision per approvalId.
        items.removeAll { $0.kind == .approval && $0.approvalId == approvalId }
        let item = OutboxItem(
            kind: .approval,
            text: displayText,
            approvalId: approvalId,
            approvalAllow: allow,
            station: pin?.hex
        )
        items.append(item)
        if items.count > maxItems {
            items.removeFirst(items.count - maxItems)
        }
        persist()
        return item
    }

    /// Queues an offline conversation turn for `POST /api/sync/offline-turns`, deduplicated by `turn.id`.
    func enqueueOfflineTurn(_ turn: OfflineTurnPayload, pin: StationPin? = nil) -> OutboxItem? {
        let cleanId = turn.id.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanSaid = turn.said.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanReply = turn.reply.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanId.isEmpty, !cleanSaid.isEmpty, !cleanReply.isEmpty else { return nil }
        if let existing = items.first(where: { $0.kind == .offlineTurn && $0.offlineTurn?.id == cleanId }) {
            return existing
        }
        let item = OutboxItem(
            kind: .offlineTurn,
            text: String(cleanSaid.prefix(200)),
            offlineTurn: turn,
            station: pin?.hex
        )
        items.append(item)
        if items.count > maxItems {
            items.removeFirst(items.count - maxItems)
        }
        persist()
        return item
    }

    /// Returns all currently queued offline conversation turns in FIFO order.
    public func pendingOfflineTurns() -> [OfflineTurnPayload] {
        items.compactMap { $0.kind == .offlineTurn ? $0.offlineTurn : nil }
    }

    /// Those of them that are for the PC with this certificate.
    func pendingOfflineTurns(for pin: StationPin) -> [OfflineTurnPayload] {
        items.compactMap { $0.kind == .offlineTurn && $0.isFor(pin) ? $0.offlineTurn : nil }
    }

    /// Removes offline turns whose IDs were acknowledged by `POST /api/sync/offline-turns`.
    public func removeOfflineTurns(ids: Set<String>) {
        guard !ids.isEmpty else { return }
        items.removeAll { item in
            guard item.kind == .offlineTurn, let turnId = item.offlineTurn?.id else { return false }
            return ids.contains(turnId)
        }
        persist()
    }

    public func list() -> [OutboxItem] {
        items
    }

    public func remove(id: UUID) {
        items.removeAll { $0.id == id }
        persist()
    }

    /// The PC all this was meant for is no longer the paired one: nothing of it goes to another.
    public func removeAll() {
        guard !items.isEmpty || isUnread else { return }
        items.removeAll()
        if isUnread {
            // What can't be read can still be deleted.
            isUnread = (try? FileManager.default.removeItem(at: fileURL)) == nil
        } else {
            persist()
        }
    }

    /// Drops what waits for another PC than this one. It missed the end of that pairing: the app
    /// was stopped, or the file could not be read because the device was locked.
    func drop(notFor pin: StationPin) {
        guard items.contains(where: { !$0.isFor(pin) }) else { return }
        items.removeAll { !$0.isFor(pin) }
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
        /// The items that were delivered.
        var sentIds: Set<UUID> = []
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

    /// Said when there is nothing to send with: no address, no certificate pin, or no
    /// device token.
    public static let notPairedNotice = "This phone is not paired with a station yet."
    /// Said when the phone is paired but nobody is signed in.
    public static let signInNotice = "Open Astra Station and sign in to send what is queued."
    /// The `need` the Station sends with a 401 when the session is over or absent.
    static let needsSignIn = "sign-in"

    /// Sends what is queued, oldest first, to the paired Station.
    ///
    /// Nothing is sent unless `source` has an address, a certificate pin, a device token and
    /// a sign-in session; every request goes through a session pinned to that certificate.
    /// When the Station says the session is over (401, `need: sign-in`), `source` is asked
    /// once to sign in again and that item is tried once more; a second refusal leaves the
    /// whole queue waiting.
    @discardableResult
    public func flush(
        using source: any StationSessionSource,
        transport: StationTransport = .pinned
    ) async -> FlushResult {
        var result = FlushResult()
        guard !flushing, !items.isEmpty else { return result }
        flushing = true
        defer { flushing = false }

        guard var credentials = await source.credentials() else {
            result.heldBack = Self.notPairedNotice
            return result
        }
        guard credentials.session != nil else {
            result.heldBack = Self.signInNotice
            return result
        }
        drop(notFor: credentials.pin)
        let pinnedSession = transport.makeSession(credentials.pin)
        defer { pinnedSession.finishTasksAndInvalidate() }
        var askedToSignInAgain = false

        sending: for item in items {
            while true {
                // Removed (by the user, or by the cap) while an earlier item was on its way.
                guard items.contains(where: { $0.id == item.id }) else { continue sending }
                // Nothing the Station has not refused is ever dropped: with no request to
                // make, everything waits.
                guard let request = StationRequests.request(sending: item, with: credentials) else {
                    break sending
                }
                let data: Data
                let http: HTTPURLResponse
                do {
                    let (body, response) = try await pinnedSession.data(for: request)
                    guard let answered = response as? HTTPURLResponse else { break sending }
                    data = body
                    http = answered
                } catch {
                    // No answer at all (out of range, the PC off, a certificate that is not
                    // the pinned one): kept for the next flush.
                    break sending
                }
                let need = Self.need(in: data)
                if http.statusCode == 401, need == Self.needsSignIn, !askedToSignInAgain {
                    askedToSignInAgain = true
                    if let fresh = await source.renew(after: credentials),
                       fresh.session != nil,
                       fresh.session != credentials.session,
                       fresh.pin == credentials.pin,
                       fresh.address == credentials.address
                    {
                        credentials = fresh
                        continue
                    }
                    result.heldBack = Self.refusalReason(from: data, status: http.statusCode)
                    break sending
                }
                switch Self.answer(forStatus: http.statusCode, need: need) {
                case .sent:
                    remove(id: item.id)
                    result.sent += 1
                    result.sentIds.insert(item.id)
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
                continue sending
            }
        }
        return result
    }

    /// What became of one message. The queue may have sent, refused or held back others with it.
    public enum Fate: Equatable, Sendable {
        case sent
        /// It is in the queue still.
        case waits
        /// The station refused it for good; the flush says why.
        case refused
        /// Neither sent nor kept: the pairing it was meant for is over.
        case dropped
    }

    /// Keeps words for the PC they were said to, sends what waits when `sending`, and tells what
    /// became of these words. For a place like Siri, where that answer is all the person gets.
    /// Nil when there are no words.
    public func tell(
        _ words: String,
        sending: Bool = true,
        for station: PairedStation,
        transport: StationTransport = .pinned
    ) async -> (fate: Fate, flushed: FlushResult)? {
        guard !words.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        guard let item = await enqueue(words, for: station) else { return (.dropped, FlushResult()) }
        let flushed = sending ? await flush(using: station, transport: transport) : FlushResult()
        if flushed.sentIds.contains(item.id) { return (.sent, flushed) }
        if flushed.refused.contains(where: { $0.item.id == item.id }) { return (.refused, flushed) }
        // The pairing ends a moment before the queue is emptied for it.
        let lasts = await station.isCurrent
        return (lasts && items.contains(where: { $0.id == item.id }) ? .waits : .dropped, flushed)
    }

    public static func isPrivateLanURL(_ url: URL) -> Bool {
        guard let host = url.host?.lowercased(), !host.isEmpty else { return false }
        if host == "localhost" || host == "127.0.0.1" || host.hasSuffix(".local") {
            return true
        }
        if PrivateMeshValidator.isTailscaleMagicDns(host) || PrivateMeshValidator.isLoopbackIpv6(host) {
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

    #if os(iOS) || os(watchOS)
    /// On iPhone and Apple Watch the file is readable only while the device is unlocked.
    private static let writeOptions: Data.WritingOptions = [.atomic, .completeFileProtection]
    #else
    /// Anywhere else only the tests run, and mobile file protection does not apply.
    private static let writeOptions: Data.WritingOptions = [.atomic]
    #endif

    private func persist() {
        guard !isUnread else { return }
        let dir = fileURL.deletingLastPathComponent()
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        if let data = try? JSONEncoder().encode(items) {
            try? data.write(to: fileURL, options: Self.writeOptions)
        }
    }
}
