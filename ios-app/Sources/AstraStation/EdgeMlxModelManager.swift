#if os(iOS)
import AstraStationCore
import Foundation
#if canImport(UIKit)
import UIKit
#endif
#if canImport(MLX)
import MLX
#endif

/// Protocol-abstracted runtime backend for Tier 2 open-weight local inference (e.g. `mlx-swift`
/// or `llama.cpp`). Keeps `Package.swift` 100% dependency-free and offline-safe in CI while
/// allowing an XcodeGen / app build to plug in an MLX runner directly.
public protocol EdgeMlxBackend: Sendable {
    func loadWeights(spec: EdgeModelSpec, weightsURL: URL) async throws
    func generate(prompt: String, systemPrompt: String, maxTokens: Int) async throws -> String
    func setCacheLimit(_ bytes: Int) async
    func unload() async
}

/// Default offline-safe backend when no external MLX package is linked into the app target.
public struct StubUnavailableMlxBackend: EdgeMlxBackend {
    public init() {}

    public func loadWeights(spec: EdgeModelSpec, weightsURL: URL) async throws {
        throw EdgeInferenceError.unavailable(
            "No MLX runtime adapter linked for \(spec.displayName). Add mlx-swift via XcodeGen to enable Tier 2 weights."
        )
    }

    public func generate(prompt: String, systemPrompt: String, maxTokens: Int) async throws -> String {
        throw EdgeInferenceError.unavailable("No MLX runtime adapter linked.")
    }

    public func setCacheLimit(_ bytes: Int) async {}

    public func unload() async {}
}

/// Unified outcome returned by `EdgeMlxModelManager.respondOffline(...)` across all 3 tiers.
public enum OfflineBrainResponse: Equatable, Sendable {
    case replied(EdgeInferenceReply)
    case queuedInOutbox(item: OfflineOutboxQueue.OutboxItem?, reason: String)
}

/// Lifecycle state of Tier 2 local open-weight models managed by `EdgeMlxModelManager`.
public enum EdgeMlxManagerStatus: Equatable, Sendable {
    case idle
    case loaded(EdgeModelSpec)
    case unloadedMemoryPressure
    case unavailable(String)
}

/// Nonisolated helper that owns the `UIApplication.didReceiveMemoryWarningNotification`
/// observer token so Swift 5.9/6 actor `deinit` cleans it up safely without isolation warnings.
private final class MemoryWarningSubscription: @unchecked Sendable {
    private let lock = NSLock()
    private var token: NSObjectProtocol?

    func register(handler: @escaping @Sendable () -> Void) {
        #if canImport(UIKit)
        lock.lock()
        defer { lock.unlock() }
        if let existing = token {
            NotificationCenter.default.removeObserver(existing)
        }
        token = NotificationCenter.default.addObserver(
            forName: UIApplication.didReceiveMemoryWarningNotification,
            object: nil,
            queue: nil
        ) { _ in
            handler()
        }
        #endif
    }

    deinit {
        lock.lock()
        let active = token
        token = nil
        lock.unlock()
        if let active {
            NotificationCenter.default.removeObserver(active)
        }
    }
}

