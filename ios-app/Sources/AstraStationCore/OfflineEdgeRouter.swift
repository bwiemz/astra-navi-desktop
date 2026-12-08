import CryptoKit
import Foundation

/// Approved open-weight licenses for Tier 2 on-device inference models.
/// Restricted / non-commercial weights (e.g. Qwen2.5-Omni-3B, Gemma 3n) are explicitly rejected.
public enum EdgeModelLicense: String, Codable, Equatable, Sendable {
    case apache2 = "Apache-2.0"
    case mit = "MIT"
}

/// Metadata and hardware floor for an Apache-2.0 / MIT on-device edge model.
public struct EdgeModelSpec: Codable, Identifiable, Equatable, Sendable {
    public let id: String
    public let displayName: String
    public let license: EdgeModelLicense
    public let parameterCountBillions: Double
    public let quantization: String
    public let estimatedDiskBytes: UInt64
    public let estimatedPeakRamBytes: UInt64
    public let minimumDeviceRamBytes: UInt64
    public let contextWindowTokens: Int

    private enum CodingKeys: String, CodingKey {
        case id
        case displayName
        case license
        case parameterCountBillions
        case quantization
        case estimatedDiskBytes
        case estimatedPeakRamBytes
        case minimumDeviceRamBytes
        case contextWindowTokens
    }

    public init(
        id: String,
        displayName: String,
        license: EdgeModelLicense,
        parameterCountBillions: Double,
        quantization: String,
        estimatedDiskBytes: UInt64,
        estimatedPeakRamBytes: UInt64,
        minimumDeviceRamBytes: UInt64,
        contextWindowTokens: Int
    ) {
        self.id = id
        self.displayName = displayName
        self.license = license
        self.parameterCountBillions = parameterCountBillions
        self.quantization = quantization
        self.estimatedDiskBytes = estimatedDiskBytes
        self.estimatedPeakRamBytes = estimatedPeakRamBytes
        self.minimumDeviceRamBytes = minimumDeviceRamBytes
        self.contextWindowTokens = contextWindowTokens
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        displayName = try c.decode(String.self, forKey: .displayName)
        license = try c.decode(EdgeModelLicense.self, forKey: .license)
        parameterCountBillions = try c.decode(Double.self, forKey: .parameterCountBillions)
        quantization = try c.decode(String.self, forKey: .quantization)
        estimatedDiskBytes = try c.decode(UInt64.self, forKey: .estimatedDiskBytes)
        estimatedPeakRamBytes = try c.decode(UInt64.self, forKey: .estimatedPeakRamBytes)
        minimumDeviceRamBytes = try c.decode(UInt64.self, forKey: .minimumDeviceRamBytes)
        contextWindowTokens = max(512, try c.decode(Int.self, forKey: .contextWindowTokens))
    }
}

/// Reason a requested edge model cannot be loaded locally.
public enum EdgeModelRejection: Error, Equatable, Sendable {
    case disallowedLicense(modelId: String, reason: String)
    case unknownModel(modelId: String)
    case insufficientMemory(availableBytes: UInt64, requiredBytes: UInt64)
    case thermalThrottled
    case lowBattery(percent: Int, minimumPercent: Int)
    case invalidDigest(expectedHex: String)
    case sha256Mismatch(expectedHex: String, actualHex: String)
}

/// Curated catalog of 100% Apache-2.0 / MIT on-device models for >= 8 GB iPhones,
/// with fail-closed rejection of non-commercial or restricted-ToU models and streaming SHA-256 verification.
public enum EdgeModelCatalog {
    /// Minimum physical memory reported by `ProcessInfo.processInfo.physicalMemory` for 8 GB iPhones.
    public static let minMlxPhysicalMemoryBytes: UInt64 = 7_500_000_000
    /// Physical memory threshold for 12 GB+ iPhones / iPads where larger 2B+ open weights run comfortably.
    public static let highRamPhysicalMemoryBytes: UInt64 = 11_000_000_000

    public static let qwen35_08B = EdgeModelSpec(
        id: "qwen3.5-0.8b",
        displayName: "Qwen3.5 0.8B (4-bit)",
        license: .apache2,
        parameterCountBillions: 0.8,
        quantization: "4-bit MLX",
        estimatedDiskBytes: 560_000_000,
        estimatedPeakRamBytes: 1_200_000_000,
        minimumDeviceRamBytes: minMlxPhysicalMemoryBytes,
        contextWindowTokens: 8_192
    )

