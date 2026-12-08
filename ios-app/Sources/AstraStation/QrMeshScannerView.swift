#if os(iOS)
import AstraStationCore
import AVFoundation
import SwiftUI
import UIKit

/// Zero-dependency native iOS QR code scanner backed by `AVCaptureSession` +
/// `AVCaptureMetadataOutput` (`.qr`). Compiles cleanly on iOS Simulator with a non-camera fallback.
public struct QrMeshScannerView: View {
    public let onScannedPayload: (String) -> Void
    public let onCancel: () -> Void

    public init(
        onScannedPayload: @escaping (String) -> Void,
        onCancel: @escaping () -> Void
    ) {
        self.onScannedPayload = onScannedPayload
        self.onCancel = onCancel
    }

    public var body: some View {
        NavigationView {
            ZStack {
                #if targetEnvironment(simulator)
                VStack(spacing: 16) {
                    Image(systemName: "qrcode.viewfinder")
                        .font(.system(size: 56))
                        .foregroundStyle(Color.accentColor)
                    Text("Camera QR Scanner")
                        .font(.title3.bold())
                    Text(
                        "Live AVCaptureSession QR scanning requires a physical iPhone camera. On iOS Simulator, paste your astranavi://pair-mesh link directly in Private Mesh Setup."
                    )
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                    .multilineTextAlignment(.center)
                    .padding(.horizontal, 24)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(uiColor: .systemGroupedBackground))
                #else
                QrCaptureViewControllerRepresentable(
                    onScannedPayload: onScannedPayload
                )
                .ignoresSafeArea()

                VStack {
                    Text("Point camera at the Astra Navi Desktop QR code")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(Color.white)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(Color.black.opacity(0.65), in: Capsule())
                        .padding(.top, 20)

                    Spacer()

                    RoundedRectangle(cornerRadius: 18)
                        .stroke(Color.cyan, lineWidth: 3)
                        .frame(width: 240, height: 240)

                    Spacer()
                }
                #endif
            }
            .navigationTitle("Scan Desktop QR")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Cancel", action: onCancel)
                }
            }
        }
    }
}

#if !targetEnvironment(simulator)
private struct QrCaptureViewControllerRepresentable: UIViewControllerRepresentable {
    let onScannedPayload: (String) -> Void

    func makeUIViewController(context: Context) -> QrCaptureViewController {
        let controller = QrCaptureViewController()
        controller.setOnScannedPayload(onScannedPayload)
        return controller
    }

    func updateUIViewController(_ uiViewController: QrCaptureViewController, context: Context) {
        uiViewController.setOnScannedPayload(onScannedPayload)
    }
}

private final class QrCaptureSessionController: NSObject, AVCaptureMetadataOutputObjectsDelegate, @unchecked Sendable {
    let captureSession = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "app.astranavi.station.qr.capture")
    private let lock = NSLock()
    private var configured = false
    private var delivered = false
    private var onScannedPayload: (@MainActor @Sendable (String) -> Void)?

    func setHandler(_ handler: (@MainActor @Sendable (String) -> Void)?) {
        lock.lock()
        onScannedPayload = handler
        lock.unlock()
    }

    func configureIfAuthorized() {
        let status = AVCaptureDevice.authorizationStatus(for: .video)
        switch status {
        case .authorized:
            setupCaptureSession()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                guard granted else { return }
                self?.setupCaptureSession()
            }
        default:
            break
        }
    }

    func startRunning() {
        lock.lock()
        delivered = false
        lock.unlock()
        sessionQueue.async { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let isReady = self.configured
            self.lock.unlock()
            guard isReady, !self.captureSession.isRunning else { return }
            self.captureSession.startRunning()
        }
    }

    func stopRunning() {
        sessionQueue.async { [weak self] in
            guard let self, self.captureSession.isRunning else { return }
            self.captureSession.stopRunning()
        }
    }

    private func setupCaptureSession() {
        sessionQueue.async { [weak self] in
            guard let self else { return }
            self.lock.lock()
            let alreadyConfigured = self.configured
            self.lock.unlock()
            guard !alreadyConfigured else { return }

            self.captureSession.beginConfiguration()
            defer { self.captureSession.commitConfiguration() }

            guard let device = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: device),
                  self.captureSession.canAddInput(input)
            else {
                return
            }
            self.captureSession.addInput(input)

            let metadataOutput = AVCaptureMetadataOutput()
            guard self.captureSession.canAddOutput(metadataOutput) else { return }
            self.captureSession.addOutput(metadataOutput)
            metadataOutput.setMetadataObjectsDelegate(self, queue: self.sessionQueue)
            if metadataOutput.availableMetadataObjectTypes.contains(.qr) {
                metadataOutput.metadataObjectTypes = [.qr]
            }

            self.lock.lock()
            self.configured = true
            self.lock.unlock()
            self.captureSession.startRunning()
        }
    }

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard let readable = metadataObjects.first as? AVMetadataMachineReadableCodeObject,
              readable.type == .qr,
              let payload = readable.stringValue,
              !payload.isEmpty
        else {
            return
        }
        lock.lock()
        let alreadyDelivered = delivered
        let handler = onScannedPayload
        if !alreadyDelivered {
            delivered = true
        }
        lock.unlock()
        guard !alreadyDelivered else { return }
        if captureSession.isRunning {
            captureSession.stopRunning()
        }
        if let handler {
            Task { @MainActor in
                handler(payload)
            }
        }
    }
}

@MainActor
private final class QrCaptureViewController: UIViewController {
    private let sessionController = QrCaptureSessionController()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var onScannedPayload: ((String) -> Void)?

    func setOnScannedPayload(_ handler: @escaping (String) -> Void) {
        onScannedPayload = handler
        sessionController.setHandler { [weak self] payload in
            self?.onScannedPayload?(payload)
        }
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let layer = AVCaptureVideoPreviewLayer(session: sessionController.captureSession)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        previewLayer = layer

        sessionController.configureIfAuthorized()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    override func viewWillAppear(_ animated: Bool) {
        super.viewWillAppear(animated)
        sessionController.startRunning()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        sessionController.stopRunning()
    }
}
#endif
#endif