/// Tier 2 on-device MLX open-weight model manager for `>= 8 GB` iPhones (`>= 7_500_000_000` bytes).
///
/// Safety invariants:
/// - Enforces `ProcessInfo.processInfo.physicalMemory >= 7_500_000_000` (strictly blocks 6 GB iPhones).
/// - Accepts ONLY Apache-2.0 / MIT models (`qwen3.5-0.8b`, `qwen3.5-2b`, `gemma-4-e2b`), rejecting
///   `Qwen2.5-Omni-3B` and `Gemma 3n` fail-closed.
/// - Verifies full SHA-256 weight integrity via streaming CryptoKit hash before loading.
/// - Observes `UIApplication.didReceiveMemoryWarningNotification` and immediately calls
///   `unloadModel()` (`cacheLimit = 0`) to avoid iOS Jetsam kills.
/// - Plugs into `OfflineEdgeRouter` (Tier 1 -> Tier 2 -> Tier 0 offline outbox queue).
public actor EdgeMlxModelManager {
    public static let defaultCacheLimitBytes = 256 * 1024 * 1024
    public static let defaultSystemPrompt = AppleFoundationModelEngine.defaultSystemPrompt

    public private(set) var status: EdgeMlxManagerStatus = .idle
    public private(set) var loadedModel: EdgeModelSpec?
    public private(set) var cacheLimit: Int = EdgeMlxModelManager.defaultCacheLimitBytes

    private let backend: any EdgeMlxBackend
    private let physicalMemoryProvider: @Sendable () -> UInt64
    private let thermalStateProvider: @Sendable () -> EdgeThermalState
    private let batteryPercentProvider: @Sendable () -> Int
    private let memorySubscription = MemoryWarningSubscription()
    private let rollover = ContextWindowRollover(maxTokens: OfflineEdgeRouter.foundationModelsContextLimitTokens)
    private var contextState: ContextRolloverState

    public init(
        backend: any EdgeMlxBackend = StubUnavailableMlxBackend(),
        systemPrompt: String = EdgeMlxModelManager.defaultSystemPrompt,
        physicalMemoryProvider: @escaping @Sendable () -> UInt64 = { ProcessInfo.processInfo.physicalMemory },
        thermalStateProvider: @escaping @Sendable () -> EdgeThermalState = { EdgeMlxModelManager.currentThermalState() },
        batteryPercentProvider: @escaping @Sendable () -> Int = { EdgeMlxModelManager.currentBatteryPercent() }
    ) {
        self.backend = backend
        self.physicalMemoryProvider = physicalMemoryProvider
        self.thermalStateProvider = thermalStateProvider
        self.batteryPercentProvider = batteryPercentProvider
        self.contextState = ContextRolloverState(systemPrompt: systemPrompt)
        // Observe iOS memory warnings immediately so Jetsam pressure triggers instant unload.
        memorySubscription.register { [weak self] in
            guard let self else { return }
            Task {
                await self.handleMemoryWarning()
            }
        }
    }

    /// Evaluates the 3-tier `OfflineEdgeRouter` policy using live hardware, thermal, and battery signals.
    public func evaluateRouting(
        hasAppleIntelligence: Bool,
        preferredModelId: String? = nil
    ) -> EdgeTierDecision {
        OfflineEdgeRouter.selectTier(
            physicalMemoryBytes: physicalMemoryProvider(),
            hasAppleIntelligence: hasAppleIntelligence,
            thermalState: thermalStateProvider(),
            batteryPercent: batteryPercentProvider(),
            preferredModelId: preferredModelId
        )
    }

    /// Validates RAM (`>= 7_500_000_000`), Apache-2.0/MIT catalog membership, thermal/battery
    /// envelope, and streaming SHA-256 weight integrity before loading a Tier 2 model.
    public func loadModel(
        modelId: String,
        weightsURL: URL,
        expectedSha256Hex: String
    ) async throws -> EdgeModelSpec {
        let physicalRam = physicalMemoryProvider()
        guard physicalRam >= OfflineEdgeRouter.minMlxPhysicalMemoryBytes else {
            status = .unavailable("Requires >= 8 GB RAM (found \(physicalRam) bytes).")
            throw EdgeModelRejection.insufficientMemory(
                availableBytes: physicalRam,
                requiredBytes: OfflineEdgeRouter.minMlxPhysicalMemoryBytes
            )
        }

        let validation = EdgeModelCatalog.validateLoad(
            modelId: modelId,
            physicalMemoryBytes: physicalRam,
            thermalNominal: thermalStateProvider().allowsLocalInference,
            batteryPercent: batteryPercentProvider()
        )
        let spec: EdgeModelSpec
        switch validation {
        case let .success(validSpec):
            spec = validSpec
        case let .failure(rejection):
            status = .unavailable(String(describing: rejection))
            throw rejection
        }

        // Verify weight SHA-256 via streaming CryptoKit hash before touching GPU/RAM caches.
        switch EdgeModelCatalog.verifyFileSHA256(at: weightsURL, expectedHex: expectedSha256Hex) {
        case .success:
            break
        case let .failure(rejection):
            status = .unavailable("SHA-256 weight verification failed.")
            throw rejection
        }

        cacheLimit = Self.defaultCacheLimitBytes
        applyMlxGpuCacheLimit(cacheLimit)
        await backend.setCacheLimit(cacheLimit)
        try await backend.loadWeights(spec: spec, weightsURL: weightsURL)
        loadedModel = spec
        status = .loaded(spec)
        return spec
    }

    /// Immediately frees model weights and zeroes GPU/KV cache limits (`cacheLimit = 0`).
    /// Triggered automatically on `UIApplication.didReceiveMemoryWarningNotification`.
    public func unloadModel(dueToMemoryWarning: Bool = false) async {
        cacheLimit = 0
        applyMlxGpuCacheLimit(0)
        await backend.setCacheLimit(0)
        await backend.unload()
        loadedModel = nil
        status = dueToMemoryWarning ? .unloadedMemoryPressure : .idle
    }

    /// Generates an offline reply across the 3-tier architecture (Tier 1 FoundationModels ->
    /// Tier 2 MLX open-weight -> Tier 0 `OfflineOutboxQueue.shared`), persisting successful
    /// offline turns for later `POST /api/sync/offline-turns` sync when the PC returns.
    public func respondOffline(
        prompt rawPrompt: String,
        appleEngine: AppleFoundationModelEngine? = nil,
        outbox: OfflineOutboxQueue = .shared,
        store: StationCredentialStore = .shared
    ) async -> OfflineBrainResponse {
        // Thinking of a reply takes a while: what was said now is for the PC of now.
        let station = await store.paired
        let prompt = rawPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else {
            return .queuedInOutbox(item: nil, reason: "Prompt is empty.")
        }

        let hasAppleIntelligence: Bool
        if let appleEngine {
            hasAppleIntelligence = await appleEngine.isAvailable()
        } else {
            hasAppleIntelligence = false
        }

        let decision = evaluateRouting(
            hasAppleIntelligence: hasAppleIntelligence,
            preferredModelId: loadedModel?.id
        )

        switch decision.tier {
        case .appleFoundationModels:
            if let appleEngine {
                do {
                    let reply = try await appleEngine.respond(to: prompt)
                    await enqueueSyncedOfflineTurn(prompt: prompt, reply: reply, outbox: outbox, for: station)
                    return .replied(reply)
                } catch {
                    // Fall through to Tier 2 if eligible & loaded, otherwise queue cleanly in Tier 0 outbox.
                    if let fallbackReply = await tryTier2Generation(prompt: prompt, outbox: outbox, for: station) {
                        return .replied(fallbackReply)
                    }
                    let queued = await outbox.enqueue(prompt, for: station)
                    return .queuedInOutbox(item: queued, reason: error.localizedDescription)
                }
            }
            let queued = await outbox.enqueue(prompt, for: station)
            return .queuedInOutbox(item: queued, reason: decision.reason)

        case .mlxOpenWeight:
            if let reply = await tryTier2Generation(prompt: prompt, outbox: outbox, for: station) {
                return .replied(reply)
            }
            let queued = await outbox.enqueue(prompt, for: station)
            return .queuedInOutbox(
                item: queued,
                reason: "Tier 2 model is not currently loaded; queued for paired PC Station."
            )

        case .outboxQueueOnly:
            let queued = await outbox.enqueue(prompt, for: station)
            return .queuedInOutbox(item: queued, reason: decision.reason)
        }
    }

    private func handleMemoryWarning() async {
        await unloadModel(dueToMemoryWarning: true)
    }

    private func tryTier2Generation(
        prompt: String,
        outbox: OfflineOutboxQueue,
        for station: PairedStation
    ) async -> EdgeInferenceReply? {
        guard let activeModel = loadedModel,
              physicalMemoryProvider() >= OfflineEdgeRouter.minMlxPhysicalMemoryBytes,
              thermalStateProvider().allowsLocalInference,
              batteryPercentProvider() >= OfflineEdgeRouter.minMlxBatteryPercent
        else {
            return nil
        }

        contextState = rollover.append(EdgeContextTurn(role: "user", text: prompt), to: contextState)
        let instructions = rollover.buildSessionInstructions(from: contextState)
        do {
            let generated = try await backend.generate(
                prompt: prompt,
                systemPrompt: instructions,
                maxTokens: 384
            )
            let cleanReply = generated.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanReply.isEmpty else { return nil }
            contextState = rollover.append(
                EdgeContextTurn(role: "assistant", text: cleanReply),
                to: contextState
            )
            let reply = EdgeInferenceReply(
                text: cleanReply,
                tier: .mlxOpenWeight,
                modelIdentifier: activeModel.id,
                rolledOverContext: contextState.didRollover,
                estimatedContextTokens: contextState.estimatedTokens
            )
            await enqueueSyncedOfflineTurn(prompt: prompt, reply: reply, outbox: outbox, for: station)
            return reply
        } catch {
            return nil
        }
    }

    private func enqueueSyncedOfflineTurn(
        prompt: String,
        reply: EdgeInferenceReply,
        outbox: OfflineOutboxQueue,
        for station: PairedStation
    ) async {
        let formatter = ISO8601DateFormatter()
        let payload = OfflineTurnPayload(
            id: "ios-edge-\(UUID().uuidString.lowercased())",
            said: prompt,
            reply: reply.text,
            at: formatter.string(from: Date()),
            mood: AstraMood.neutral.rawValue,
            model: reply.modelIdentifier
        )
        _ = await outbox.enqueueOfflineTurn(payload, for: station)
    }

    private func applyMlxGpuCacheLimit(_ bytes: Int) {
        #if canImport(MLX)
        MLX.GPU.set(cacheLimit: bytes)
        #endif
    }

    public static func currentThermalState() -> EdgeThermalState {
        switch ProcessInfo.processInfo.thermalState {
        case .nominal:
            return .nominal
        case .fair:
            return .fair
        case .serious:
            return .serious
        case .critical:
            return .critical
        @unknown default:
            return .fair
        }
    }

    public static func currentBatteryPercent() -> Int {
        #if canImport(UIKit)
        // UIDevice.batteryLevel requires main-actor access; fall back safely if unknown (-1).
        if Thread.isMainThread {
            return MainActor.assumeIsolated {
                let device = UIDevice.current
                if !device.isBatteryMonitoringEnabled {
                    device.isBatteryMonitoringEnabled = true
                }
                let level = device.batteryLevel
                guard level >= 0 else { return 100 }
                return Int((level * 100.0).rounded())
            }
        }
        return 100
        #else
        return 100
        #endif
    }
}
#endif