    public static let qwen35_2B = EdgeModelSpec(
        id: "qwen3.5-2b",
        displayName: "Qwen3.5 2B (4-bit)",
        license: .apache2,
        parameterCountBillions: 2.0,
        quantization: "4-bit MLX",
        estimatedDiskBytes: 1_450_000_000,
        estimatedPeakRamBytes: 2_400_000_000,
        minimumDeviceRamBytes: minMlxPhysicalMemoryBytes,
        contextWindowTokens: 8_192
    )

    public static let gemma4_E2B = EdgeModelSpec(
        id: "gemma-4-e2b",
        displayName: "Gemma 4 E2B (4-bit)",
        license: .apache2,
        parameterCountBillions: 2.3,
        quantization: "4-bit MLX",
        estimatedDiskBytes: 1_650_000_000,
        estimatedPeakRamBytes: 2_800_000_000,
        minimumDeviceRamBytes: minMlxPhysicalMemoryBytes,
        contextWindowTokens: 8_192
    )

    /// 100% Apache-2.0 / MIT approved models.
    public static let approvedModels: [EdgeModelSpec] = [
        qwen35_08B,
        qwen35_2B,
        gemma4_E2B,
    ]

    /// Explicitly blocked model identifiers with non-commercial licenses or restricted Terms of Use.
    public static let rejectedModelIdentifiers: Set<String> = [
        "qwen2.5-omni-3b",
        "qwen2.5-omni-7b",
        "gemma-3n",
        "gemma-3n-e2b",
        "gemma-3n-e4b",
    ]

    /// Normalizes a model identifier for catalog lookup and blocklist checks.
    public static func normalizeModelId(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    }

    /// Returns a human-readable rejection reason if `rawId` belongs to a disallowed license family.
    public static func disallowedLicenseReason(for rawId: String) -> String? {
        let normalized = normalizeModelId(rawId)
        if normalized.contains("qwen2.5-omni") || normalized.contains("qwen2_5_omni") {
            return "Qwen2.5-Omni is rejected due to non-commercial license restrictions; use Apache-2.0 Qwen3.5 or Gemma 4."
        }
        if normalized.contains("gemma-3n") || normalized.contains("gemma3n") || normalized.contains("gemma_3n") {
            return "Gemma 3n is rejected due to restricted Gemma Terms of Use; use Apache-2.0 Gemma 4 E2B or Qwen3.5."
        }
        if rejectedModelIdentifiers.contains(normalized) {
            return "Model '\(rawId)' is blocked by license policy."
        }
        return nil
    }

    /// True iff `rawId` is in the approved Apache-2.0 / MIT catalog and not blocked.
    public static func isAllowedModelId(_ rawId: String) -> Bool {
        guard disallowedLicenseReason(for: rawId) == nil else { return false }
        let normalized = normalizeModelId(rawId)
        return approvedModels.contains { $0.id == normalized }
    }

    /// Looks up an approved `EdgeModelSpec` by identifier, returning nil for rejected or unknown IDs.
    public static func spec(for rawId: String) -> EdgeModelSpec? {
        guard disallowedLicenseReason(for: rawId) == nil else { return nil }
        let normalized = normalizeModelId(rawId)
        return approvedModels.first { $0.id == normalized }
    }

    /// Validates whether `rawId` may be loaded on this device given RAM, thermal, and battery guards.
    public static func validateLoad(
        modelId rawId: String,
        physicalMemoryBytes: UInt64,
        thermalNominal: Bool,
        batteryPercent: Int
    ) -> Result<EdgeModelSpec, EdgeModelRejection> {
        if let licenseReason = disallowedLicenseReason(for: rawId) {
            return .failure(.disallowedLicense(modelId: rawId, reason: licenseReason))
        }
        guard let spec = spec(for: rawId) else {
            return .failure(.unknownModel(modelId: rawId))
        }
        let requiredRam = max(minMlxPhysicalMemoryBytes, spec.minimumDeviceRamBytes)
        guard physicalMemoryBytes >= requiredRam else {
            return .failure(.insufficientMemory(availableBytes: physicalMemoryBytes, requiredBytes: requiredRam))
        }
        guard thermalNominal else {
            return .failure(.thermalThrottled)
        }
        guard batteryPercent >= OfflineEdgeRouter.minMlxBatteryPercent else {
            return .failure(
                .lowBattery(percent: batteryPercent, minimumPercent: OfflineEdgeRouter.minMlxBatteryPercent)
            )
        }
        return .success(spec)
    }

