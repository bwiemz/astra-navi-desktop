#if os(iOS)
import AstraStationCore
import SwiftUI

/// Where she stands, told by the form of her ring as well as by its colour, so it does not
/// depend on seeing colours.
enum AstraRingForm: Equatable {
    /// She is here: a whole ring.
    case here
    /// She is working on something: an open ring.
    case thinking
    /// She is listening or speaking: a double ring.
    case talking
    /// The PC can't be reached: a dashed grey ring.
    case away

    init(status: CompanionDisplayStatus) {
        switch status {
        case .offline: self = .away
        case .thinking, .missionRunning: self = .thinking
        case .approvalWaiting, .recoveryWaiting, .handoffReady, .ready: self = .here
        }
    }
}

struct AstraRing: View {
    let form: AstraRingForm
    let color: Color
    let lineWidth: CGFloat

    var body: some View {
        switch form {
        case .here:
            Circle()
                .strokeBorder(color, lineWidth: lineWidth)
        case .thinking:
            Circle()
                .trim(from: 0, to: 0.74)
                .stroke(color, style: StrokeStyle(lineWidth: lineWidth, lineCap: .round))
                .rotationEffect(.degrees(-90))
                .padding(lineWidth / 2)
        case .talking:
            ZStack {
                Circle()
                    .strokeBorder(color, lineWidth: lineWidth)
                Circle()
                    .strokeBorder(color.opacity(0.6), lineWidth: max(1, lineWidth * 0.5))
                    .padding(lineWidth * 1.8)
            }
        case .away:
            Circle()
                .strokeBorder(
                    Color.astraEdge,
                    style: StrokeStyle(lineWidth: lineWidth, dash: [lineWidth * 2.2, lineWidth * 1.6])
                )
        }
    }
}

/// Her face in her ring. Drawn, not a picture, so it is sharp at any size and costs a widget
/// nothing to load.
public struct AstraMoodFaceView: View {
    public let mood: AstraMood
    public let status: CompanionDisplayStatus
    public let size: CGFloat

    public init(mood: AstraMood, status: CompanionDisplayStatus = .ready, size: CGFloat = 64) {
        self.mood = mood
        self.status = status
        self.size = size
    }

    public var body: some View {
        let line = max(2, size * 0.055)
        ZStack {
            AstraRing(form: AstraRingForm(status: status), color: mood.ringColor, lineWidth: line)
            AstraFaceDrawing(mood: status == .offline ? .neutral : mood)
                .padding(line * 1.9)
                .saturation(status == .offline ? 0 : 1)
                .opacity(status == .offline ? 0.7 : 1)
        }
        .frame(width: size, height: size)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spokenState)
    }

    private var spokenState: String {
        if status == .offline { return "Astra. Your PC can't be reached." }
        return "Astra is \(mood.displayLabel.lowercased())"
    }
}

/// The drawing itself, on the light disc behind her portrait.
private struct AstraFaceDrawing: View {
    let mood: AstraMood

    private static let ink = Color(uiColor: UIColor(rgb: 0x12284A))
    private static let blush = Color(uiColor: UIColor(rgb: 0xE0689F, alpha: 0.5))

    var body: some View {
        Circle()
            .fill(
                LinearGradient(
                    colors: [Color.astraDiscHigh, Color.astraDiscLow],
                    startPoint: .top,
                    endPoint: .bottom
                )
            )
            .overlay(
                Canvas { context, canvas in
                    draw(in: context, w: canvas.width, h: canvas.height)
                }
            )
            .clipShape(Circle())
    }

    private func draw(in context: GraphicsContext, w: CGFloat, h: CGFloat) {
        let line = max(1.4, w * 0.05)
        context.fill(hair(w: w, h: h), with: .color(Self.ink))
        if mood == .happy || mood == .excited || mood == .smug {
            for x in [w * 0.18, w * 0.68] {
                let cheek = CGRect(x: x, y: h * 0.57, width: w * 0.14, height: h * 0.08)
                context.fill(Path(ellipseIn: cheek), with: .color(Self.blush))
            }
        }
        drawEyes(in: context, w: w, h: h, line: line)
        drawBrows(in: context, w: w, h: h, line: line * 0.8)
        drawMouth(in: context, w: w, h: h, line: line)
    }

