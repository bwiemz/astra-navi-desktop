#if os(watchOS)
import AstraStationCore
import SwiftUI

/// Expressive vector Astra face for Apple Watch views and Smart Stack complications.
/// Colors match desktop `STATION_STYLE` (`--sky`, `--paper`, `--ink`, `--blush`, `--lemon`, `--haze`).
public struct WatchMoodFaceView: View {
    public let mood: AstraMood
    public let status: CompanionDisplayStatus
    public let size: CGFloat

    public init(mood: AstraMood, status: CompanionDisplayStatus = .ready, size: CGFloat = 56) {
        self.mood = mood
        self.status = status
        self.size = size
    }

    public var body: some View {
        ZStack {
            // Mood halo ring
            Circle()
                .fill(accentColor.opacity(status == .offline ? 0.25 : 0.95))
                .overlay(
                    Circle()
                        .stroke(inkColor, lineWidth: max(1.5, size * 0.055))
                )

            // Subtle hair fringe arc at top
            Canvas { context, canvasSize in
                let w = canvasSize.width
                let h = canvasSize.height
                let strokeW = max(1.4, w * 0.055)

                // Hair silhouette cap
                var hair = Path()
                hair.addArc(
                    center: CGPoint(x: w * 0.5, y: h * 0.48),
                    radius: w * 0.44,
                    startAngle: .degrees(195),
                    endAngle: .degrees(345),
                    clockwise: false
                )
                hair.addLine(to: CGPoint(x: w * 0.78, y: h * 0.34))
                hair.addQuadCurve(
                    to: CGPoint(x: w * 0.50, y: h * 0.28),
                    control: CGPoint(x: w * 0.64, y: h * 0.22)
                )
                hair.addQuadCurve(
                    to: CGPoint(x: w * 0.22, y: h * 0.34),
                    control: CGPoint(x: w * 0.36, y: h * 0.22)
                )
                hair.closeSubpath()
                context.fill(hair, with: .color(inkColor.opacity(0.9)))

                // Cheek blush for happy / excited / smug
                if mood == .happy || mood == .excited || mood == .smug {
                    let blush = Color(red: 1.0, green: 0.435, blue: 0.639).opacity(0.45)
                    let leftCheek = CGRect(x: w * 0.19, y: h * 0.56, width: w * 0.14, height: h * 0.08)
                    let rightCheek = CGRect(x: w * 0.67, y: h * 0.56, width: w * 0.14, height: h * 0.08)
                    context.fill(Path(ellipseIn: leftCheek), with: .color(blush))
                    context.fill(Path(ellipseIn: rightCheek), with: .color(blush))
                }

                // Eyes
                drawEyes(in: context, w: w, h: h, strokeW: strokeW)

                // Brows
                drawBrows(in: context, w: w, h: h, strokeW: strokeW * 0.85)

                // Mouth
                drawMouth(in: context, w: w, h: h, strokeW: strokeW)
            }
            .clipShape(Circle())
            .opacity(status == .offline ? 0.55 : 1.0)
        }
        .frame(width: size, height: size)
        .accessibilityLabel("Astra looks \(mood.displayLabel), \(status.rawValue)")
    }

    private var accentColor: Color {
        let hex = mood.accentHex
        let r = Double((hex >> 16) & 0xFF) / 255.0
        let g = Double((hex >> 8) & 0xFF) / 255.0
        let b = Double(hex & 0xFF) / 255.0
        return Color(red: r, green: g, blue: b)
    }

    private var inkColor: Color {
        Color(red: 0.106, green: 0.122, blue: 0.231) // #1b1f3b
    }

    private func drawEyes(in context: GraphicsContext, w: CGFloat, h: CGFloat, strokeW: CGFloat) {
        let leftX = w * 0.35
        let rightX = w * 0.65
        let eyeY = h * 0.49
        let eyeR = w * 0.068

        switch mood {
        case .happy, .excited:
            // Smiling crescent eyes
            for cx in [leftX, rightX] {
                var arc = Path()
                arc.move(to: CGPoint(x: cx - eyeR, y: eyeY + eyeR * 0.25))
                arc.addQuadCurve(
                    to: CGPoint(x: cx + eyeR, y: eyeY + eyeR * 0.25),
                    control: CGPoint(x: cx, y: eyeY - eyeR * 1.1)
                )
                context.stroke(arc, with: .color(inkColor), style: StrokeStyle(lineWidth: strokeW, lineCap: .round))
            }
        case .smug:
            // Half-lidded confident eyes
            for cx in [leftX, rightX] {
                let rect = CGRect(x: cx - eyeR, y: eyeY - eyeR * 0.45, width: eyeR * 2, height: eyeR * 1.1)
                context.fill(Path(ellipseIn: rect), with: .color(inkColor))
                var lid = Path()
                lid.move(to: CGPoint(x: cx - eyeR * 1.25, y: eyeY - eyeR * 0.45))
                lid.addLine(to: CGPoint(x: cx + eyeR * 1.25, y: eyeY - eyeR * 0.2))
                context.stroke(lid, with: .color(inkColor), style: StrokeStyle(lineWidth: strokeW, lineCap: .round))
            }
        case .surprised:
            // Wide bright eyes with specular highlight
            for cx in [leftX, rightX] {
                let r = eyeR * 1.22
                context.fill(
                    Path(ellipseIn: CGRect(x: cx - r, y: eyeY - r, width: r * 2, height: r * 2)),
                    with: .color(inkColor)
                )
                let hi = r * 0.38
                context.fill(
                    Path(ellipseIn: CGRect(x: cx - r * 0.45, y: eyeY - r * 0.45, width: hi, height: hi)),
                    with: .color(.white)
                )
            }
        case .neutral, .thinking, .worried, .sad:
            for cx in [leftX, rightX] {
                let offsetY = mood == .thinking ? -eyeR * 0.35 : (mood == .sad ? eyeR * 0.2 : 0)
                context.fill(
                    Path(ellipseIn: CGRect(x: cx - eyeR, y: eyeY + offsetY - eyeR, width: eyeR * 2, height: eyeR * 2)),
                    with: .color(inkColor)
                )
                let hi = eyeR * 0.48
                context.fill(
                    Path(ellipseIn: CGRect(x: cx - eyeR * 0.45, y: eyeY + offsetY - eyeR * 0.5, width: hi, height: hi)),
                    with: .color(.white)
                )
            }
        }
    }