    /// Verifies in-memory weight bytes against a full 64-character lowercase SHA-256 hex digest.
    public static func verifyWeightsSHA256(_ data: Data, expectedHex: String) -> Result<String, EdgeModelRejection> {
        guard let expectedPin = StationPin(expectedHex) else {
            return .failure(.invalidDigest(expectedHex: expectedHex))
        }
        let digest = SHA256.hash(data: data)
        let actualHex = digest.map { String(format: "%02x", $0) }.joined()
        guard constantTimeHexEqual(actualHex, expectedPin.hex) else {
            return .failure(.sha256Mismatch(expectedHex: expectedPin.hex, actualHex: actualHex))
        }
        return .success(actualHex)
    }

    /// Streams a model weight file in 64 KiB chunks through CryptoKit SHA-256 without loading the
    /// whole file into RAM (preventing Jetsam spikes during verification).
    public static func verifyFileSHA256(at url: URL, expectedHex: String) -> Result<String, EdgeModelRejection> {
        guard let expectedPin = StationPin(expectedHex) else {
            return .failure(.invalidDigest(expectedHex: expectedHex))
        }
        guard let handle = try? FileHandle(forReadingFrom: url) else {
            return .failure(.sha256Mismatch(expectedHex: expectedPin.hex, actualHex: ""))
        }
        defer { try? handle.close() }

        var hasher = SHA256()
        let chunkSize = 64 * 1024
        while true {
            let chunk: Data
            do {
                guard let read = try handle.read(upToCount: chunkSize), !read.isEmpty else {
                    break
                }
                chunk = read
            } catch {
                return .failure(.sha256Mismatch(expectedHex: expectedPin.hex, actualHex: ""))
            }
            hasher.update(data: chunk)
        }
        let digest = hasher.finalize()
        let actualHex = digest.map { String(format: "%02x", $0) }.joined()
        guard constantTimeHexEqual(actualHex, expectedPin.hex) else {
            return .failure(.sha256Mismatch(expectedHex: expectedPin.hex, actualHex: actualHex))
        }
        return .success(actualHex)
    }

    private static func constantTimeHexEqual(_ lhs: String, _ rhs: String) -> Bool {
        let a = Array(lhs.utf8)
        let b = Array(rhs.utf8)
        guard a.count == b.count else { return false }
        var diff: UInt8 = 0
        for idx in 0 ..< a.count {
            diff |= a[idx] ^ b[idx]
        }
        return diff == 0
    }
}

/// 3-tier offline brain selection for iOS when the paired desktop Station is unreachable.
public enum OfflineEdgeTier: String, Codable, Equatable, Sendable {
    /// Tier 1: iOS 26+ Apple Intelligence `FoundationModels` (0 MB download, zero app Jetsam penalty).
    case appleFoundationModels
    /// Tier 2: On-device Apache-2.0 MLX open weights (strictly `>= 8 GB` RAM, nominal/fair thermal, `>= 20%` battery).
    case mlxOpenWeight
    /// Tier 0: Offline outbox queue only (safe fallback for 6 GB iPhones, thermal throttling, or low battery).
    case outboxQueueOnly
}

/// Platform-independent thermal state mapping for hardware tier selection.
public enum EdgeThermalState: String, Codable, Equatable, Sendable {
    case nominal
    case fair
    case serious
    case critical

    /// True when the device thermal envelope safely permits sustained local inference.
    public var allowsLocalInference: Bool {
        self == .nominal || self == .fair
    }
}

/// Result of evaluating device hardware, OS capabilities, thermal state, and battery level.
public struct EdgeTierDecision: Equatable, Sendable {
    public let tier: OfflineEdgeTier
    public let recommendedModel: EdgeModelSpec?
    public let maxContextTokens: Int
    public let reason: String

