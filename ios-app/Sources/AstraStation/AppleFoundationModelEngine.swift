#if os(iOS)
import AstraStationCore
import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

/// Availability status for an on-device offline inference engine.
public enum EdgeEngineAvailability: Equatable, Sendable {
    case available(reason: String)
    case unavailable(reason: String)

    public var isAvailable: Bool {
        if case .available = self { return true }
        return false
    }
}

/// Typed reply returned by a Tier 1 or Tier 2 on-device inference engine.
public struct EdgeInferenceReply: Equatable, Sendable {
    public let text: String
    public let tier: OfflineEdgeTier
    public let modelIdentifier: String
    public let rolledOverContext: Bool
    public let estimatedContextTokens: Int

    public init(
        text: String,
        tier: OfflineEdgeTier,
        modelIdentifier: String,
        rolledOverContext: Bool,
        estimatedContextTokens: Int
    ) {
        self.text = text
        self.tier = tier
        self.modelIdentifier = modelIdentifier
        self.rolledOverContext = rolledOverContext
        self.estimatedContextTokens = estimatedContextTokens
    }
}

/// Errors thrown by on-device offline inference engines.
public enum EdgeInferenceError: Error, Equatable, Sendable {
    case unavailable(String)
    case emptyPrompt
    case guardrailBlocked(String)
    case generationFailed(String)
}

