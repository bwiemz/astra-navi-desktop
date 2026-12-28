#if os(iOS)
import AstraStationCore
import AVFoundation
import SwiftUI
import UIKit

/// Reads the PC's pairing code with the camera (`AVCaptureSession`, no library). In the
/// Simulator, which has no camera, it says so.
struct QrMeshScannerView: View {
    let onScannedPayload: (String) -> Void
    let onCancel: () -> Void

    @State private var problem: CameraProblem?

    init(onScannedPayload: @escaping (String) -> Void, onCancel: @escaping () -> Void) {
        self.onScannedPayload = onScannedPayload
        self.onCancel = onCancel
    }

    enum CameraProblem: Equatable {
        case notAllowed
        case noCamera

        var words: String {
            switch self {
            case .notAllowed:
                return "Astra may not use the camera. Allow it in the iPhone's Settings, or type the address instead."
            case .noCamera:
                return "There is no camera to use here. Type the address instead."
            }
        }
    }

    var body: some View {
        NavigationStack {
            ZStack {
                #if targetEnvironment(simulator)
                problemPage(.noCamera)
                #else
                if let problem {
                    problemPage(problem)
                } else {
                    camera
                }
                #endif
            }
            .navigationTitle("Scan the code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                }
            }
        }
        .tint(Color.astraAccent)
    }

    private func problemPage(_ problem: CameraProblem) -> some View {
        AstraScroll {
            AstraNote(text: problem.words, tone: .care)
            if problem == .notAllowed, let settings = URL(string: UIApplication.openSettingsURLString) {
                Button("Open Settings") { UIApplication.shared.open(settings) }
                    .buttonStyle(.astraMain)
            }
        }
    }

    #if !targetEnvironment(simulator)
    private var camera: some View {
        QrCaptureViewControllerRepresentable(
            onScannedPayload: onScannedPayload,
            onProblem: { found in problem = found }
        )
        .ignoresSafeArea(.container, edges: .bottom)
        .overlay {
            RoundedRectangle(cornerRadius: AstraShape.sheet, style: .continuous)
                .strokeBorder(Color.astraFill, lineWidth: 3)
                .frame(maxWidth: 260, maxHeight: 260)
                .aspectRatio(1, contentMode: .fit)
                .padding(32)
                .accessibilityHidden(true)
        }
        .overlay(alignment: .bottom) {
            Text("Point the camera at the code on your PC")
                .font(AstraType.bodyStrong)
                .foregroundStyle(Color.astraText)
                .multilineTextAlignment(.center)
                .padding(16)
                .background(Color.astraCard, in: AstraShape.rounded)
                .padding(24)
        }
    }
    #endif
}

#if !targetEnvironment(simulator)
private struct QrCaptureViewControllerRepresentable: UIViewControllerRepresentable {
    let onScannedPayload: (String) -> Void
    let onProblem: (QrMeshScannerView.CameraProblem) -> Void

    func makeUIViewController(context: Context) -> QrCaptureViewController {
        let controller = QrCaptureViewController()
        controller.onScannedPayload = onScannedPayload
        controller.onProblem = onProblem
        return controller
    }

    func updateUIViewController(_ uiViewController: QrCaptureViewController, context: Context) {
        uiViewController.onScannedPayload = onScannedPayload
        uiViewController.onProblem = onProblem
    }
}

/// Owns the capture session. Everything about the session happens on its own queue, in this
/// order: configure, commit, start. Starting before the commit raises an exception.
private final class QrCaptureSessionController: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
    let captureSession = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "app.astranavi.station.qr.capture")
    // Both only touched on `sessionQueue`.
    private var configured = false
    private var delivered = false
    private let onCode: @MainActor @Sendable (String) -> Void
    private let onProblem: @MainActor @Sendable (QrMeshScannerView.CameraProblem) -> Void

    init(
        onCode: @escaping @MainActor @Sendable (String) -> Void,
        onProblem: @escaping @MainActor @Sendable (QrMeshScannerView.CameraProblem) -> Void
    ) {
        self.onCode = onCode
        self.onProblem = onProblem
        super.init()
    }

    func start() {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .authorized:
            startOnQueue()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                if granted {
                    self?.startOnQueue()
                } else {
                    self?.report(.notAllowed)
                }
            }
        default:
            report(.notAllowed)
        }
    }

    func stop() {
        sessionQueue.async { [weak self] in
            guard let self, self.captureSession.isRunning else { return }
            self.captureSession.stopRunning()
        }
    }

    private func startOnQueue() {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            self.delivered = false
            if !self.configured {
                self.configured = self.configure()
            }
            guard self.configured else {
                self.report(.noCamera)
                return
            }
            if !self.captureSession.isRunning {
                self.captureSession.startRunning()
            }
        }
    }

    private func configure() -> Bool {
        captureSession.beginConfiguration()
        defer { captureSession.commitConfiguration() }

        guard let device = AVCaptureDevice.default(for: .video),
              let input = try? AVCaptureDeviceInput(device: device),
              captureSession.canAddInput(input)
        else {
            return false
        }
        captureSession.addInput(input)

        let output = AVCaptureMetadataOutput()
        guard captureSession.canAddOutput(output) else { return false }
        captureSession.addOutput(output)
        output.setMetadataObjectsDelegate(self, queue: sessionQueue)
        guard output.availableMetadataObjectTypes.contains(.qr) else { return false }
        output.metadataObjectTypes = [.qr]
        return true
    }

    private func report(_ problem: QrMeshScannerView.CameraProblem) {
        let tell = onProblem
        Task { @MainActor in tell(problem) }
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !delivered,
              let readable = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              readable.type == .qr,
              let payload = readable.stringValue,
              !payload.isEmpty
        else {
            return
        }
        delivered = true
        captureSession.stopRunning()
        let tell = onCode
        Task { @MainActor in tell(payload) }
    }
}

@MainActor
private final class QrCaptureViewController: UIViewController {
    var onScannedPayload: ((String) -> Void)?
    var onProblem: ((QrMeshScannerView.CameraProblem) -> Void)?

    private lazy var session: QrCaptureSessionController = QrCaptureSessionController(
        onCode: { [weak self] payload in self?.onScannedPayload?(payload) },
        onProblem: { [weak self] problem in self?.onProblem?(problem) }
    )
    private var previewLayer: AVCaptureVideoPreviewLayer?

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black
        let layer = AVCaptureVideoPreviewLayer(session: session.captureSession)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        previewLayer = layer
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        session.start()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        session.stop()
    }
}
#endif
#endif