    private func hair(w: CGFloat, h: CGFloat) -> Path {
        var path = Path()
        path.addArc(
            center: CGPoint(x: w * 0.5, y: h * 0.48),
            radius: w * 0.50,
            startAngle: .degrees(190),
            endAngle: .degrees(350),
            clockwise: false
        )
        path.addLine(to: CGPoint(x: w * 0.80, y: h * 0.36))
        path.addQuadCurve(to: CGPoint(x: w * 0.50, y: h * 0.27), control: CGPoint(x: w * 0.64, y: h * 0.21))
        path.addQuadCurve(to: CGPoint(x: w * 0.20, y: h * 0.36), control: CGPoint(x: w * 0.36, y: h * 0.21))
        path.closeSubpath()
        return path
    }

    private func drawEyes(in context: GraphicsContext, w: CGFloat, h: CGFloat, line: CGFloat) {
        let y = h * 0.50
        let r = w * 0.068
        for x in [w * 0.35, w * 0.65] {
            switch mood {
            case .happy, .excited, .smug:
                var arc = Path()
                arc.move(to: CGPoint(x: x - r, y: y + r * 0.25))
                arc.addQuadCurve(
                    to: CGPoint(x: x + r, y: y + r * 0.25),
                    control: CGPoint(x: x, y: y - r * (mood == .smug ? 0.6 : 1.1))
                )
                stroke(arc, in: context, line: line)
            case .surprised:
                eye(at: CGPoint(x: x, y: y), radius: r * 1.2, in: context)
            case .thinking:
                eye(at: CGPoint(x: x, y: y - r * 0.35), radius: r, in: context)
            case .sad:
                eye(at: CGPoint(x: x, y: y + r * 0.2), radius: r, in: context)
            case .neutral, .worried:
                eye(at: CGPoint(x: x, y: y), radius: r, in: context)
            }
        }
    }

    private func eye(at center: CGPoint, radius r: CGFloat, in context: GraphicsContext) {
        let whole = CGRect(x: center.x - r, y: center.y - r, width: r * 2, height: r * 2)
        context.fill(Path(ellipseIn: whole), with: .color(Self.ink))
        let light = CGRect(x: center.x - r * 0.45, y: center.y - r * 0.5, width: r * 0.5, height: r * 0.5)
        context.fill(Path(ellipseIn: light), with: .color(.white))
    }

    private func drawBrows(in context: GraphicsContext, w: CGFloat, h: CGFloat, line: CGFloat) {
        let y = h * 0.38
        /// How much the outer and the inner end of a brow are lowered (or, below 0, raised).
        let outer: CGFloat
        let inner: CGFloat
        switch mood {
        case .worried, .sad:
            outer = 0.03
            inner = -0.02
        case .thinking:
            outer = 0
            inner = -0.03
        case .surprised, .excited:
            outer = -0.02
            inner = -0.02
        case .neutral, .happy, .smug:
            return
        }
        var left = Path()
        left.move(to: CGPoint(x: w * 0.26, y: y + h * outer))
        left.addLine(to: CGPoint(x: w * 0.41, y: y + h * inner))
        var right = Path()
        right.move(to: CGPoint(x: w * 0.74, y: y + h * outer))
        right.addLine(to: CGPoint(x: w * 0.59, y: y + h * inner))
        stroke(left, in: context, line: line)
        stroke(right, in: context, line: line)
    }

    private func drawMouth(in context: GraphicsContext, w: CGFloat, h: CGFloat, line: CGFloat) {
        let y = h * 0.68
        if mood == .surprised {
            let r = w * 0.06
            let open = CGRect(x: w * 0.5 - r, y: y - r * 0.8, width: r * 2, height: r * 2)
            stroke(Path(ellipseIn: open), in: context, line: line)
            return
        }
        /// How far the middle of the mouth hangs below its corners.
        let bend: CGFloat
        let half: CGFloat
        switch mood {
        case .happy, .excited:
            bend = 0.12
            half = 0.12
        case .smug, .neutral:
            bend = 0.05
            half = 0.08
        case .worried, .sad:
            bend = -0.08
            half = 0.10
        case .thinking, .surprised:
            bend = 0
            half = 0.07
        }
        var mouth = Path()
        mouth.move(to: CGPoint(x: w * (0.5 - half), y: y))
        mouth.addQuadCurve(
            to: CGPoint(x: w * (0.5 + half), y: y),
            control: CGPoint(x: w * 0.5, y: y + h * bend)
        )
        stroke(mouth, in: context, line: line)
    }

    private func stroke(_ path: Path, in context: GraphicsContext, line: CGFloat) {
        context.stroke(path, with: .color(Self.ink), style: StrokeStyle(lineWidth: line, lineCap: .round))
    }
}
#endif
