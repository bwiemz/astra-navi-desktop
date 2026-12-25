#if os(iOS)
import AstraStationCore
import SwiftUI
import UIKit
#if canImport(WidgetKit)
import WidgetKit
#endif

// The shared look, in one place for the app, the widget and the Live Activity. The values are
// the ones the Station's page uses (`--bg`, `--surface`, `--accent` ...), so the native screens
// and the page read as one app. No colour is written out anywhere else.

extension UIColor {
    convenience init(rgb: UInt32, alpha: CGFloat = 1) {
        self.init(
            red: CGFloat((rgb >> 16) & 0xFF) / 255,
            green: CGFloat((rgb >> 8) & 0xFF) / 255,
            blue: CGFloat(rgb & 0xFF) / 255,
            alpha: alpha
        )
    }

    /// The page's own ground, shown by the web view until the page has drawn itself.
    static let astraPage = UIColor { traits in
        traits.userInterfaceStyle == .dark ? UIColor(rgb: 0x081427) : UIColor(rgb: 0xEAF1F9)
    }
}

extension Color {
    static func astra(_ light: UInt32, _ dark: UInt32, lightAlpha: CGFloat = 1, darkAlpha: CGFloat = 1) -> Color {
        Color(uiColor: UIColor { traits in
            traits.userInterfaceStyle == .dark
                ? UIColor(rgb: dark, alpha: darkAlpha)
                : UIColor(rgb: light, alpha: lightAlpha)
        })
    }

    static let astraPage = Color(uiColor: UIColor.astraPage)
    static let astraCard = astra(0xFFFFFF, 0x10233F)
    static let astraField = astra(0xF3F8FD, 0x0B1B34)
    static let astraEdge = astra(0x7488A3, 0x587AA6)
    static let astraText = astra(0x0C1F38, 0xEAF6FF)
    static let astraSoft = astra(0x3C5472, 0xADC4E0)
    static let astraAccent = astra(0x076A93, 0x62E3FF)
    static let astraFill = astra(0x0A79A6, 0x62E3FF)
    static let astraOnFill = astra(0xFFFFFF, 0x03131F)
    static let astraHers = astra(0xC2417F, 0xFF8AC2)
    static let astraAsk = astra(0x7D4C00, 0xFFC873)
    static let astraDanger = astra(0xB0281A, 0xFF9384)
    static let astraOK = astra(0x0A6E4C, 0x6CF5C2)
    static let astraLine = astra(0x123A6C, 0x96CDFF, lightAlpha: 0.13, darkAlpha: 0.12)
    static let astraQuiet = astra(0x1E5AA0, 0x76ACFF, lightAlpha: 0.11, darkAlpha: 0.17)
    static let astraAccentSoft = astra(0x0984A8, 0x62E3FF, lightAlpha: 0.12, darkAlpha: 0.13)
    static let astraAskSoft = astra(0xF0A528, 0xFFC266, lightAlpha: 0.20, darkAlpha: 0.14)
    static let astraDangerSoft = astra(0xD73C28, 0xFF6E5A, lightAlpha: 0.11, darkAlpha: 0.16)
    static let astraDiscHigh = astra(0xD6ECFA, 0xCDEBFF)
    static let astraDiscLow = astra(0x9CC9E6, 0x8FC2E8)
}

extension AstraMood {
    /// Ring and glow. Buttons, links and text never take a mood's colour.
    var ringColor: Color {
        switch self {
        case .neutral: return Color.astra(0x0A8CB4, 0x62E3FF)
        case .happy, .excited, .smug, .surprised: return Color.astra(0xCE4A8A, 0xFF8AC2)
        case .thinking: return Color.astra(0x3A70CD, 0x7FB0FF)
        case .worried, .sad: return Color.astra(0x6474B2, 0x9AA8DE)
        }
    }
}

/// Text styles. All follow the system's text size; none has a fixed one.
enum AstraType {
    static let page = Font.system(.title2, design: .rounded).weight(.bold)
    static let title = Font.system(.title3, design: .rounded).weight(.semibold)
    static let body = Font.system(.callout, design: .rounded)
    static let bodyStrong = Font.system(.callout, design: .rounded).weight(.semibold)
    static let small = Font.system(.subheadline, design: .rounded)
    static let meta = Font.system(.footnote, design: .rounded)
    static let metaStrong = Font.system(.footnote, design: .rounded).weight(.semibold)
    static let command = Font.system(.footnote, design: .monospaced)
}

