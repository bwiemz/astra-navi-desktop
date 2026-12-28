#if os(watchOS)
import AstraStationCore
import SwiftUI

/// The look of the shared design on a watch: always dark, on the black of its screen.
extension Color {
    private static func watch(_ rgb: UInt32, alpha: Double = 1) -> Color {
        Color(
            .sRGB,
            red: Double((rgb >> 16) & 0xFF) / 255,
            green: Double((rgb >> 8) & 0xFF) / 255,
            blue: Double(rgb & 0xFF) / 255,
            opacity: alpha
        )
    }

    static let watchCard = watch(0x10233F)
    static let watchSky = watch(0x62E3FF)
    static let watchOnSky = watch(0x03131F)
    static let watchBlush = watch(0xFF8AC2)
    static let watchSun = watch(0xFFC873)
    static let watchDanger = watch(0xFF9384)
    static let watchText = watch(0xEAF6FF)
    static let watchSoft = watch(0xADC4E0)
    static let watchEdge = watch(0x587AA6)
    static let watchQuiet = watch(0x76ACFF, alpha: 0.17)
    static let watchThinking = watch(0x7FB0FF)
    static let watchWorried = watch(0x9AA8DE)
    static let watchInk = watch(0x12284A)
    static let watchCheek = watch(0xE0689F, alpha: 0.5)
    static let watchDiscHigh = watch(0xCDEBFF)
    static let watchDiscLow = watch(0x8FC2E8)
}

extension AstraMood {
    var watchRing: Color {
        switch self {
        case .neutral: return Color.watchSky
        case .happy, .excited, .smug, .surprised: return Color.watchBlush
        case .thinking: return Color.watchThinking
        case .worried, .sad: return Color.watchWorried
        }
    }
}

/// Text styles. The smallest is a footnote; all follow the watch's text size.
enum WatchType {
    static let title = Font.system(.headline, design: .rounded)
    static let body = Font.system(.body, design: .rounded)
    static let small = Font.system(.footnote, design: .rounded)
    static let command = Font.system(.footnote, design: .monospaced)
}

/// One button across the whole width, 48 points high. A filled one is the thing to do on its
/// page; there is one at most.
struct WatchButtonStyle: ButtonStyle {
    /// What a filled one is filled with; nil for a quiet one.
    let fill: Color?

    func makeBody(configuration: Configuration) -> some View {
        WatchButtonLabel(fill: fill, isPressed: configuration.isPressed, label: configuration.label)
    }
}

private struct WatchButtonLabel<Label: View>: View {
    let fill: Color?
    let isPressed: Bool
    let label: Label

    @Environment(\.isEnabled) private var isEnabled

    var body: some View {
        label
            .font(WatchType.title)
            .multilineTextAlignment(.center)
            .foregroundStyle(fill == nil ? Color.watchText : Color.watchOnSky)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(maxWidth: .infinity, minHeight: 48)
            .background(
                fill ?? Color.watchQuiet,
                in: RoundedRectangle(cornerRadius: 16, style: .continuous)
            )
            .opacity(isEnabled ? (isPressed ? 0.8 : 1) : 0.5)
    }
}

extension ButtonStyle where Self == WatchButtonStyle {
    static var watchMain: WatchButtonStyle { WatchButtonStyle(fill: .watchSky) }
    /// Says yes to what cannot be taken back.
    static var watchFinal: WatchButtonStyle { WatchButtonStyle(fill: .watchDanger) }
    static var watchQuiet: WatchButtonStyle { WatchButtonStyle(fill: nil) }
}

/// Something that happened, said until the person taps it away.
struct WatchResult: View {
    let text: String
    let onClose: () -> Void

    var body: some View {
        Button(action: onClose) {
            VStack(alignment: .leading, spacing: 4) {
                Text(text)
                    .font(WatchType.small)
                    .foregroundStyle(Color.watchText)
                    .fixedSize(horizontal: false, vertical: true)
                Text("Tap to close")
                    .font(WatchType.small)
                    .foregroundStyle(Color.watchSoft)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(Color.watchCard, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
        }
        .buttonStyle(.plain)
    }
}
#endif
