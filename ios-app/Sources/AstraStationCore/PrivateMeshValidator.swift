import Foundation

/// Private mesh transport type supported by Astra Station (`tailscale` or `wireguard`).
/// Matches `PrivateMeshKind` in desktop `src/shared/tailscaleMesh.ts`.
public enum PrivateMeshKind: String, Codable, CaseIterable, Equatable, Sendable {
    case tailscale
    case wireguard

    public var displayName: String {
        switch self {
        case .tailscale: return "Tailscale"
        case .wireguard: return "WireGuard"
        }
    }
}

/// Machine-readable validation error codes matching `PrivateMeshValidationCode` in
/// desktop `src/shared/tailscaleMesh.ts`.
public enum PrivateMeshValidationCode: String, Codable, Equatable, Sendable {
    case invalidURL = "invalid-url"
    case insecureScheme = "insecure-scheme"
    case forbiddenURLParts = "forbidden-url-parts"
    case invalidPort = "invalid-port"
    case invalidMeshKind = "invalid-mesh-kind"
    case disallowedHost = "disallowed-host"
    case missingCertFingerprint = "missing-cert-fingerprint"
    case invalidCertFingerprint = "invalid-cert-fingerprint"
    case invalidToken = "invalid-token"
}

/// Structured fail-closed validation error returned by `PrivateMeshValidator`.
public struct PrivateMeshValidationError: Error, Equatable, Sendable {
    public let code: PrivateMeshValidationCode
    public let reason: String

    public init(code: PrivateMeshValidationCode, reason: String) {
        self.code = code
        self.reason = reason
    }
}

/// Validated, pre-transmit TLS-pinned Private Mesh target produced by `PrivateMeshValidator`.
public struct PrivateMeshTarget: Codable, Equatable, Sendable {
    /// Canonical `https://host:port` (or `https://[::1]:port`) endpoint URL.
    public let normalizedAddr: String
    /// Lowercase bare host (IPv6 brackets stripped, trailing dot removed).
    public let host: String
    /// Valid TCP port in `1...65535`.
    public let port: Int
    /// Full 64-character uppercase hex DER SHA-256 certificate fingerprint.
    public let certFingerprintSha256: String
    /// Private mesh transport (`tailscale` or `wireguard`).
    public let mesh: PrivateMeshKind
    /// Optional short-lived one-time pairing code (always present for `astranavi://pair-mesh`).
    public let token: String?
    /// True when `host` is a Tailscale MagicDNS hostname (`*.ts.net`).
    public let isMagicDns: Bool

    public init(
        normalizedAddr: String,
        host: String,
        port: Int,
        certFingerprintSha256: String,
        mesh: PrivateMeshKind,
        token: String? = nil,
        isMagicDns: Bool = false
    ) {
        self.normalizedAddr = normalizedAddr
        self.host = host
        self.port = port
        self.certFingerprintSha256 = certFingerprintSha256
        self.mesh = mesh
        self.token = token
        self.isMagicDns = isMagicDns
    }

    /// Lowercase 64-hex pin compatible with `StationPin` and `AppStorage`.
    public var stationPin: StationPin? {
        StationPin(certFingerprintSha256)
    }

    /// Human-readable truncated fingerprint for confirmation dialogs (`ABCD:EF01:…:89AB:CDEF`).
    public var truncatedFingerprint: String {
        guard certFingerprintSha256.count == 64 else { return certFingerprintSha256 }
        let start = certFingerprintSha256.prefix(8)
        let end = certFingerprintSha256.suffix(8)
        let head = "\(start.prefix(4)):\(start.suffix(4))"
        let tail = "\(end.prefix(4)):\(end.suffix(4))"
        return "\(head):\u{2026}:\(tail)"
    }
}