enum AstraShape {
    static let card: CGFloat = 16
    static let sheet: CGFloat = 28
    static let target: CGFloat = 48

    static var rounded: RoundedRectangle {
        RoundedRectangle(cornerRadius: card, style: .continuous)
    }
}

/// The one movement there is, or none when the person asked for less.
enum AstraMotion {
    static func settle(reduced: Bool) -> Animation? {
        reduced ? nil : Animation.timingCurve(0.2, 0.8, 0.2, 1, duration: 0.26)
    }
}

// MARK: - buttons

enum AstraButtonRole {
    /// The one filled button of a view.
    case main
    case quiet
    /// Says yes to losing something.
    case loss
}

struct AstraButtonStyle: ButtonStyle {
    let role: AstraButtonRole

    func makeBody(configuration: Configuration) -> some View {
        AstraButtonLabel(role: role, isPressed: configuration.isPressed, label: configuration.label)
    }
}

private struct AstraButtonLabel<Label: View>: View {
    let role: AstraButtonRole
    let isPressed: Bool
    let label: Label

    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        label
            .font(AstraType.bodyStrong)
            .multilineTextAlignment(.center)
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .frame(maxWidth: .infinity, minHeight: AstraShape.target)
            .foregroundStyle(ink)
            .background(ground, in: AstraShape.rounded)
            .contentShape(AstraShape.rounded)
            .opacity(isEnabled ? (isPressed ? 0.8 : 1) : 0.45)
    }

    private var ink: Color {
        switch role {
        case .main: return Color.astraOnFill
        case .quiet: return Color.astraText
        case .loss: return Color.astraDanger
        }
    }

    private var ground: Color {
        switch role {
        case .main: return Color.astraFill
        case .quiet: return Color.astraQuiet
        case .loss: return Color.astraDangerSoft
        }
    }
}

extension ButtonStyle where Self == AstraButtonStyle {
    static var astraMain: AstraButtonStyle { AstraButtonStyle(role: .main) }
    static var astraQuiet: AstraButtonStyle { AstraButtonStyle(role: .quiet) }
    static var astraLoss: AstraButtonStyle { AstraButtonStyle(role: .loss) }
}

// MARK: - cards, rows, notes, fields

/// A group of things that belong together. Never put one inside another.
struct AstraCard<Content: View>: View {
    private let spacing: CGFloat
    private let content: Content

    init(spacing: CGFloat = 12, @ViewBuilder content: () -> Content) {
        self.spacing = spacing
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: spacing) {
            content
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.astraCard, in: AstraShape.rounded)
    }
}

struct AstraHeading: View {
    let text: String

    var body: some View {
        Text(text)
            .font(AstraType.title)
            .foregroundStyle(Color.astraText)
            .fixedSize(horizontal: false, vertical: true)
            .accessibilityAddTraits(.isHeader)
    }
}

/// A row that leads somewhere: an icon, what it is, and one line about it.
struct AstraRow: View {
    let icon: String
    let title: String
    let detail: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(AstraType.title)
                    .foregroundStyle(Color.astraAccent)
                    .frame(width: 32)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(AstraType.bodyStrong)
                        .foregroundStyle(Color.astraText)
                    if !detail.isEmpty {
                        Text(detail)
                            .font(AstraType.meta)
                            .foregroundStyle(Color.astraSoft)
                    }
                }
                .multilineTextAlignment(.leading)
                Spacer(minLength: 8)
                Image(systemName: "chevron.forward")
                    .font(AstraType.metaStrong)
                    .foregroundStyle(Color.astraSoft)
                    .accessibilityHidden(true)
            }
            .frame(minHeight: AstraShape.target)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

struct AstraDivider: View {
    var body: some View {
        Rectangle()
            .fill(Color.astraLine)
            .frame(height: 1)
            .accessibilityHidden(true)
    }
}

/// Something to say that a view keeps until the next thing happens.
struct AstraNotice: Equatable {
    let text: String
    let tone: AstraNote.Tone
}

/// One sentence that says how something went, or what is wrong.
struct AstraNote: View {
    enum Tone {
        case plain
        case good
        case care
        case trouble
    }