    public init(
        tier: OfflineEdgeTier,
        recommendedModel: EdgeModelSpec?,
        maxContextTokens: Int,
        reason: String
    ) {
        self.tier = tier
        self.recommendedModel = recommendedModel
        self.maxContextTokens = maxContextTokens
        self.reason = reason
    }
}

/// Hardware-aware 3-tier offline router for iOS.
///
/// Routing order when PC Station is unreachable:
/// 1. **Tier 1 (`appleFoundationModels`)** whenever iOS 26 + Apple Intelligence is available
///    (zero download, zero app Jetsam penalty, 4,096-token context ceiling).
/// 2. **Tier 2 (`mlxOpenWeight`)** strictly on `>= 8 GB` devices (`physicalMemoryBytes >= 7_500_000_000`),
///    with nominal/fair thermal state and battery `>= 20%`, using 100% Apache-2.0 / MIT weights.
/// 3. **Tier 0 (`outboxQueueOnly`)** on 6 GB iPhones, under serious/critical thermal pressure,
///    or below 20% battery so Astra Station never crashes under iOS Jetsam.
public enum OfflineEdgeRouter {
    /// Minimum physical memory (`7.5 GB`) distinguishing 8 GB+ iPhones from 6 GB iPhones.
    public static let minMlxPhysicalMemoryBytes: UInt64 = EdgeModelCatalog.minMlxPhysicalMemoryBytes
    /// Minimum battery percentage required before running Tier 2 local MLX weights.
    public static let minMlxBatteryPercent: Int = 20
    /// Apple `FoundationModels` hard context ceiling (tokens).
    public static let foundationModelsContextLimitTokens: Int = 4_096

    /// Selects the safest offline inference tier for the current device state.
    public static func selectTier(
        physicalMemoryBytes: UInt64,
        hasAppleIntelligence: Bool,
        thermalNominal: Bool,
        batteryPercent: Int,
        preferredModelId: String? = nil
    ) -> EdgeTierDecision {
        // Tier 1: Prefer Apple Intelligence FoundationModels when available (zero Jetsam penalty).
        if hasAppleIntelligence {
            return EdgeTierDecision(
                tier: .appleFoundationModels,
                recommendedModel: nil,
                maxContextTokens: foundationModelsContextLimitTokens,
                reason: "iOS 26 Apple Intelligence FoundationModels available (0 MB download, zero app Jetsam penalty)."
            )
        }

        // Tier 2: Strictly enforce >= 8 GB RAM, nominal/fair thermal state, and >= 20% battery.
        guard physicalMemoryBytes >= minMlxPhysicalMemoryBytes else {
            return EdgeTierDecision(
                tier: .outboxQueueOnly,
                recommendedModel: nil,
                maxContextTokens: 0,
                reason: "Device has under 8 GB RAM; local 0.8B-4B weights disabled to prevent iOS Jetsam termination. Queueing turns in offline outbox."
            )
        }
        guard thermalNominal else {
            return EdgeTierDecision(
                tier: .outboxQueueOnly,
                recommendedModel: nil,
                maxContextTokens: 0,
                reason: "Device thermal state is elevated; deferring local MLX inference to offline outbox."
            )
        }
        guard batteryPercent >= minMlxBatteryPercent else {
            return EdgeTierDecision(
                tier: .outboxQueueOnly,
                recommendedModel: nil,
                maxContextTokens: 0,
                reason: "Battery below \(minMlxBatteryPercent)%; deferring local MLX inference to offline outbox."
            )
        }

        // Resolve requested model (rejecting disallowed licenses fail-closed) or select hardware-tiered default.
        if let preferredModelId {
            switch EdgeModelCatalog.validateLoad(
                modelId: preferredModelId,
                physicalMemoryBytes: physicalMemoryBytes,
                thermalNominal: thermalNominal,
                batteryPercent: batteryPercent
            ) {
            case let .success(spec):
                return EdgeTierDecision(
                    tier: .mlxOpenWeight,
                    recommendedModel: spec,
                    maxContextTokens: spec.contextWindowTokens,
                    reason: "Device has >= 8 GB RAM with healthy thermal/battery envelope; selected \(spec.displayName) (\(spec.license.rawValue))."
                )
            case let .failure(.disallowedLicense(_, reason)):
                return EdgeTierDecision(
                    tier: .outboxQueueOnly,
                    recommendedModel: nil,
                    maxContextTokens: 0,
                    reason: reason
                )
            case let .failure(.unknownModel(modelId)):
                return EdgeTierDecision(
                    tier: .outboxQueueOnly,
                    recommendedModel: nil,
                    maxContextTokens: 0,
                    reason: "Model '\(modelId)' is not in the approved Apache-2.0 / MIT catalog."
                )
            case .failure:
                return EdgeTierDecision(
                    tier: .outboxQueueOnly,
                    recommendedModel: nil,
                    maxContextTokens: 0,
                    reason: "Device constraints do not permit loading '\(preferredModelId)'."
                )
            }
        }

        // Default model selection by RAM class: 12 GB+ -> Qwen3.5 2B; 8 GB -> Qwen3.5 0.8B.
        let chosen: EdgeModelSpec =
            physicalMemoryBytes >= EdgeModelCatalog.highRamPhysicalMemoryBytes
            ? EdgeModelCatalog.qwen35_2B
            : EdgeModelCatalog.qwen35_08B

        return EdgeTierDecision(
            tier: .mlxOpenWeight,
            recommendedModel: chosen,
            maxContextTokens: chosen.contextWindowTokens,
            reason: "Device has >= 8 GB RAM with healthy thermal/battery envelope; selected \(chosen.displayName) (\(chosen.license.rawValue))."
        )
    }