/// Tier 1 offline brain backed by iOS 26 Apple Intelligence `FoundationModels`
/// (`SystemLanguageModel.default` + `LanguageModelSession`), enforcing the 4,096-token
/// context ceiling via `ContextWindowRollover` and automatic rollover recovery on
/// `.exceededContextWindowSize`.
///
/// Compiles cleanly under Xcode 16 / iOS 18 SDK (returning `.unavailable` when
/// `FoundationModels` is not present in the SDK or when running on iOS 16–18).
public actor AppleFoundationModelEngine {
    public static let defaultSystemPrompt =
        "You are Pocket Astra running offline on iPhone. Be warm, concise, and honest that desktop PC tools are unavailable until home Wi-Fi or Tailscale reconnects."

    private let rollover: ContextWindowRollover
    private var contextState: ContextRolloverState
    /// Type-erased `LanguageModelSession` storage so this actor compiles cleanly on iOS 16+ targets.
    private var backingSession: Any?

    public init(
        systemPrompt: String = AppleFoundationModelEngine.defaultSystemPrompt,
        maxContextTokens: Int = OfflineEdgeRouter.foundationModelsContextLimitTokens
    ) {
        self.rollover = ContextWindowRollover(maxTokens: maxContextTokens)
        self.contextState = ContextRolloverState(systemPrompt: systemPrompt)
    }

    /// Returns whether iOS 26 Apple Intelligence `FoundationModels` is available on this device.
    public func availability() -> EdgeEngineAvailability {
        #if canImport(FoundationModels)
        if #available(iOS 26.0, *) {
            return evaluateSystemLanguageModelAvailability()
        }
        return .unavailable(reason: "Apple FoundationModels requires iOS 26.0 or newer.")
        #else
        return .unavailable(reason: "Built with an iOS SDK prior to iOS 26 FoundationModels.")
        #endif
    }

    /// Convenience boolean matching `OfflineEdgeRouter.selectTier(hasAppleIntelligence:)`.
    public func isAvailable() -> Bool {
        availability().isAvailable
    }

    /// Current bounded context state tracked for 4,096-token rollover enforcement.
    public func currentContextState() -> ContextRolloverState {
        contextState
    }

    /// Resets the on-device session and rolling transcript summary.
    public func resetSession() {
        backingSession = nil
        contextState = ContextRolloverState(systemPrompt: contextState.systemPrompt)
    }

    /// Generates an offline reply using iOS 26 `FoundationModels` with automatic 4,096-token
    /// sliding-summary rollover both proactively and on `.exceededContextWindowSize`.
    public func respond(to rawPrompt: String) async throws -> EdgeInferenceReply {
        let prompt = rawPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !prompt.isEmpty else {
            throw EdgeInferenceError.emptyPrompt
        }

        #if canImport(FoundationModels)
        if #available(iOS 26.0, *) {
            return try await respondWithFoundationModels(prompt: prompt)
        }
        throw EdgeInferenceError.unavailable("Apple FoundationModels requires iOS 26.0 or newer.")
        #else
        throw EdgeInferenceError.unavailable("Built with an iOS SDK prior to iOS 26 FoundationModels.")
        #endif
    }

    #if canImport(FoundationModels)
    @available(iOS 26.0, *)
    private func evaluateSystemLanguageModelAvailability() -> EdgeEngineAvailability {
        switch SystemLanguageModel.default.availability {
        case .available:
            return .available(reason: "Apple Intelligence SystemLanguageModel ready.")
        case let .unavailable(reason):
            switch reason {
            case .deviceNotEligible:
                return .unavailable(reason: "This device is not eligible for Apple Intelligence.")
            case .appleIntelligenceNotEnabled:
                return .unavailable(reason: "Apple Intelligence is disabled in iOS Settings.")
            case .modelNotReady:
                return .unavailable(reason: "Apple Intelligence system model is still downloading.")
            @unknown default:
                return .unavailable(reason: "Apple Intelligence system model is currently unavailable.")
            }
        }
    }

    @available(iOS 26.0, *)
    private func makeOrReuseSession(forceRecreate: Bool) -> LanguageModelSession {
        if !forceRecreate, let existing = backingSession as? LanguageModelSession {
            return existing
        }
        let instructions = rollover.buildSessionInstructions(from: contextState)
        let fresh = LanguageModelSession(instructions: instructions)
        backingSession = fresh
        return fresh
    }

    @available(iOS 26.0, *)
    private func respondWithFoundationModels(prompt: String) async throws -> EdgeInferenceReply {
        let status = evaluateSystemLanguageModelAvailability()
        guard status.isAvailable else {
            if case let .unavailable(reason) = status {
                throw EdgeInferenceError.unavailable(reason)
            }
            throw EdgeInferenceError.unavailable("Apple Intelligence unavailable.")
        }

        // Proactively compact when approaching the 4,096-token ceiling.
        contextState = rollover.append(EdgeContextTurn(role: "user", text: prompt), to: contextState)
        var didRollover = contextState.didRollover
        var session = makeOrReuseSession(forceRecreate: didRollover)

        do {
            let response = try await session.respond(to: prompt)
            let replyText = response.content.trimmingCharacters(in: .whitespacesAndNewlines)
            contextState = rollover.append(EdgeContextTurn(role: "assistant", text: replyText), to: contextState)
            return EdgeInferenceReply(
                text: replyText,
                tier: .appleFoundationModels,
                modelIdentifier: "apple-foundation-models",
                rolledOverContext: didRollover || contextState.didRollover,
                estimatedContextTokens: contextState.estimatedTokens
            )
        } catch let genError as LanguageModelSession.GenerationError {
            switch genError {
            case .exceededContextWindowSize:
                // Deterministic rollover recovery: condense history into summary, open a fresh session, retry once.
                contextState = rollover.forceRollover(contextState)
                didRollover = true
                session = makeOrReuseSession(forceRecreate: true)
                do {
                    let retryResponse = try await session.respond(to: prompt)
                    let retryText = retryResponse.content.trimmingCharacters(in: .whitespacesAndNewlines)
                    contextState = rollover.append(
                        EdgeContextTurn(role: "assistant", text: retryText),
                        to: contextState
                    )
                    return EdgeInferenceReply(
                        text: retryText,
                        tier: .appleFoundationModels,
                        modelIdentifier: "apple-foundation-models",
                        rolledOverContext: true,
                        estimatedContextTokens: contextState.estimatedTokens
                    )
                } catch {
                    throw EdgeInferenceError.generationFailed(error.localizedDescription)
                }
            case .guardrailViolation:
                throw EdgeInferenceError.guardrailBlocked("Apple FoundationModels safety guardrail triggered.")
            default:
                throw EdgeInferenceError.generationFailed(genError.localizedDescription)
            }
        } catch {
            throw EdgeInferenceError.generationFailed(error.localizedDescription)
        }
    }
    #endif
}
#endif