    let text: String
    var tone: Tone = .plain

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            if let icon {
                Image(systemName: icon)
                    .accessibilityHidden(true)
            }
            Text(text)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(AstraType.small)
        .foregroundStyle(color)
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var icon: String? {
        switch tone {
        case .plain: return nil
        case .good: return "checkmark.circle.fill"
        case .care: return "info.circle.fill"
        case .trouble: return "exclamationmark.triangle.fill"
        }
    }

    private var color: Color {
        switch tone {
        case .plain: return Color.astraSoft
        case .good: return Color.astraOK
        case .care: return Color.astraAsk
        case .trouble: return Color.astraDanger
        }
    }
}

/// A name and its value, one under the other when the text is large.
struct AstraFact: View {
    let name: String
    let value: String

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                nameText
                Spacer(minLength: 12)
                valueText.multilineTextAlignment(.trailing)
            }
            VStack(alignment: .leading, spacing: 2) {
                nameText
                valueText
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var nameText: some View {
        Text(name)
            .font(AstraType.small)
            .foregroundStyle(Color.astraSoft)
    }

    private var valueText: some View {
        Text(value)
            .font(AstraType.small)
            .foregroundStyle(Color.astraText)
    }
}

/// A labelled box to type in. The label stays when something is typed.
struct AstraField: View {
    let label: String
    let example: String
    let problem: String?
    var isCode = false
    @Binding var text: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label)
                .font(AstraType.metaStrong)
                .foregroundStyle(Color.astraText)
                .accessibilityHidden(true)
            TextField(example, text: $text, axis: isCode ? .vertical : .horizontal)
                .font(isCode ? AstraType.command : AstraType.body)
                .foregroundStyle(Color.astraText)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled(true)
                .padding(.horizontal, 12)
                .padding(.vertical, 12)
                .frame(minHeight: AstraShape.target)
                .background(Color.astraField, in: AstraShape.rounded)
                .overlay(
                    AstraShape.rounded.strokeBorder(
                        problem == nil ? Color.astraEdge : Color.astraDanger,
                        lineWidth: 1
                    )
                )
                .accessibilityLabel(label)
            if let problem {
                AstraNote(text: problem, tone: .trouble)
            }
        }
    }
}

/// What a command looks like: whole, in one font, never cut short.
struct AstraCommandText: View {
    let command: String

    var body: some View {
        Text(command)
            .font(AstraType.command)
            .foregroundStyle(Color.astraText)
            .textSelection(.enabled)
            .fixedSize(horizontal: false, vertical: true)
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color.astraField, in: AstraShape.rounded)
    }
}

// MARK: - pages and sheets

/// The ground of every native screen: it scrolls when the text is large, and stays readable
/// on an iPad.
struct AstraScroll<Content: View>: View {
    private let content: Content

    init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                content
            }
            .padding(16)
            .frame(maxWidth: 560, alignment: .leading)
            .frame(maxWidth: .infinity)
        }
        .background(Color.astraPage.ignoresSafeArea())
    }
}

struct AstraSheet<Content: View>: View {
    private let title: String
    private let closeTitle: String
    private let onClose: () -> Void
    private let content: Content

    init(
        title: String,
        closeTitle: String = "Done",
        onClose: @escaping () -> Void,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.closeTitle = closeTitle
        self.onClose = onClose
        self.content = content()
    }

    var body: some View {
        NavigationStack {
            AstraScroll {
                content
            }
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) {
                    Button(closeTitle, action: onClose)
                }
            }
        }
        .tint(Color.astraAccent)
        .astraSheetCorners()
    }
}

extension View {
    @ViewBuilder
    func astraSheetCorners() -> some View {
        if #available(iOS 16.4, *) {
            self.presentationCornerRadius(AstraShape.sheet)
        } else {
            self
        }
    }

    #if canImport(WidgetKit)
    /// From iOS 17 a widget must hand its background to the system; without this it shows
    /// "Please adopt containerBackground API" instead of its content.
    @ViewBuilder
    func astraWidgetGround(_ color: Color) -> some View {
        if #available(iOS 17.0, *) {
            self.containerBackground(color, for: .widget)
        } else {
            self
                .padding(16)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(color)
        }
    }
    #endif
}
#endif
