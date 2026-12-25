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

/// "See her on your desk": her card stands on a flat surface seen through the camera. A tap
/// puts it there, two fingers change its size.
struct ARDeskView: View {
    @Binding var mood: AstraMood
    let onClose: () -> Void

    @State private var placed = false
    @State private var scale: Float = 1.0

    init(mood: Binding<AstraMood>, onClose: @escaping () -> Void) {
        _mood = mood
        self.onClose = onClose
    }

    var body: some View {
        #if canImport(ARKit) && canImport(RealityKit) && !targetEnvironment(simulator)
        if ARWorldTrackingConfiguration.isSupported {
            ZStack {
                ARDeskRealityView(mood: mood, scale: scale, placed: $placed)
                    .ignoresSafeArea()
                    .gesture(
                        MagnificationGesture()
                            .onChanged { factor in
                                scale = max(0.45, min(2.2, Float(factor)))
                            }
                    )
                    .accessibilityLabel("Camera picture")
                VStack {
                    bar
                    Spacer()
                }
                .padding(16)
            }
        } else {
            withoutCamera
        }
        #else
        withoutCamera
        #endif
    }

    private var bar: some View {
        HStack(spacing: 12) {
            Text(placed ? "Two fingers change her size." : "Point at your desk and tap where she should stand.")
                .font(AstraType.small)
                .foregroundStyle(Color.astraText)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 16)
                .padding(.vertical, 12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Color.astraCard, in: AstraShape.rounded)
            Button(action: onClose) {
                Image(systemName: "xmark")
                    .font(AstraType.bodyStrong)
                    .foregroundStyle(Color.astraText)
                    .frame(width: AstraShape.target, height: AstraShape.target)
                    .background(Color.astraCard, in: Circle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close")
        }
    }

    private var withoutCamera: some View {
        AstraSheet(title: "See her on your desk", onClose: onClose) {
            VStack(spacing: 16) {
                AstraMoodFaceView(mood: mood, status: .ready, size: 112)
                Text("This device can't do that. It needs a camera that can tell where a desk is.")
                    .font(AstraType.body)
                    .foregroundStyle(Color.astraSoft)
                    .multilineTextAlignment(.center)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity)
        }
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
            let color = UIColor(mood.ringColor)
            card.model?.materials = [SimpleMaterial(color: color, isMetallic: false)]
        }
    }

    static func dismantleUIView(_ uiView: ARView, coordinator: Coordinator) {
        uiView.session.pause()
    }
}
#endif
#endif