    /// Convenience overload accepting `EdgeThermalState`.
    public static func selectTier(
        physicalMemoryBytes: UInt64,
        hasAppleIntelligence: Bool,
        thermalState: EdgeThermalState,
        batteryPercent: Int,
        preferredModelId: String? = nil
    ) -> EdgeTierDecision {
        selectTier(
            physicalMemoryBytes: physicalMemoryBytes,
            hasAppleIntelligence: hasAppleIntelligence,
            thermalNominal: thermalState.allowsLocalInference,
            batteryPercent: batteryPercent,
            preferredModelId: preferredModelId
        )
    }
}

/// One conversational turn managed by `ContextWindowRollover`.
public struct EdgeContextTurn: Codable, Equatable, Sendable {
    public let role: String
    public let text: String

    private enum CodingKeys: String, CodingKey {
        case role
        case text
    }

    public init(role: String, text: String) {
        self.role = role
        self.text = text
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        role = try c.decode(String.self, forKey: .role)
        text = try c.decode(String.self, forKey: .text)
    }
}

/// Snapshot of a bounded context window after turn insertion or sliding-summary rollover.
public struct ContextRolloverState: Equatable, Sendable {
    public let systemPrompt: String
    public let rollingSummary: String
    public let recentTurns: [EdgeContextTurn]
    public let estimatedTokens: Int
    public let didRollover: Bool

    public init(
        systemPrompt: String,
        rollingSummary: String = "",
        recentTurns: [EdgeContextTurn] = [],
        estimatedTokens: Int = 0,
        didRollover: Bool = false
    ) {
        self.systemPrompt = systemPrompt
        self.rollingSummary = rollingSummary
        self.recentTurns = recentTurns
        self.estimatedTokens = estimatedTokens
        self.didRollover = didRollover
    }
}

/// Deterministic sliding-summary context manager enforcing Apple `FoundationModels`'s
/// 4,096-token ceiling (and configurable smaller ceilings for compact edge prompts).
public struct ContextWindowRollover: Sendable {
    public static let defaultMaxTokens = OfflineEdgeRouter.foundationModelsContextLimitTokens
    public static let defaultReservedResponseTokens = 768
    public static let defaultRolloverTriggerRatio = 0.80
    public static let maxSummaryTokens = 512

    public let maxTokens: Int
    public let reservedResponseTokens: Int
    public let rolloverTriggerTokens: Int

