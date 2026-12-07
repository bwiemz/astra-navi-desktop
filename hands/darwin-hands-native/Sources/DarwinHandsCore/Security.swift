import Foundation
#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

public enum DarwinSecurityError: Error, Sendable, Equatable {
    case invalidAuthFd(Int32)
    case malformedToken(String)
}

/// Detects `DYLD_*` and `LD_*` dylib/loader injection environment variables.
/// When non-empty, `darwin-hands` MUST fail closed immediately on startup.
public func detectDangerousDyldEnv(
    _ env: [String: String] = ProcessInfo.processInfo.environment
) -> [String] {
    var bad: [String] = []
    for key in env.keys {
        let upper = key.uppercased()
        if upper.hasPrefix("DYLD_") || upper.hasPrefix("LD_") {
            bad.append(key)
        }
    }
    return bad.sorted()
}

/// Constant-time byte comparison that avoids early-exit timing leaks even on differing lengths.
public func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
    let bytesA = [UInt8](a)
    let bytesB = [UInt8](b)
    let maxLen = max(bytesA.count, bytesB.count)
    var diff: UInt64 = UInt64(bytesA.count ^ bytesB.count)
    for i in 0..<maxLen {
        let ba: UInt8 = i < bytesA.count ? bytesA[i] : 0
        let bb: UInt8 = i < bytesB.count ? bytesB[i] : 0
        diff |= UInt64(ba ^ bb)
    }
    return diff == 0
}

public func isValidSessionToken(_ token: String) -> Bool {
    let utf8 = [UInt8](token.utf8)
    guard utf8.count >= 32, utf8.count <= 128 else { return false }
    for b in utf8 {
        let isDigit = b >= 0x30 && b <= 0x39
        let isLowerHex = b >= 0x61 && b <= 0x66
        let isUpperHex = b >= 0x41 && b <= 0x46
        if !(isDigit || isLowerHex || isUpperHex) {
            return false
        }
    }
    return true
}

/// Reads the 256-bit expected session token from private env-free FD 3 and closes FD 3 immediately.
public func readExpectedTokenFromFd(_ fd: Int32) throws -> String {
    guard fd == 3 else {
        throw DarwinSecurityError.invalidAuthFd(fd)
    }
    defer {
        #if canImport(Darwin)
        _ = Darwin.close(fd)
        #else
        _ = Glibc.close(fd)
        #endif
    }
    var collected = Data()
    var scratch = [UInt8](repeating: 0, count: 256)
    while collected.count < 256 {
        let remaining = 256 - collected.count
        let n: Int = scratch.withUnsafeMutableBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return -1 }
            #if canImport(Darwin)
            return Darwin.read(fd, base, remaining)
            #else
            return Glibc.read(fd, base, remaining)
            #endif
        }
        if n == 0 { break }
        if n < 0 {
            if errno == EINTR { continue }
            throw DarwinSecurityError.malformedToken("Failed to read session auth token from fd 3.")
        }
        collected.append(contentsOf: scratch.prefix(n))
    }
    guard let raw = String(data: collected, encoding: .utf8) else {
        throw DarwinSecurityError.malformedToken("Session auth token on fd 3 is not valid UTF-8.")
    }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard isValidSessionToken(trimmed) else {
        throw DarwinSecurityError.malformedToken("Session auth token on fd 3 is empty or malformed.")
    }
    return trimmed
}

/// Fail-closed check for macOS Accessibility password/secure fields (`AXSecureTextField` role or subrole).
public func isSecureAxRole(role: String?, subrole: String?) -> Bool {
    let candidates = [role ?? "", subrole ?? ""]
    for raw in candidates {
        let lower = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower.isEmpty { continue }
        if lower == "axsecuretextfield"
            || lower.contains("securetextfield")
            || lower.contains("secure_text")
            || lower.contains("secure-text")
            || lower.contains("password") {
            return true
        }
    }
    return false
}

/// Redacts sensitive application/browser window titles before they leave the native helper.
public func redactPrivateWindowTitle(app: String, title: String) -> (title: String, redacted: Bool) {
    let appLower = app.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let titleLower = title.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    let sensitiveApps = [
        "1password", "keepass", "bitwarden", "enpass", "dashlane", "lastpass",
        "keychain", "securityagent", "coreautha", "gpg", "pinentry",
    ]
    let sensitiveTitles = [
        "incognito", "inprivate", "private browsing", "private window",
        "password", "passphrase", "two-factor", "2fa", "one-time",
        "authenticator", "sign in", "log in", "login", "credit card",
        "checkout", "secret", "api key", "private key", "seed phrase",
        "recovery code", "wallet",
    ]

    if sensitiveApps.contains(where: { appLower.contains($0) })
        || sensitiveTitles.contains(where: { titleLower.contains($0) }) {
        return ("[REDACTED]", true)
    }

    var sanitized = title.trimmingCharacters(in: .whitespacesAndNewlines)
    var modified = false

    if let qIndex = sanitized.firstIndex(of: "?") {
        let prefix = String(sanitized[..<qIndex])
        let suffix = String(sanitized[qIndex...])
        if prefix.contains("://") || suffix.contains("=") {
            sanitized = prefix + "?[redacted]"
            modified = true
        }
    }

    if sanitized.contains("@") {
        let tokens = sanitized.split(separator: " ", omittingEmptySubsequences: false).map { tok -> String in
            let s = String(tok)
            if s.contains("@") && s.count >= 3 {
                modified = true
                return "[email]"
            }
            return s
        }
        sanitized = tokens.joined(separator: " ")
    }

    if sanitized.count > 120 {
        sanitized = String(sanitized.prefix(120))
        modified = true
    }

    return (sanitized, modified)
}