/// Strict fail-closed validator for Tailscale & WireGuard Private Mesh endpoints and
/// `astranavi://pair-mesh?addr=...&fp=...&token=...&mesh=...` pairing deep links.
///
/// Matches desktop `src/core/tailscaleMesh.ts` and Android `PrivateMeshValidator.java`:
/// - Zero raw-subnet trust: EVERY endpoint (including `100.64.0.0/10` and `*.ts.net`) MUST supply
///   a full 64-hex DER SHA-256 TLS certificate fingerprint (`fp`).
/// - Rejects cleartext `http://`, link-local `169.254.0.0/16` (including `169.254.169.254`),
///   public IPs/hosts, non-loopback IPv6, and malformed ports.
/// - Restricts `mesh=tailscale` strictly to Tailscale CGNAT (`100.64.0.0/10`), MagicDNS
///   (`*.ts.net`), or loopback (`127.0.0.1` / `::1`) — rejecting arbitrary RFC1918 addresses.
/// - Rejects long-lived `astra_tok_*` and `Bearer*` tokens in pairing links.
/// - Rejects extra URI path segments, userinfo, port, or fragment on `astranavi://pair-mesh`.
public enum PrivateMeshValidator {
    /// Validates and normalizes a DER SHA-256 fingerprint to 64 uppercase ASCII hex characters.
    /// Accepts continuous 64-hex or 32 colon-separated hex octets (`AA:BB:...`); returns `nil` otherwise.
    public static func normalizeCertFingerprintSha256(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }

        if trimmed.count == 64 {
            guard isAsciiHex(trimmed) else { return nil }
            return trimmed.uppercased()
        }
        // 32 colon-separated 2-hex octets -> 32*2 + 31 = 95 chars
        if trimmed.count == 95 {
            let parts = trimmed.split(separator: ":", omittingEmptySubsequences: false)
            guard parts.count == 32,
                  parts.allSatisfy({ $0.count == 2 && isAsciiHex(String($0)) })
            else {
                return nil
            }
            return parts.joined().uppercased()
        }
        return nil
    }

    /// True when `ip` is a strict IPv4 address in RFC 6598 Tailscale CGNAT space (`100.64.0.0/10`).
    public static func isTailscaleCgnatIpv4(_ ip: String) -> Bool {
        guard let octets = parseIpv4Octets(ip.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return false
        }
        return octets[0] == 100 && octets[1] >= 64 && octets[1] <= 127
    }

    /// True when `host` is a syntactically valid Tailscale MagicDNS hostname (`*.ts.net`).
    public static func isTailscaleMagicDns(_ host: String) -> Bool {
        var clean = host.trimmingCharacters(in: .whitespacesAndNewlines)
        if clean.hasSuffix(".") { clean.removeLast() }
        guard !clean.isEmpty, clean.count <= 253 else { return false }
        let lower = clean.lowercased()
        let labels = lower.split(separator: ".", omittingEmptySubsequences: false)
        // Must have at least 3 labels: `<host>.<...>.ts.net`
        guard labels.count >= 3,
              labels[labels.count - 2] == "ts",
              labels[labels.count - 1] == "net"
        else {
            return false
        }
        for label in labels.dropLast(2) {
            guard isValidDnsLabel(label) else { return false }
        }
        return true
    }

    /// True when `ip` is an RFC 1918 private IPv4 address (`10/8`, `172.16/12`, `192.168/16`).
    public static func isRfc1918Ipv4(_ ip: String) -> Bool {
        guard let octets = parseIpv4Octets(ip.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return false
        }
        return octets[0] == 10
            || (octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31)
            || (octets[0] == 192 && octets[1] == 168)
    }

    /// True when `ip` is in link-local `169.254.0.0/16` (always forbidden on Private Mesh).
    public static func isLinkLocalIpv4(_ ip: String) -> Bool {
        guard let octets = parseIpv4Octets(ip.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return false
        }
        return octets[0] == 169 && octets[1] == 254
    }

    /// True when `ip` is an IPv4 loopback address (`127.0.0.0/8`).
    public static func isLoopbackIpv4(_ ip: String) -> Bool {
        guard let octets = parseIpv4Octets(ip.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return false
        }
        return octets[0] == 127
    }

    /// True when `host` is the IPv6 loopback address (`::1`, with or without brackets).
    /// Non-loopback IPv6 (including ULA) is rejected to stay strictly aligned with
    /// desktop `src/core/tailscaleMesh.ts` and `Station.isAllowedClient`.
    public static func isLoopbackIpv6(_ rawHost: String) -> Bool {
        let stripped = stripBrackets(rawHost.trimmingCharacters(in: .whitespacesAndNewlines)).lowercased()
        guard let groups = parseIpv6Groups(stripped) else { return false }
        for idx in 0 ..< 7 where groups[idx] != 0 {
            return false
        }
        return groups[7] == 1
    }

    /// True when `ip` is an allowed WireGuard private/tunnel/loopback IP matching
    /// `isWireGuardPrivateIp` in desktop `src/core/tailscaleMesh.ts`.
    public static func isWireGuardPrivateIp(_ ip: String) -> Bool {
        let clean = stripBrackets(ip.trimmingCharacters(in: .whitespacesAndNewlines))
        if isLinkLocalIpv4(clean) { return false }
        return isRfc1918Ipv4(clean)
            || isTailscaleCgnatIpv4(clean)
            || isLoopbackIpv4(clean)
            || isLoopbackIpv6(clean)
    }

    /// True when `token` is a valid short-lived one-time pairing code (6...64 URL-safe ASCII chars)
    /// and NOT a long-lived `astra_tok_*` or `Bearer*` token.
    public static func isValidOneTimePairingToken(_ rawToken: String) -> Bool {
        let token = rawToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard StationSecretShape.isURLSafe(token, length: 6 ... 64) else {
            return false
        }
        let lower = token.lowercased()
        if lower.hasPrefix("astra_tok_") { return false }
        if lower == "bearer" || lower.hasPrefix("bearer") { return false }
        return true
    }

    /// Validates a Private Mesh endpoint configuration (`addr`, `fp`, optional `mesh`, optional `token`).
    public static func validateEndpoint(
        addr rawAddr: String?,
        certFingerprintSha256 rawFp: String?,
        mesh rawMesh: String? = nil,
        token rawToken: String? = nil,
        requireToken: Bool = false
    ) -> Result<PrivateMeshTarget, PrivateMeshValidationError> {
        let trimmedAddr = (rawAddr ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedAddr.isEmpty, trimmedAddr.count <= 512 else {
            return .failure(
                PrivateMeshValidationError(
                    code: .invalidURL,
                    reason: "Enter a valid HTTPS Private Mesh Station address (e.g. https://100.x.y.z:47821)."
                )
            )
        }
        guard !trimmedAddr.contains(where: { $0.isWhitespace }) else {
            return .failure(
                PrivateMeshValidationError(
                    code: .invalidURL,
                    reason: "Station mesh address must not contain whitespace."
                )
            )
        }

        // Check scheme before URLComponents so http:// gets `.insecureScheme` cleanly.
        guard let schemeEnd = trimmedAddr.range(of: "://") else {
            return .failure(
                PrivateMeshValidationError(
                    code: .invalidURL,
                    reason: "Enter a valid HTTPS Private Mesh Station address (e.g. https://100.x.y.z:47821)."
                )
            )
        }
        let scheme = String(trimmedAddr[..<schemeEnd.lowerBound]).lowercased()
        guard scheme == "https" else {
            return .failure(
                PrivateMeshValidationError(
                    code: .insecureScheme,
                    reason: "Private mesh Station addresses must use https:// with TLS certificate pinning."
                )
            )
        }

        // Inspect raw remainder after "https://" to fail closed on forbidden URL parts & bad ports.
        let afterScheme = String(trimmedAddr[schemeEnd.upperBound...])
        if afterScheme.contains("?") || afterScheme.contains("#") {
            return .failure(
                PrivateMeshValidationError(
                    code: .forbiddenURLParts,
                    reason: "Station mesh address must contain only https://host:port with no credentials, path, or query."
                )
            )
        }
        let authority: String
        let pathPart: String
        if let slashIdx = afterScheme.firstIndex(of: "/") {
            authority = String(afterScheme[..<slashIdx])
            pathPart = String(afterScheme[slashIdx...])
        } else {
            authority = afterScheme
            pathPart = ""
        }
        if !pathPart.isEmpty && pathPart != "/" {
            return .failure(
                PrivateMeshValidationError(
                    code: .forbiddenURLParts,
                    reason: "Station mesh address must contain only https://host:port with no credentials, path, or query."
                )
            )
        }
        if authority.contains("@") {
            return .failure(
                PrivateMeshValidationError(
                    code: .forbiddenURLParts,
                    reason: "Station mesh address must contain only https://host:port with no credentials, path, or query."
                )
            )
        }

        // Parse host and optional explicit port from authority.
        let rawHost: String
        let port: Int
        if authority.hasPrefix("[") {
            guard let closeIdx = authority.firstIndex(of: "]") else {
                return .failure(
                    PrivateMeshValidationError(
                        code: .invalidURL,
                        reason: "Malformed IPv6 host in Private Mesh address."
                    )
                )
            }
            rawHost = String(authority[authority.index(after: authority.startIndex) ..< closeIdx])
            let remainder = String(authority[authority.index(after: closeIdx)...])
            if remainder.isEmpty {
                port = 443
            } else if remainder.hasPrefix(":") {
                let portStr = String(remainder.dropFirst())
                guard let parsedPort = parseStrictPort(portStr) else {
                    return .failure(
                        PrivateMeshValidationError(
                            code: .invalidPort,
                            reason: "Station mesh port must be between 1 and 65535."
                        )
                    )
                }
                port = parsedPort
            } else {
                return .failure(
                    PrivateMeshValidationError(
                        code: .invalidURL,
                        reason: "Malformed Private Mesh authority."
                    )
                )
            }
        } else {
            let colonCount = authority.filter { $0 == ":" }.count
            if colonCount > 1 {
                return .failure(
                    PrivateMeshValidationError(
                        code: .invalidURL,
                        reason: "IPv6 hosts must be enclosed in brackets."
                    )
                )
            } else if colonCount == 1, let colonIdx = authority.firstIndex(of: ":") {
                rawHost = String(authority[..<colonIdx])
                let portStr = String(authority[authority.index(after: colonIdx)...])
                guard let parsedPort = parseStrictPort(portStr) else {
                    return .failure(
                        PrivateMeshValidationError(
                            code: .invalidPort,
                            reason: "Station mesh port must be between 1 and 65535."
                        )
                    )
                }
                port = parsedPort
            } else {
                rawHost = authority
                port = 443
            }
        }

        var host = rawHost.lowercased()
        if host.hasSuffix(".") { host.removeLast() }
        guard !host.isEmpty else {
            return .failure(
                PrivateMeshValidationError(
                    code: .invalidURL,
                    reason: "Private mesh endpoint is missing a host."
                )
            )
        }

        // Explicitly reject link-local 169.254.0.0/16 (including cloud metadata 169.254.169.254).
        if isLinkLocalIpv4(host) {
            return .failure(
                PrivateMeshValidationError(
                    code: .disallowedHost,
                    reason: "Link-local 169.254.0.0/16 addresses are never permitted for Private Mesh."
                )
            )
        }

        let isCgnat = isTailscaleCgnatIpv4(host)
        let isMagicDns = isTailscaleMagicDns(host)
        let isWgPrivate = isWireGuardPrivateIp(host)
        let isTailscaleLoopback = host == "127.0.0.1" || isLoopbackIpv6(host)

        let requestedMesh: PrivateMeshKind?
        if let rawMesh, !rawMesh.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let loweredMesh = rawMesh.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            guard let parsed = PrivateMeshKind(rawValue: loweredMesh) else {
                return .failure(
                    PrivateMeshValidationError(
                        code: .invalidMeshKind,
                        reason: "Private mesh type must be \"tailscale\" or \"wireguard\"."
                    )
                )
            }
            requestedMesh = parsed
        } else {
            requestedMesh = nil
        }

        let resolvedMesh: PrivateMeshKind
        switch requestedMesh {
        case .tailscale:
            guard isCgnat || isMagicDns || isTailscaleLoopback else {
                return .failure(
                    PrivateMeshValidationError(
                        code: .disallowedHost,
                        reason: "Tailscale endpoints must use a 100.64.0.0/10 Tailscale IP, *.ts.net MagicDNS hostname, or loopback (arbitrary RFC1918 rejected)."
                    )
                )
            }
            resolvedMesh = .tailscale
        case .wireguard:
            guard isWgPrivate else {
                return .failure(
                    PrivateMeshValidationError(
                        code: .disallowedHost,
                        reason: "WireGuard endpoints must use a private tunnel IPv4 (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16, 100.64.0.0/10) or loopback."
                    )
                )
            }
            resolvedMesh = .wireguard
        case nil:
            if isCgnat || isMagicDns {
                resolvedMesh = .tailscale
            } else if isWgPrivate {
                resolvedMesh = .wireguard
            } else {
                return .failure(
                    PrivateMeshValidationError(
                        code: .disallowedHost,
                        reason: "Refused public or unrecognized endpoint. Use a Tailscale (100.64.0.0/10 or *.ts.net) or private WireGuard address."
                    )
                )
            }
        }

        // Zero raw-subnet trust: EVERY private mesh endpoint (including 100.64.0.0/10 and *.ts.net)
        // strictly requires a full 64-hex DER SHA-256 TLS certificate fingerprint.
        let trimmedFp = (rawFp ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedFp.isEmpty else {
            return .failure(
                PrivateMeshValidationError(
                    code: .missingCertFingerprint,
                    reason: "Private mesh endpoints (including 100.64.0.0/10 and *.ts.net) strictly require a 64-hex SHA-256 TLS certificate fingerprint; raw-subnet trust is never allowed."
                )
            )
        }
        guard let normalizedFp = normalizeCertFingerprintSha256(trimmedFp) else {
            return .failure(
                PrivateMeshValidationError(
                    code: .invalidCertFingerprint,
                    reason: "Certificate fingerprint must be a full 64-character SHA-256 hex digest (pre-transmit TLS pin)."
                )
            )
        }

        let trimmedToken = (rawToken ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let validatedToken: String?
        if requireToken || !trimmedToken.isEmpty {
            guard isValidOneTimePairingToken(trimmedToken) else {
                return .failure(
                    PrivateMeshValidationError(
                        code: .invalidToken,
                        reason: "Pairing token must be a short-lived one-time pairing code (long-lived astra_tok_* or Bearer tokens rejected)."
                    )
                )
            }
            validatedToken = trimmedToken
        } else {
            validatedToken = nil
        }

        let canonicalHost = isLoopbackIpv6(host) ? "::1" : host
        let hostPart = canonicalHost.contains(":") ? "[\(canonicalHost)]" : canonicalHost
        let normalizedAddr = "https://\(hostPart):\(port)"

        return .success(
            PrivateMeshTarget(
                normalizedAddr: normalizedAddr,
                host: canonicalHost,
                port: port,
                certFingerprintSha256: normalizedFp,
                mesh: resolvedMesh,
                token: validatedToken,
                isMagicDns: isMagicDns
            )
        )
    }

    /// Strict fail-closed parser & validator for `astranavi://pair-mesh?addr=...&fp=...&token=...&mesh=...`.
    public static func parsePairMeshDeepLink(_ rawURI: String) -> Result<PrivateMeshTarget, PrivateMeshValidationError> {
        let trimmed = rawURI.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= 2048 else {
            return .failure(PrivateMeshValidationError(code: .invalidURL, reason: "Malformed mesh pairing URI."))
        }
        // Fail closed on fragments (even an empty trailing `#`).
        if trimmed.contains("#") {
            return .failure(
                PrivateMeshValidationError(
                    code: .forbiddenURLParts,
                    reason: "Mesh pairing URI must not include credentials, port, path, or fragment."
                )
            )
        }

        guard let schemeRange = trimmed.range(of: "://") else {
            return .failure(PrivateMeshValidationError(code: .invalidURL, reason: "Malformed mesh pairing URI."))
        }
        let scheme = String(trimmed[..<schemeRange.lowerBound]).lowercased()
        let afterScheme = String(trimmed[schemeRange.upperBound...])
        let authorityAndPath: String
        if let qIdx = afterScheme.firstIndex(of: "?") {
            authorityAndPath = String(afterScheme[..<qIdx])
        } else {
            authorityAndPath = afterScheme
        }

        let authority: String
        let pathPart: String
        if let slashIdx = authorityAndPath.firstIndex(of: "/") {
            authority = String(authorityAndPath[..<slashIdx])
            pathPart = String(authorityAndPath[slashIdx...])
        } else {
            authority = authorityAndPath
            pathPart = ""
        }

        guard scheme == "astranavi" else {
            return .failure(
                PrivateMeshValidationError(
                    code: .invalidURL,
                    reason: "Unsupported mesh pairing scheme \"\(scheme):\"."
                )
            )
        }
        if authority.contains("@") || authority.contains(":") {
            return .failure(
                PrivateMeshValidationError(
                    code: .forbiddenURLParts,
                    reason: "Mesh pairing URI must not include credentials, port, path, or fragment."
                )
            )
        }
        guard authority.lowercased() == "pair-mesh" else {
            return .failure(
                PrivateMeshValidationError(
                    code: .invalidURL,
                    reason: "Unsupported mesh pairing host \"\(authority)\"."
                )
            )
        }
        if !pathPart.isEmpty && pathPart != "/" {
            return .failure(
                PrivateMeshValidationError(
                    code: .forbiddenURLParts,
                    reason: "Mesh pairing URI must not include credentials, port, path, or fragment."
                )
            )
        }

        guard let components = URLComponents(string: trimmed) else {
            return .failure(PrivateMeshValidationError(code: .invalidURL, reason: "Malformed mesh pairing URI."))
        }
        let queryItems = components.queryItems ?? []
        var params: [String: String] = [:]
        for item in queryItems {
            if params[item.name] == nil {
                params[item.name] = item.value ?? ""
            }
        }

        let rawMesh = (params["mesh"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard rawMesh == "tailscale" || rawMesh == "wireguard" else {
            return .failure(
                PrivateMeshValidationError(
                    code: .invalidMeshKind,
                    reason: "Mesh pairing URI must specify mesh=\"tailscale\" or mesh=\"wireguard\"."
                )
            )
        }

        return validateEndpoint(
            addr: params["addr"],
            certFingerprintSha256: params["fp"],
            mesh: rawMesh,
            token: params["token"],
            requireToken: true
        )
    }

    /// Convenience `URL` overload for SwiftUI `.onOpenURL`.
    public static func parsePairMeshDeepLink(_ url: URL) -> Result<PrivateMeshTarget, PrivateMeshValidationError> {
        parsePairMeshDeepLink(url.absoluteString)
    }

    // MARK: - Strict ASCII Parsers

    private static func isAsciiHex(_ text: String) -> Bool {
        guard !text.isEmpty else { return false }
        return text.utf8.allSatisfy { b in
            (b >= 0x30 && b <= 0x39)
                || (b >= 0x41 && b <= 0x46)
                || (b >= 0x61 && b <= 0x66)
        }
    }

    private static func isValidDnsLabel(_ label: Substring) -> Bool {
        let bytes = Array(label.utf8)
        guard !bytes.isEmpty, bytes.count <= 63 else { return false }
        guard let first = bytes.first, let last = bytes.last else { return false }
        let isAlnum: (UInt8) -> Bool = { b in
            (b >= 0x30 && b <= 0x39) || (b >= 0x61 && b <= 0x7A)
        }
        guard isAlnum(first), isAlnum(last) else { return false }
        return bytes.allSatisfy { b in isAlnum(b) || b == 0x2D }
    }

    private static func parseIpv4Octets(_ host: String) -> [Int]? {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        guard parts.count == 4 else { return nil }
        var out: [Int] = []
        out.reserveCapacity(4)
        for part in parts {
            guard !part.isEmpty, part.count <= 3 else { return nil }
            if part.count > 1, part.first == "0" { return nil }
            guard part.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }),
                  let val = Int(part),
                  (0 ... 255).contains(val)
            else {
                return nil
            }
            out.append(val)
        }
        return out
    }

    private static func parseStrictPort(_ raw: String) -> Int? {
        guard !raw.isEmpty, raw.count <= 5 else { return nil }
        guard raw.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }),
              let port = Int(raw),
              (1 ... 65535).contains(port)
        else {
            return nil
        }
        return port
    }

    private static func stripBrackets(_ host: String) -> String {
        if host.hasPrefix("["), host.hasSuffix("]"), host.count > 2 {
            return String(host.dropFirst().dropLast())
        }
        return host
    }

    private static func parseIpv6Groups(_ addr: String) -> [Int]? {
        guard !addr.isEmpty, !addr.contains("%"), !addr.contains(".") else { return nil }
        guard addr.utf8.allSatisfy({ b in
            (b >= 0x30 && b <= 0x39)
                || (b >= 0x61 && b <= 0x66)
                || b == 0x3A
        }) else {
            return nil
        }

        let leftParts: [Substring]
        let rightParts: [Substring]
        if let firstRange = addr.range(of: "::") {
            // Reject multiple "::" compressions.
            if addr[firstRange.upperBound...].range(of: "::") != nil {
                return nil
            }
            let left = addr[..<firstRange.lowerBound]
            let right = addr[firstRange.upperBound...]
            leftParts = left.isEmpty ? [] : left.split(separator: ":", omittingEmptySubsequences: false)
            rightParts = right.isEmpty ? [] : right.split(separator: ":", omittingEmptySubsequences: false)
            guard leftParts.count + rightParts.count < 8 else { return nil }
        } else {
            leftParts = addr.split(separator: ":", omittingEmptySubsequences: false)
            rightParts = []
            guard leftParts.count == 8 else { return nil }
        }

        var groups = [Int](repeating: 0, count: 8)
        var idx = 0
        for part in leftParts {
            guard let v = parseHextet(part) else { return nil }
            groups[idx] = v
            idx += 1
        }
        idx += 8 - leftParts.count - rightParts.count
        for part in rightParts {
            guard let v = parseHextet(part) else { return nil }
            groups[idx] = v
            idx += 1
        }
        return groups
    }

    private static func parseHextet(_ part: Substring) -> Int? {
        guard !part.isEmpty, part.count <= 4 else { return nil }
        guard let v = Int(part, radix: 16), (0 ... 0xFFFF).contains(v) else { return nil }
        return v
    }
}