    public init(
        maxTokens: Int = ContextWindowRollover.defaultMaxTokens,
        reservedResponseTokens: Int = ContextWindowRollover.defaultReservedResponseTokens,
        rolloverTriggerTokens: Int? = nil
    ) {
        let boundedMax = max(512, maxTokens)
        let boundedReserve = max(128, min(reservedResponseTokens, boundedMax / 2))
        let hardPromptCeiling = boundedMax - boundedReserve
        let defaultTrigger = Int(Double(hardPromptCeiling) * Self.defaultRolloverTriggerRatio)
        self.maxTokens = boundedMax
        self.reservedResponseTokens = boundedReserve
        self.rolloverTriggerTokens = max(256, min(rolloverTriggerTokens ?? defaultTrigger, hardPromptCeiling))
    }

    /// Maximum tokens available for system instructions + rolling summary + active turns.
    public var promptTokenBudget: Int {
        maxTokens - reservedResponseTokens
    }

    /// Conservative token estimate (ceil(utf8Bytes / 3.5)) so budget enforcement never undercounts.
    public static func estimateTokens(_ text: String) -> Int {
        let bytes = text.utf8.count
        guard bytes > 0 else { return 0 }
        return max(1, Int(ceil(Double(bytes) / 3.5)))
    }

    /// Estimates total prompt tokens for system instructions, rolling summary, and active turns.
    public static func estimateTotalTokens(
        systemPrompt: String,
        rollingSummary: String,
        turns: [EdgeContextTurn]
    ) -> Int {
        var total = estimateTokens(systemPrompt) + 12
        if !rollingSummary.isEmpty {
            total += estimateTokens(rollingSummary) + 12
        }
        for turn in turns {
            total += estimateTokens(turn.role) + estimateTokens(turn.text) + 6
        }
        return total
    }

    /// Appends `newTurn` and deterministically compacts older turns into `rollingSummary`
    /// whenever the prompt approaches `rolloverTriggerTokens` or exceeds `promptTokenBudget`.
    public func append(
        _ newTurn: EdgeContextTurn,
        to state: ContextRolloverState,
        summarize: (([EdgeContextTurn], String) -> String)? = nil
    ) -> ContextRolloverState {
        let clippedSystem = Self.clip(state.systemPrompt, maxTokens: max(128, promptTokenBudget / 4))
        let maxSingleTurnTokens = max(128, promptTokenBudget / 2)
        let clippedTurn = EdgeContextTurn(
            role: newTurn.role,
            text: Self.clip(newTurn.text, maxTokens: maxSingleTurnTokens)
        )
        let turns = state.recentTurns + [clippedTurn]
        let rawEstimate = Self.estimateTotalTokens(
            systemPrompt: clippedSystem,
            rollingSummary: state.rollingSummary,
            turns: turns
        )
        guard rawEstimate > rolloverTriggerTokens || rawEstimate > promptTokenBudget else {
            return ContextRolloverState(
                systemPrompt: clippedSystem,
                rollingSummary: state.rollingSummary,
                recentTurns: turns,
                estimatedTokens: rawEstimate,
                didRollover: false
            )
        }
        return compact(
            systemPrompt: clippedSystem,
            rollingSummary: state.rollingSummary,
            turns: turns,
            forceDropAtLeastOne: false,
            summarize: summarize
        )
    }

    /// Forces a sliding-summary rollover (e.g. when `LanguageModelSession` throws `.exceededContextWindowSize`).
    public func forceRollover(
        _ state: ContextRolloverState,
        summarize: (([EdgeContextTurn], String) -> String)? = nil
    ) -> ContextRolloverState {
        let clippedSystem = Self.clip(state.systemPrompt, maxTokens: max(128, promptTokenBudget / 4))
        return compact(
            systemPrompt: clippedSystem,
            rollingSummary: state.rollingSummary,
            turns: state.recentTurns,
            forceDropAtLeastOne: state.recentTurns.count > 1,
            summarize: summarize
        )
    }

    /// Builds compact instructions suitable for seeding a fresh `LanguageModelSession` after rollover.
    public func buildSessionInstructions(from state: ContextRolloverState) -> String {
        var sections: [String] = []
        let cleanSystem = state.systemPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanSystem.isEmpty {
            sections.append(cleanSystem)
        }
        let cleanSummary = state.rollingSummary.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanSummary.isEmpty {
            sections.append("Prior offline conversation summary:\n\(cleanSummary)")
        }
        if !state.recentTurns.isEmpty {
            let recentText = state.recentTurns
                .map { "\($0.role): \($0.text)" }
                .joined(separator: "\n")
            sections.append("Recent turns:\n\(recentText)")
        }
        return Self.clip(sections.joined(separator: "\n\n"), maxTokens: promptTokenBudget)
    }

