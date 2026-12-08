#if os(iOS)
import AstraStationCore
import Foundation
import SwiftUI
import WebKit
#if canImport(ARKit) && canImport(RealityKit) && !targetEnvironment(simulator)
import ARKit
import RealityKit
#endif

/// Bridge connecting the Station page's AR Desk Mode UI to native iOS ARKit / RealityKit.
///
/// Injected only into the paired Station's main frame (`forMainFrameOnly: true`) and validated
/// against `StationAddress.isOrigin(...)` on every message so untrusted origins cannot invoke
/// camera or AR sessions. When native ARKit is unavailable (e.g. Simulator), the Station web
/// page gracefully falls back to its `getUserMedia` camera-passthrough AR Desk Mode.
public enum ARDeskBridge {
    public static let handlerName = "astraARBridge"

    public static var isNativeARKitSupported: Bool {
        #if canImport(ARKit) && canImport(RealityKit) && !targetEnvironment(simulator)
        return ARWorldTrackingConfiguration.isSupported
        #else
        return false
        #endif
    }

    public static var script: String {
        """
        (function () {
          "use strict";
          if (window.AstraNativeAR) return;
          function send(payload) {
            try { window.webkit.messageHandlers.\(handlerName).postMessage(payload); }
            catch (e) { /* outside iOS wrapper */ }
          }
          window.AstraNativeAR = {
            isSupported: function () { return \(isNativeARKitSupported ? "true" : "false"); },
            launchDeskMode: function (mood) {
              send({ action: "launch", mood: typeof mood === "string" ? mood : "neutral" });
            },
            closeDeskMode: function () {
              send({ action: "close" });
            },
            updateMood: function (mood) {
              if (typeof mood === "string") send({ action: "mood", mood: mood });
            }
          };
        })();
        """
    }

    public enum Command: Equatable, Sendable {
        case launch(mood: AstraMood)
        case close
        case updateMood(AstraMood)
    }

    public static func parseCommand(from body: Any) -> Command? {
        guard let dict = body as? [String: Any],
              let action = dict["action"] as? String
        else {
            return nil
        }
        switch action {
        case "launch":
            return .launch(mood: AstraMood(lossy: dict["mood"] as? String))
        case "close":
            return .close
        case "mood":
            guard let raw = dict["mood"] as? String else { return nil }
            return .updateMood(AstraMood(lossy: raw))
        default:
            return nil
        }
    }
}

/// Origin-checked `WKScriptMessageHandler` for `ARDeskBridge`.
@MainActor
final class ARDeskMessageHandler: NSObject, WKScriptMessageHandler {
    var address: StationAddress?
    private let onCommand: @MainActor (ARDeskBridge.Command) -> Void

    init(address: StationAddress?, onCommand: @escaping @MainActor (ARDeskBridge.Command) -> Void) {
        self.address = address
        self.onCommand = onCommand
        super.init()
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage
    ) {
        let origin = message.frameInfo.securityOrigin
        guard message.name == ARDeskBridge.handlerName,
              message.frameInfo.isMainFrame,
              let address,
              address.isOrigin(scheme: origin.`protocol`, host: origin.host, port: origin.port),
              let command = ARDeskBridge.parseCommand(from: message.body)
        else {
            return
        }
        onCommand(command)
    }
}

/// Native iOS AR Desk Mode sheet placing Astra onto a horizontal desk surface via ARKit / RealityKit,
/// with tap-to-place, pinch-to-scale, mood-synced visual accent, and clean exit.
public struct ARDeskView: View {
    @Binding public var mood: AstraMood
    @State private var placed = false
    @State private var scale: Float = 1.0
    public let onClose: () -> Void

    public init(mood: Binding<AstraMood>, onClose: @escaping () -> Void) {
        _mood = mood
        self.onClose = onClose
    }

