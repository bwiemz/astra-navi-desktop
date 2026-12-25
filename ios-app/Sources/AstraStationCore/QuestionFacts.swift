import Foundation

/// What the PC has checked about a question: what it touches, whether it can be undone, whether
/// anything is sent, and why it is asked. Shown before anyone says yes, in this order everywhere.
///
/// The texts are the PC's (`src/shared/questionFacts.ts`) and stay as they came. Nothing is
/// added: a question without all three answers has no facts at all, and the app says so.
public struct QuestionFacts: Codable, Equatable, Sendable {
    public enum Tone: String, Codable, Sendable {
        case plain
        case ok
        case care
        /// Cannot be taken back.
        case final
    }

    public struct Answer: Codable, Equatable, Sendable {
        public let text: String
        public let tone: Tone
    }

    public struct Exact: Codable, Equatable, Sendable {
        public let kind: String
        /// Whole, with a number for every character that does not show.
        public let text: String

        public var label: String {
            kind == "change" ? "Exactly what will change" : "Exactly what will run"
        }
    }

    /// Said in place of the facts of a PC that sends none.
    public static let missing = "Your PC doesn't say what this touches, if it can be undone or if anything is sent."

    /// The question in one sentence; what she wrote about it herself is `herWords`.
    public let title: String
    public let herWords: String
    public let touches: Answer
    public let undo: Answer
    public let sent: Answer
    public let exact: Exact
    public let pcOnly: Bool
    /// Why only the PC may answer. Empty when the PC does not say.
    public let pcOnlyReason: String
    /// What makes the command easy to misread.
    public let warnings: [String]
    /// Why it is asked at all, in the words of the PC's own rules.
    public let reasons: [String]

    enum CodingKeys: String, CodingKey {
        case title, herWords, touches, undo, sent, exact, pcOnly, pcOnlyReason, warnings, reasons
    }

    /// Fails when one of the three answers is missing. Anything else that is missing stays empty.
    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        func line(_ key: CodingKeys) -> String {
            Self.line((try? c.decode(String.self, forKey: key)) ?? "")
        }
        func lines(_ key: CodingKeys) -> [String] {
            ((try? c.decode([String].self, forKey: key)) ?? []).map(Self.line).filter { !$0.isEmpty }
        }
        func answer(_ key: CodingKeys, tone given: Tone? = nil) throws -> Answer {
            let one = try c.nestedContainer(keyedBy: PartKeys.self, forKey: key)
            let text = Self.line(try one.decode(String.self, forKey: .text))
            guard !text.isEmpty else {
                throw DecodingError.dataCorruptedError(forKey: .text, in: one, debugDescription: "an empty answer")
            }
            // An answer nobody marked is drawn as the worse one.
            return Answer(text: text, tone: given ?? (try? one.decode(Tone.self, forKey: .tone)) ?? .care)
        }
        title = line(.title)
        herWords = line(.herWords)
        touches = try answer(.touches, tone: .plain)
        undo = try answer(.undo)
        sent = try answer(.sent)
        let whole = try? c.nestedContainer(keyedBy: PartKeys.self, forKey: .exact)
        exact = Exact(
            kind: (try? whole?.decode(String.self, forKey: .kind)) ?? "none",
            text: Self.written((try? whole?.decode(String.self, forKey: .text)) ?? "", breaks: true)
        )
        pcOnly = (try? c.decode(Bool.self, forKey: .pcOnly)) ?? false
        pcOnlyReason = line(.pcOnlyReason)
        warnings = lines(.warnings)
        reasons = lines(.reasons)
    }

    private enum PartKeys: String, CodingKey {
        case text, tone, kind
    }

    private struct Mark: Decodable { let pcOnly: Bool }

    /// The facts of a card and whether they leave the answer to the PC. Facts that can't be read
    /// are none, and never a reason to lose the question.
    static func on<Keys: CodingKey>(
        _ card: KeyedDecodingContainer<Keys>, forKey key: Keys
    ) -> (facts: QuestionFacts?, onlyAtPC: Bool) {
        let mark = try? card.decode(Mark.self, forKey: key)
        return (try? card.decode(QuestionFacts.self, forKey: key), mark?.pcOnly == true)
    }

    /// How many letters there are to read, without `exact`.
    public var length: Int {
        ([title, herWords, touches.text, undo.text, sent.text] + warnings + reasons)
            .reduce(0) { $0 + $1.count }
    }

    /// No sentence of the PC's own is longer; a longer one is somebody else's text.
    private static let most = 5_000

    private static func line(_ text: String) -> String {
        let whole = written(text, breaks: false).trimmingCharacters(in: .whitespaces)
        return whole.count > most ? String(whole.prefix(most - 1)) + "\u{2026}" : whole
    }

    /// Every character that draws nothing or turns its neighbours round is written as its number,
    /// as the PC does it, so that no text can pass for another or for a second line of these.
    /// - Parameter breaks: whether line breaks, tabs and gaps stay; otherwise they are one space.
    public static func written(_ text: String, breaks: Bool) -> String {
        var out = String.UnicodeScalarView()
        for letter in text.unicodeScalars {
            let gap = letter.properties.isWhitespace
            if gap, !breaks {
                if let last = out.last, last != " " { out.append(" ") }
            } else if letter == " " || (breaks && (letter == "\n" || letter == "\t")) {
                out.append(letter)
            } else if gap || isUnseen(letter) {
                let number = String(letter.value, radix: 16, uppercase: true)
                let zeros = String(repeating: "0", count: max(0, 4 - number.count))
                out.append(contentsOf: "<U+\(zeros)\(number)>".unicodeScalars)
            } else {
                out.append(letter)
            }
        }
        return String(out)
    }

    private static let blank: Set<UInt32> = [
        0x034F, 0x115F, 0x1160, 0x17B4, 0x17B5, 0x2800, 0x3164, 0xFFA0, 0xFFFC,
    ]

    /// As `UNSEEN` in `src/core/unseen.ts`.
    private static func isUnseen(_ letter: Unicode.Scalar) -> Bool {
        switch letter.properties.generalCategory {
        case .control, .format, .surrogate, .lineSeparator, .paragraphSeparator: return true
        default: return letter.properties.isVariationSelector || blank.contains(letter.value)
        }
    }
}