    private func compact(
        systemPrompt: String,
        rollingSummary: String,
        turns: [EdgeContextTurn],
        forceDropAtLeastOne: Bool,
        summarize: (([EdgeContextTurn], String) -> String)?
    ) -> ContextRolloverState {
        var remaining = turns
        var evicted: [EdgeContextTurn] = []

        if forceDropAtLeastOne, remaining.count > 1 {
            let dropCount = max(1, remaining.count / 2)
            evicted.append(contentsOf: remaining.prefix(dropCount))
            remaining.removeFirst(dropCount)
        }

        let summaryBudget = min(Self.maxSummaryTokens, max(128, promptTokenBudget / 4))
        var nextSummary = rollingSummary
        while remaining.count > 1 {
            let currentEstimate = Self.estimateTotalTokens(
                systemPrompt: systemPrompt,
                rollingSummary: nextSummary,
                turns: remaining
            )
            if currentEstimate <= rolloverTriggerTokens && currentEstimate <= promptTokenBudget {
                break
            }
            evicted.append(remaining.removeFirst())
            if !evicted.isEmpty {
                let merged = summarize?(evicted, rollingSummary)
                    ?? Self.defaultDeterministicSummary(evicted: evicted, previousSummary: rollingSummary)
                nextSummary = Self.clip(merged, maxTokens: summaryBudget)
            }
        }

        if !evicted.isEmpty {
            let merged = summarize?(evicted, rollingSummary)
                ?? Self.defaultDeterministicSummary(evicted: evicted, previousSummary: rollingSummary)
            nextSummary = Self.clip(merged, maxTokens: summaryBudget)
        }

        var finalEstimate = Self.estimateTotalTokens(
            systemPrompt: systemPrompt,
            rollingSummary: nextSummary,
            turns: remaining
        )
        if finalEstimate > promptTokenBudget, !nextSummary.isEmpty {
            let tightenedBudget = max(64, summaryBudget / 2)
            nextSummary = Self.clip(nextSummary, maxTokens: tightenedBudget)
            finalEstimate = Self.estimateTotalTokens(
                systemPrompt: systemPrompt,
                rollingSummary: nextSummary,
                turns: remaining
            )
        }
        if finalEstimate > promptTokenBudget, let last = remaining.last {
            let availableForLast = max(
                64,
                promptTokenBudget - Self.estimateTotalTokens(systemPrompt: systemPrompt, rollingSummary: nextSummary, turns: []) - 8
            )
            remaining = [EdgeContextTurn(role: last.role, text: Self.clip(last.text, maxTokens: availableForLast))]
            finalEstimate = Self.estimateTotalTokens(
                systemPrompt: systemPrompt,
                rollingSummary: nextSummary,
                turns: remaining
            )
        }

        return ContextRolloverState(
            systemPrompt: systemPrompt,
            rollingSummary: nextSummary,
            recentTurns: remaining,
            estimatedTokens: finalEstimate,
            didRollover: true
        )
    }

    private static func defaultDeterministicSummary(
        evicted: [EdgeContextTurn],
        previousSummary: String
    ) -> String {
        var lines: [String] = []
        let cleanPrev = previousSummary.trimmingCharacters(in: .whitespacesAndNewlines)
        if !cleanPrev.isEmpty {
            lines.append(cleanPrev)
        }
        for turn in evicted {
            let oneLine = turn.text
                .replacingOccurrences(of: "\n", with: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !oneLine.isEmpty {
                lines.append("- \(turn.role): \(String(oneLine.prefix(160)))")
            }
        }
        return lines.joined(separator: "\n")
    }

    private static func clip(_ text: String, maxTokens: Int) -> String {
        guard maxTokens > 0 else { return "" }
        if estimateTokens(text) <= maxTokens {
            return text
        }
        // Conservative UTF-8 byte ceiling corresponding to ~3.0 bytes/token.
        let targetChars = max(16, Int(Double(maxTokens) * 3.0))
        if text.count <= targetChars {
            return text
        }
        return String(text.prefix(targetChars)) + "\u{2026}"
    }
}