    private func drawBrows(in context: GraphicsContext, w: CGFloat, h: CGFloat, strokeW: CGFloat) {
        let browY = h * 0.36
        let style = StrokeStyle(lineWidth: strokeW, lineCap: .round)
        var left = Path()
        var right = Path()

        switch mood {
        case .worried, .sad:
            left.move(to: CGPoint(x: w * 0.26, y: browY + h * 0.03))
            left.addLine(to: CGPoint(x: w * 0.41, y: browY - h * 0.02))
            right.move(to: CGPoint(x: w * 0.59, y: browY - h * 0.02))
            right.addLine(to: CGPoint(x: w * 0.74, y: browY + h * 0.03))
        case .thinking:
            left.move(to: CGPoint(x: w * 0.26, y: browY))
            left.addLine(to: CGPoint(x: w * 0.41, y: browY))
            right.move(to: CGPoint(x: w * 0.59, y: browY - h * 0.04))
            right.addLine(to: CGPoint(x: w * 0.74, y: browY - h * 0.01))
        case .surprised, .excited:
            left.move(to: CGPoint(x: w * 0.27, y: browY - h * 0.02))
            left.addQuadCurve(to: CGPoint(x: w * 0.41, y: browY - h * 0.02), control: CGPoint(x: w * 0.34, y: browY - h * 0.06))
            right.move(to: CGPoint(x: w * 0.59, y: browY - h * 0.02))
            right.addQuadCurve(to: CGPoint(x: w * 0.73, y: browY - h * 0.02), control: CGPoint(x: w * 0.66, y: browY - h * 0.06))
        default:
            return
        }
        context.stroke(left, with: .color(inkColor), style: style)
        context.stroke(right, with: .color(inkColor), style: style)
    }

    private func drawMouth(in context: GraphicsContext, w: CGFloat, h: CGFloat, strokeW: CGFloat) {
        let mouthY = h * 0.67
        let style = StrokeStyle(lineWidth: strokeW, lineCap: .round)
        var mouth = Path()

        switch mood {
        case .happy:
            mouth.move(to: CGPoint(x: w * 0.38, y: mouthY - h * 0.02))
            mouth.addQuadCurve(to: CGPoint(x: w * 0.62, y: mouthY - h * 0.02), control: CGPoint(x: w * 0.50, y: mouthY + h * 0.11))
            context.stroke(mouth, with: .color(inkColor), style: style)
        case .excited:
            mouth.move(to: CGPoint(x: w * 0.37, y: mouthY - h * 0.03))
            mouth.addLine(to: CGPoint(x: w * 0.63, y: mouthY - h * 0.03))
            mouth.addQuadCurve(to: CGPoint(x: w * 0.37, y: mouthY - h * 0.03), control: CGPoint(x: w * 0.50, y: mouthY + h * 0.15))
            context.fill(mouth, with: .color(inkColor))
        case .smug:
            mouth.move(to: CGPoint(x: w * 0.40, y: mouthY + h * 0.01))
            mouth.addQuadCurve(to: CGPoint(x: w * 0.63, y: mouthY - h * 0.04), control: CGPoint(x: w * 0.53, y: mouthY + h * 0.04))
            context.stroke(mouth, with: .color(inkColor), style: style)
        case .surprised:
            let r = w * 0.065
            context.stroke(
                Path(ellipseIn: CGRect(x: w * 0.50 - r, y: mouthY - r * 0.8, width: r * 2, height: r * 2.1)),
                with: .color(inkColor),
                style: style
            )
        case .worried, .sad:
            mouth.move(to: CGPoint(x: w * 0.40, y: mouthY + h * 0.05))
            mouth.addQuadCurve(to: CGPoint(x: w * 0.60, y: mouthY + h * 0.05), control: CGPoint(x: w * 0.50, y: mouthY - h * 0.05))
            context.stroke(mouth, with: .color(inkColor), style: style)
        case .thinking:
            mouth.move(to: CGPoint(x: w * 0.43, y: mouthY + h * 0.01))
            mouth.addLine(to: CGPoint(x: w * 0.57, y: mouthY - h * 0.01))
            context.stroke(mouth, with: .color(inkColor), style: style)
        case .neutral:
            mouth.move(to: CGPoint(x: w * 0.42, y: mouthY))
            mouth.addQuadCurve(to: CGPoint(x: w * 0.58, y: mouthY), control: CGPoint(x: w * 0.50, y: mouthY + h * 0.05))
            context.stroke(mouth, with: .color(inkColor), style: style)
        }
    }
}
#endif