    public var body: some View {
        ZStack {
            #if canImport(ARKit) && canImport(RealityKit) && !targetEnvironment(simulator)
            if ARWorldTrackingConfiguration.isSupported {
                ARDeskRealityView(mood: mood, scale: scale, placed: $placed)
                    .ignoresSafeArea()
                    .gesture(
                        MagnificationGesture()
                            .onChanged { factor in
                                scale = max(0.45, min(2.2, Float(factor)))
                            }
                    )
            } else {
                unsupportedFallback
            }
            #else
            unsupportedFallback
            #endif

            VStack {
                HStack {
                    HStack(spacing: 8) {
                        AstraMoodFaceView(mood: mood, status: .ready, size: 32)
                        VStack(alignment: .leading, spacing: 1) {
                            Text("AR Desk Mode")
                                .font(.subheadline.bold())
                            Text(placed ? "Anchored on desk · Pinch to scale" : "Point at desk & tap to place Astra")
                                .font(.caption2)
                                .foregroundStyle(.secondary)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(.ultraThinMaterial, in: Capsule())

                    Spacer()

                    Button(action: onClose) {
                        Image(systemName: "xmark.circle.fill")
                            .font(.title2)
                            .padding(6)
                            .background(.ultraThinMaterial, in: Circle())
                    }
                    .accessibilityLabel("Exit AR Desk Mode")
                }
                .padding()

                Spacer()
            }
        }
    }

    private var unsupportedFallback: some View {
        VStack(spacing: 16) {
            AstraMoodFaceView(mood: mood, status: .ready, size: 96)
            Text("Native ARKit Unavailable")
                .font(.title3.bold())
            Text("This device or simulator does not support ARKit world tracking. Use the Station page's built-in camera passthrough AR Desk Mode instead.")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)
            Button("Back to Station", action: onClose)
                .buttonStyle(.borderedProminent)
        }
        .padding()
    }
}

#if canImport(ARKit) && canImport(RealityKit) && !targetEnvironment(simulator)
private struct ARDeskRealityView: UIViewRepresentable {
    let mood: AstraMood
    let scale: Float
    @Binding var placed: Bool

    @MainActor
    final class Coordinator: NSObject {
        weak var arView: ARView?
        var anchorEntity: AnchorEntity?
        var cardEntity: ModelEntity?
        var onPlaced: (() -> Void)?

        @objc func handleTap(_ recognizer: UITapGestureRecognizer) {
            guard let arView else { return }
            let location = recognizer.location(in: arView)
            let results = arView.raycast(from: location, allowing: .estimatedPlane, alignment: .horizontal)
            guard let hit = results.first else { return }

            if let existing = anchorEntity {
                arView.scene.removeAnchor(existing)
            }

            let anchor = AnchorEntity(world: hit.worldTransform)

            // Grounded soft desk shadow disc
            let shadowMesh = MeshResource.generatePlane(width: 0.20, depth: 0.20, cornerRadius: 0.10)
            let shadowMat = SimpleMaterial(
                color: UIColor.black.withAlphaComponent(0.28),
                roughness: 1.0,
                isMetallic: false
            )
            let shadowEntity = ModelEntity(mesh: shadowMesh, materials: [shadowMat])
            shadowEntity.position = SIMD3<Float>(0, 0.002, 0)
            anchor.addChild(shadowEntity)

            // Upright mood-tinted Pocket Astra standee plaque
            let cardMesh = MeshResource.generateBox(width: 0.16, height: 0.22, depth: 0.008, cornerRadius: 0.015)
            let cardEntity = ModelEntity(mesh: cardMesh, materials: [SimpleMaterial(color: .systemCyan, isMetallic: false)])
            cardEntity.position = SIMD3<Float>(0, 0.115, 0)
            anchor.addChild(cardEntity)

            arView.scene.addAnchor(anchor)
            self.anchorEntity = anchor
            self.cardEntity = cardEntity
            onPlaced?()
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> ARView {
        let view = ARView(frame: .zero)
        let config = ARWorldTrackingConfiguration()
        config.planeDetection = [.horizontal]
        config.environmentTexturing = .automatic
        view.session.run(config)

        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleTap(_:)))
        view.addGestureRecognizer(tap)
        context.coordinator.arView = view
        context.coordinator.onPlaced = {
            DispatchQueue.main.async { placed = true }
        }
        return view
    }

    func updateUIView(_ uiView: ARView, context: Context) {
        if let card = context.coordinator.cardEntity {
            card.scale = SIMD3<Float>(repeating: scale)
            let hex = mood.accentHex
            let color = UIColor(
                red: CGFloat((hex >> 16) & 0xFF) / 255.0,
                green: CGFloat((hex >> 8) & 0xFF) / 255.0,
                blue: CGFloat(hex & 0xFF) / 255.0,
                alpha: 1.0
            )
            card.model?.materials = [SimpleMaterial(color: color, isMetallic: false)]
        }
    }

    static func dismantleUIView(_ uiView: ARView, coordinator: Coordinator) {
        uiView.session.pause()
    }
}
#endif
#endif
