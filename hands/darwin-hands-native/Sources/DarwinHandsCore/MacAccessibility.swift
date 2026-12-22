import Foundation
#if os(macOS)
import ApplicationServices
import CoreGraphics
#endif

// ---------- Structured Codable + Sendable Payloads (Exact src/core/hands.ts + DesktopLayout Contract) ----------

public struct AxControlRect: Codable, Sendable, Equatable {
    public let x: Int
    public let y: Int
    public let width: Int
    public let height: Int

    public init(x: Int, y: Int, width: Int, height: Int) {
        self.x = x
        self.y = y
        self.width = width
        self.height = height
    }
}

public struct AxControlEntry: Codable, Sendable, Equatable {
    public let n: Int
    public let kind: String
    public let name: String
    public let value: String?
    public let on: Bool?
    public let selected: Bool?
    public let greyed: Bool?
    public let focused: Bool?
    public let hidden: Bool?
    public let rect: AxControlRect?
    public let axRole: String?
    public let axPath: [Int]?

    public init(
        n: Int,
        kind: String,
        name: String,
        value: String? = nil,
        on: Bool? = nil,
        selected: Bool? = nil,
        greyed: Bool? = nil,
        focused: Bool? = nil,
        hidden: Bool? = nil,
        rect: AxControlRect? = nil,
        axRole: String? = nil,
        axPath: [Int]? = nil
    ) {
        self.n = n
        self.kind = kind
        self.name = name
        self.value = value
        self.on = on
        self.selected = selected
        self.greyed = greyed
        self.focused = focused
        self.hidden = hidden
        self.rect = rect
        self.axRole = axRole
        self.axPath = axPath
    }
}

public struct AxControlsListPayload: Codable, Sendable, Equatable {
    public let window: String
    public let controls: [AxControlEntry]
    public let more: Int
    public let text: [String]
    public let redactedCount: Int

    public init(
        window: String,
        controls: [AxControlEntry],
        more: Int,
        text: [String],
        redactedCount: Int = 0
    ) {
        self.window = window
        self.controls = controls
        self.more = more
        self.text = text
        self.redactedCount = redactedCount
    }
}

public struct AxPressResult: Codable, Sendable, Equatable {
    public let kind: String
    public let name: String
    public let on: Bool?
    public let rehearsed: Bool?

    public init(kind: String, name: String, on: Bool? = nil, rehearsed: Bool? = nil) {
        self.kind = kind
        self.name = name
        self.on = on
        self.rehearsed = rehearsed
    }
}

public struct AxFillResult: Codable, Sendable, Equatable {
    public let field: String
    public let now: String
    public let rehearsed: Bool?

    public init(field: String, now: String, rehearsed: Bool? = nil) {
        self.field = field
        self.now = now
        self.rehearsed = rehearsed
    }
}

public struct MacLayoutWindow: Codable, Sendable, Equatable {
    public let id: String
    public let app: String
    public let title: String
    public let pid: Int
    public let bounds: AxControlRect
    public let focused: Bool
    public let active: Bool
    public let minimized: Bool
    public let fullScreen: Bool
    public let dialog: Bool
    public let order: Int
    public let x: Int
    public let y: Int
    public let width: Int
    public let height: Int

    public init(
        id: String,
        app: String,
        title: String,
        pid: Int,
        bounds: AxControlRect,
        focused: Bool,
        minimized: Bool = false,
        fullScreen: Bool = false,
        dialog: Bool = false,
        order: Int = 0
    ) {
        self.id = id
        self.app = app
        self.title = title
        self.pid = pid
        self.bounds = bounds
        self.focused = focused
        self.active = focused
        self.minimized = minimized
        self.fullScreen = fullScreen
        self.dialog = dialog
        self.order = order
        self.x = bounds.x
        self.y = bounds.y
        self.width = bounds.width
        self.height = bounds.height
    }
}

public struct MacLayoutPayload: Codable, Sendable, Equatable {
    public let width: Int
    public let height: Int
    public let originX: Int
    public let originY: Int
    public let windows: [MacLayoutWindow]
    public let titleRedacted: Bool
    public let source: String

    public init(
        width: Int,
        height: Int,
        originX: Int = 0,
        originY: Int = 0,
        windows: [MacLayoutWindow],
        titleRedacted: Bool,
        source: String = "cgwindowlist"
    ) {
        self.width = width
        self.height = height
        self.originX = originX
        self.originY = originY
        self.windows = windows
        self.titleRedacted = titleRedacted
        self.source = source
    }
}

public struct MacInputResult: Codable, Sendable, Equatable {
    public let ok: Bool
    public let x: Int?
    public let y: Int?
    public let rehearsed: Bool?

    public init(ok: Bool = true, x: Int? = nil, y: Int? = nil, rehearsed: Bool? = nil) {
        self.ok = ok
        self.x = x
        self.y = y
        self.rehearsed = rehearsed
    }
}

public struct MacKeyStrokeSpec: Sendable, Equatable {
    public let keyCode: UInt16
    public let unicodeScalar: String?
    public let command: Bool
    public let control: Bool
    public let option: Bool
    public let shift: Bool
    public let repeatCount: Int

    public init(
        keyCode: UInt16,
        unicodeScalar: String? = nil,
        command: Bool = false,
        control: Bool = false,
        option: Bool = false,
        shift: Bool = false,
        repeatCount: Int = 1
    ) {
        self.keyCode = keyCode
        self.unicodeScalar = unicodeScalar
        self.command = command
        self.control = control
        self.option = option
        self.shift = shift
        self.repeatCount = repeatCount
    }
}

public enum MacAccessibilityError: Error, Sendable, Equatable, CustomStringConvertible {
    case unsupportedPlatform
    case accessibilityNotTrusted
    case invalidParameter(String)
    case controlNotFound(String)
    case ambiguousControl(String)
    case refusedSecureControl(String)
    case refusedDisabledOrReadOnly(String)
    case actionFailed(String)

    public var description: String {
        switch self {
        case .unsupportedPlatform:
            return "macOS accessibility and CGEvent APIs are only available on macOS."
        case .accessibilityNotTrusted:
            return "macOS Accessibility permission (AXIsProcessTrusted) is not granted."
        case .invalidParameter(let msg):
            return msg
        case .controlNotFound(let msg):
            return msg
        case .ambiguousControl(let msg):
            return msg
        case .refusedSecureControl(let msg):
            return msg
        case .refusedDisabledOrReadOnly(let msg):
            return msg
        case .actionFailed(let msg):
            return msg
        }
    }
}

// ---------- Cross-Platform Testable AX Node Abstraction ----------

public struct AxRawWindowEntry: Sendable, Equatable {
    public let layer: Int
    public let ownerName: String
    public let pid: Int
    public let windowNumber: Int
    public let title: String
    public let bounds: AxControlRect
    public let alpha: Double

    public init(
        layer: Int,
        ownerName: String,
        pid: Int,
        windowNumber: Int,
        title: String,
        bounds: AxControlRect,
        alpha: Double = 1.0
    ) {
        self.layer = layer
        self.ownerName = ownerName
        self.pid = pid
        self.windowNumber = windowNumber
        self.title = title
        self.bounds = bounds
        self.alpha = alpha
    }
}

/// Callback-driven node provider enabling deterministic unit verification of DFS bounds
/// and fail-closed `AXSecureTextField` ordering without needing live macOS TCC access.
public struct AxNodeReader<Node> {
    public let role: (Node) -> String?
    public let subrole: (Node) -> String?
    public let title: (Node) -> String?
    public let description: (Node) -> String?
    public let value: (Node) -> String?
    public let enabled: (Node) -> Bool?
    public let focused: (Node) -> Bool?
    public let selected: (Node) -> Bool?
    public let hidden: (Node) -> Bool?
    public let rect: (Node) -> AxControlRect?
    public let children: (Node) -> [Node]

    public init(
        role: @escaping (Node) -> String?,
        subrole: @escaping (Node) -> String?,
        title: @escaping (Node) -> String?,
        description: @escaping (Node) -> String?,
        value: @escaping (Node) -> String?,
        enabled: @escaping (Node) -> Bool?,
        focused: @escaping (Node) -> Bool?,
        selected: @escaping (Node) -> Bool?,
        hidden: @escaping (Node) -> Bool?,
        rect: @escaping (Node) -> AxControlRect?,
        children: @escaping (Node) -> [Node]
    ) {
        self.role = role
        self.subrole = subrole
        self.title = title
        self.description = description
        self.value = value
        self.enabled = enabled
        self.focused = focused
        self.selected = selected
        self.hidden = hidden
        self.rect = rect
        self.children = children
    }
}

// ---------- Core Native macOS Accessibility + Window Layout + CGEvent Engine ----------

public enum MacAccessibility {
    public static let maxDepth: Int = 16
    public static let maxElements: Int = 200
    public static let maxVisited: Int = 2000
    public static let maxChildrenPerNode: Int = 256
    public static let maxValueChars: Int = 160

    public static let controlRoles: Set<String> = [
        "AXButton",
        "AXTextField",
        "AXTextArea",
        "AXComboBox",
        "AXSearchField",
        "AXCheckBox",
        "AXRadioButton",
        "AXPopUpButton",
        "AXMenuButton",
        "AXMenuItem",
        "AXLink",
        "AXSlider",
        "AXIncrementor",
        "AXTab",
        "AXSwitch",
        "AXDisclosureTriangle",
    ]

    public static let editableRoles: Set<String> = [
        "AXTextField",
        "AXTextArea",
        "AXComboBox",
        "AXSearchField",
    ]

    public static let toggleRoles: Set<String> = [
        "AXCheckBox",
        "AXRadioButton",
        "AXSwitch",
    ]

    /// Carbon virtual key code table for special keys and standard US-ANSI keys.
    public static let namedKeyCodes: [String: UInt16] = [
        "return": 36,
        "enter": 36,
        "tab": 48,
        "space": 49,
        "backspace": 51,
        "delete": 51,
        "forwarddelete": 117,
        "del": 117,
        "escape": 53,
        "esc": 53,
        "left": 123,
        "arrowleft": 123,
        "right": 124,
        "arrowright": 124,
        "down": 125,
        "arrowdown": 125,
        "up": 126,
        "arrowup": 126,
        "home": 115,
        "end": 119,
        "pageup": 116,
        "page_up": 116,
        "pagedown": 121,
        "page_down": 121,
        "f1": 122,
        "f2": 120,
        "f3": 99,
        "f4": 118,
        "f5": 96,
        "f6": 97,
        "f7": 98,
        "f8": 100,
        "f9": 101,
        "f10": 109,
        "f11": 103,
        "f12": 111,
        // Standard US-ANSI printable keys
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "equal": 24, "+": 24, "plus": 24, "9": 25,
        "7": 26, "-": 27, "minus": 27, "8": 28, "0": 29, "]": 30, "bracketright": 30, "o": 31, "u": 32, "[": 33, "bracketleft": 33,
        "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "apostrophe": 39, "k": 40, ";": 41, "semicolon": 41, "\\": 42, "backslash": 42,
        ",": 43, "comma": 43, "/": 44, "slash": 44, "n": 45, "m": 46, ".": 47, "period": 47, "dot": 47, "`": 50, "grave": 50,
    ]

    /// Detects sensitive control labels (passwords, API keys, secrets, OTPs, payment fields).
    public static func isSensitiveControlLabel(_ label: String) -> Bool {
        let lower = label.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lower.isEmpty { return false }
        let sensitiveTokens = [
            "password", "passphrase", "passcode", "pin code", "secret",
            "api key", "api-key", "private key", "access token", "auth token",
            "seed phrase", "recovery code", "credit card", "card number",
            "cvv", "cvc", "ssn", "one-time", "otp", "2fa", "two-factor", "totp",
        ]
        return sensitiveTokens.contains(where: { lower.contains($0) })
    }

    /// Maps an `AX*` role string to the canonical lowercase control kind expected by `src/core/hands.ts`.
    public static func axRoleToKind(_ role: String) -> String {
        if role.hasPrefix("AX") {
            return String(role.dropFirst(2)).lowercased()
        }
        return role.lowercased()
    }

    /// Pure Swift layout builder with mandatory private/credential title redaction.
    public static func buildLayoutFromWindowEntries(
        _ entries: [AxRawWindowEntry],
        desktopWidth: Int,
        desktopHeight: Int,
        desktopOriginX: Int = 0,
        desktopOriginY: Int = 0,
        source: String = "cgwindowlist"
    ) -> MacLayoutPayload {
        let safeW = max(1, desktopWidth)
        let safeH = max(1, desktopHeight)
        var windows: [MacLayoutWindow] = []
        var anyRedacted = false
        var order = 0

        for entry in entries {
            guard entry.layer == 0 else { continue }
            guard entry.alpha > 0.01 else { continue }
            let owner = entry.ownerName.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !owner.isEmpty else { continue }
            guard entry.bounds.width > 0, entry.bounds.height > 0 else { continue }

            let cleaned = redactPrivateWindowTitle(app: owner, title: entry.title)
            if cleaned.redacted {
                anyRedacted = true
            }
            let isFocused = (order == 0)
            let isFullScreen =
                entry.bounds.width >= safeW && entry.bounds.height >= safeH
            windows.append(
                MacLayoutWindow(
                    id: "\(entry.pid):\(entry.windowNumber)",
                    app: owner,
                    title: cleaned.title,
                    pid: entry.pid,
                    bounds: entry.bounds,
                    focused: isFocused,
                    minimized: false,
                    fullScreen: isFullScreen,
                    dialog: false,
                    order: order
                )
            )
            order += 1
            if windows.count >= 200 {
                break
            }
        }

        return MacLayoutPayload(
            width: safeW,
            height: safeH,
            originX: desktopOriginX,
            originY: desktopOriginY,
            windows: windows,
            titleRedacted: anyRedacted,
            source: source
        )
    }

    /// Bounded DFS traversal over any node provider with STRICT fail-closed `AXSecureTextField`
    /// ordering: checks `role` and `subrole` BEFORE ever reading `title`, `description`, or `value`.
    public static func traverseNodes<Node>(
        root: Node,
        windowTitle: String,
        words: String = "",
        reader: AxNodeReader<Node>,
        maxDepth: Int = MacAccessibility.maxDepth,
        maxElements: Int = MacAccessibility.maxElements,
        maxVisited: Int = MacAccessibility.maxVisited
    ) -> AxControlsListPayload {
        let depthCap = min(max(1, maxDepth), MacAccessibility.maxDepth)
        let elemCap = min(max(1, maxElements), MacAccessibility.maxElements)
        let visitCap = min(max(1, maxVisited), MacAccessibility.maxVisited)
        let needle = words.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        var stack: [(node: Node, path: [Int], depth: Int)] = [(root, [], 0)]
        var visited = 0
        var totalMatched = 0
        var redactedCount = 0
        var controls: [AxControlEntry] = []

        while let current = stack.popLast() {
            if visited >= visitCap { break }
            visited += 1

            let role = reader.role(current.node)
            let subrole = reader.subrole(current.node)

            // FAIL-CLOSED O-2 SECURITY INVARIANT:
            // Check AXSecureTextField / password subrole BEFORE reading AXTitle, AXDescription, or AXValue!
            if isSecureAxRole(role: role, subrole: subrole) {
                redactedCount += 1
                continue
            }
            // Fail-closed: if neither role nor subrole could be read, never read title/description/value.
            guard let resolvedRole = role, !resolvedRole.isEmpty else {
                continue
            }

            // Enqueue children within bounded depth (DFS in document order).
            if current.depth < depthCap && visited < visitCap {
                let kids = reader.children(current.node)
                let limit = min(kids.count, maxChildrenPerNode)
                if limit > 0 {
                    for idx in stride(from: limit - 1, through: 0, by: -1) {
                        var nextPath = current.path
                        nextPath.append(idx)
                        stack.append((kids[idx], nextPath, current.depth + 1))
                    }
                }
            }

            guard controlRoles.contains(resolvedRole) else { continue }

            let rawTitle = (reader.title(current.node) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawDesc = rawTitle.isEmpty
                ? (reader.description(current.node) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                : ""
            let rawName = rawTitle.isEmpty ? rawDesc : rawTitle
            if rawName.isEmpty { continue }

            // Sensitive-name fail-closed check BEFORE reading AXValue!
            if isSensitiveControlLabel(rawName) {
                redactedCount += 1
                continue
            }

            let displayName = String(rawName.prefix(120))
            if !needle.isEmpty && !displayName.lowercased().contains(needle) {
                continue
            }

            totalMatched += 1
            if controls.count < elemCap {
                let rawVal = reader.value(current.node)
                let clampedVal: String?
                if let rawVal, !rawVal.isEmpty {
                    clampedVal = rawVal.count > maxValueChars
                        ? String(rawVal.prefix(maxValueChars)) + "…"
                        : rawVal
                } else {
                    clampedVal = nil
                }

                let onVal: Bool?
                if toggleRoles.contains(resolvedRole) {
                    if let rawVal {
                        onVal = (rawVal == "1" || rawVal.lowercased() == "true")
                    } else {
                        onVal = false
                    }
                } else {
                    onVal = nil
                }

                let isEnabled = reader.enabled(current.node) ?? true
                let isFocused = reader.focused(current.node) ?? false
                let isSelected = reader.selected(current.node) ?? false
                let isHidden = reader.hidden(current.node) ?? false

                controls.append(
                    AxControlEntry(
                        n: controls.count + 1,
                        kind: axRoleToKind(resolvedRole),
                        name: displayName,
                        value: clampedVal,
                        on: onVal,
                        selected: isSelected ? true : nil,
                        greyed: !isEnabled ? true : nil,
                        focused: isFocused ? true : nil,
                        hidden: isHidden ? true : nil,
                        rect: reader.rect(current.node),
                        axRole: resolvedRole,
                        axPath: current.path.isEmpty ? nil : current.path
                    )
                )
            }
        }

        return AxControlsListPayload(
            window: String(windowTitle.prefix(160)),
            controls: controls,
            more: max(0, totalMatched - controls.count),
            text: [],
            redactedCount: redactedCount
        )
    }

    /// Validates and resolves a key combination into Carbon virtual key code + modifier flags.
    /// Rejects control characters, empty combos, unsupported modifiers, and unmapped multi-char keys.
    public static func resolveKeyStrokeSpec(
        keys: [String],
        times: Int = 1
    ) throws -> MacKeyStrokeSpec {
        guard !keys.isEmpty, keys.count <= 6 else {
            throw MacAccessibilityError.invalidParameter("Keys array must contain 1..6 valid key tokens.")
        }
        var cmd = false
        var ctrl = false
        var opt = false
        var shift = false

        if keys.count > 1 {
            for modRaw in keys.dropLast() {
                let lower = modRaw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                switch lower {
                case "cmd", "command", "super", "meta":
                    cmd = true
                case "ctrl", "control":
                    ctrl = true
                case "alt", "option":
                    opt = true
                case "shift":
                    shift = true
                default:
                    throw MacAccessibilityError.invalidParameter("Unsupported macOS key modifier \"\(modRaw)\".")
                }
            }
        }

        let mainRaw = keys.last ?? ""
        guard !mainRaw.isEmpty else {
            throw MacAccessibilityError.invalidParameter("Key combination is missing a main key.")
        }
        for scalar in mainRaw.unicodeScalars {
            if scalar.value < 0x20 || scalar.value == 0x7F {
                throw MacAccessibilityError.invalidParameter(
                    "Control characters are forbidden in macOS keystrokes; use named keys like \"enter\" or \"tab\"."
                )
            }
        }

        let repeatCount = min(max(1, times), 20)
        let lowered = mainRaw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if let mapped = namedKeyCodes[lowered] {
            let isPlusKey = lowered == "+" || lowered == "plus"
            let needsShift = isPlusKey || (mainRaw.count == 1
                && mainRaw.unicodeScalars.first.map({ CharacterSet.uppercaseLetters.contains($0) }) == true)
            return MacKeyStrokeSpec(
                keyCode: mapped,
                unicodeScalar: nil,
                command: cmd,
                control: ctrl,
                option: opt,
                shift: shift || needsShift,
                repeatCount: repeatCount
            )
        }

        guard mainRaw.count == 1 else {
            throw MacAccessibilityError.invalidParameter("Unsupported macOS key name \"\(mainRaw)\".")
        }
        return MacKeyStrokeSpec(
            keyCode: 0,
            unicodeScalar: mainRaw,
            command: cmd,
            control: ctrl,
            option: opt,
            shift: shift,
            repeatCount: repeatCount
        )
    }

    /// Clamps and resolves pointer coordinates (normalized `[0..1]` or DIP screen coordinates)
    /// into safe desktop bounds.
    public static func clampPointerPoint(
        x: Double,
        y: Double,
        normalized: Bool,
        originX: Double,
        originY: Double,
        width: Double,
        height: Double
    ) throws -> (x: Int, y: Int) {
        guard x.isFinite, y.isFinite else {
            throw MacAccessibilityError.invalidParameter("Pointer coordinates must be finite numbers.")
        }
        let safeW = (width.isFinite && width > 0) ? width : 1728.0
        let safeH = (height.isFinite && height > 0) ? height : 1117.0
        let safeOx = originX.isFinite ? originX : 0.0
        let safeOy = originY.isFinite ? originY : 0.0

        let rawX: Double
        let rawY: Double
        if normalized {
            let nx = min(max(x, 0.0), 1.0)
            let ny = min(max(y, 0.0), 1.0)
            rawX = safeOx + nx * safeW
            rawY = safeOy + ny * safeH
        } else {
            rawX = min(max(x, safeOx), safeOx + safeW)
            rawY = min(max(y, safeOy), safeOy + safeH)
        }
        return (Int(rawX.rounded()), Int(rawY.rounded()))
    }

    // ---------- Live macOS CoreGraphics + AXUIElement Implementations ----------

    public static func queryLayout() -> MacLayoutPayload {
        #if os(macOS)
        let desktopBounds = combinedDisplayBounds()
        var rawEntries: [AxRawWindowEntry] = []

        if let rawList = CGWindowListCopyWindowInfo(
            [.optionOnScreenOnly, .excludeDesktopElements],
            kCGNullWindowID
        ) as? [[String: Any]] {
            rawEntries.reserveCapacity(rawList.count)
            for entry in rawList {
                let layer = (entry[kCGWindowLayer as String] as? NSNumber)?.intValue ?? -1
                if layer != 0 { continue }
                let owner = (entry[kCGWindowOwnerName as String] as? String) ?? ""
                if owner.isEmpty { continue }
                let pid = (entry[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
                let winNum = (entry[kCGWindowNumber as String] as? NSNumber)?.intValue ?? 0
                let rawTitle = (entry[kCGWindowName as String] as? String) ?? ""
                let alpha = (entry[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0

                guard let boundsDict = entry[kCGWindowBounds as String] as? [String: Any] else {
                    continue
                }
                let bx = (boundsDict["X"] as? NSNumber)?.doubleValue ?? 0.0
                let by = (boundsDict["Y"] as? NSNumber)?.doubleValue ?? 0.0
                let bw = (boundsDict["Width"] as? NSNumber)?.doubleValue ?? 0.0
                let bh = (boundsDict["Height"] as? NSNumber)?.doubleValue ?? 0.0
                guard bw > 0, bh > 0 else { continue }

                rawEntries.append(
                    AxRawWindowEntry(
                        layer: layer,
                        ownerName: owner,
                        pid: pid,
                        windowNumber: winNum,
                        title: rawTitle,
                        bounds: AxControlRect(
                            x: Int(bx.rounded()),
                            y: Int(by.rounded()),
                            width: Int(bw.rounded()),
                            height: Int(bh.rounded())
                        ),
                        alpha: alpha
                    )
                )
            }
        }

        return buildLayoutFromWindowEntries(
            rawEntries,
            desktopWidth: Int(desktopBounds.size.width.rounded()),
            desktopHeight: Int(desktopBounds.size.height.rounded()),
            desktopOriginX: Int(desktopBounds.origin.x.rounded()),
            desktopOriginY: Int(desktopBounds.origin.y.rounded()),
            source: "cgwindowlist"
        )
        #else
        return MacLayoutPayload(
            width: 1728,
            height: 1117,
            windows: [],
            titleRedacted: false,
            source: "unavailable"
        )
        #endif
    }

    public static func queryControls(
        pid: Int,
        title: String,
        words: String = ""
    ) throws -> AxControlsListPayload {
        guard pid > 0, pid <= Int(Int32.max) else {
            throw MacAccessibilityError.invalidParameter("Invalid target PID for controls query.")
        }
        #if os(macOS)
        guard AXIsProcessTrusted() else {
            throw MacAccessibilityError.accessibilityNotTrusted
        }
        guard let targetWin = findTargetWindow(pid: pid_t(pid), title: title) else {
            return AxControlsListPayload(window: title, controls: [], more: 0, text: [], redactedCount: 0)
        }
        let winTitle = copyAxString(targetWin, kAXTitleAttribute) ?? title
        return traverseNodes(
            root: targetWin,
            windowTitle: winTitle,
            words: words,
            reader: liveAxNodeReader()
        )
        #else
        throw MacAccessibilityError.unsupportedPlatform
        #endif
    }

    public static func pressControl(
        pid: Int,
        title: String,
        name: String?,
        which: Int?,
        axPath: [Int]?,
        expectedRole: String?,
        rehearse: Bool = false
    ) throws -> AxPressResult {
        guard pid > 0, pid <= Int(Int32.max) else {
            throw MacAccessibilityError.invalidParameter("Invalid target PID for press.")
        }
        #if os(macOS)
        guard AXIsProcessTrusted() else {
            throw MacAccessibilityError.accessibilityNotTrusted
        }
        guard let targetWin = findTargetWindow(pid: pid_t(pid), title: title) else {
            throw MacAccessibilityError.controlNotFound("Target macOS window not found.")
        }

        let resolved = try resolveLiveTargetElement(
            window: targetWin,
            name: name,
            which: which,
            axPath: axPath,
            expectedRole: expectedRole
        )

        // FAIL-CLOSED re-verification immediately before pressing:
        // Check role & subrole BEFORE reading title/description/value!
        let liveRole = copyAxString(resolved.element, kAXRoleAttribute)
        let liveSubrole = copyAxString(resolved.element, kAXSubroleAttribute)
        if isSecureAxRole(role: liveRole, subrole: liveSubrole) {
            throw MacAccessibilityError.refusedSecureControl("Refused AXSecureTextField control.")
        }
        guard let roleStr = liveRole, !roleStr.isEmpty else {
            throw MacAccessibilityError.refusedSecureControl("Refused control with unreadable AXRole.")
        }
        let liveName = copyAxControlName(resolved.element) ?? resolved.name
        if isSensitiveControlLabel(liveName) {
            throw MacAccessibilityError.refusedSecureControl("Refused sensitive/password control.")
        }
        let isEnabled = copyAxBool(resolved.element, kAXEnabledAttribute) ?? true
        if !isEnabled {
            throw MacAccessibilityError.refusedDisabledOrReadOnly(
                "Refused to press disabled macOS control \"\(liveName)\"."
            )
        }

        let kind = axRoleToKind(roleStr)
        if rehearse {
            return AxPressResult(kind: kind, name: liveName, on: nil, rehearsed: true)
        }

        let err = AXUIElementPerformAction(resolved.element, kAXPressAction as CFString)
        guard err == .success else {
            throw MacAccessibilityError.actionFailed(
                "AXUIElementPerformAction(AXPress) failed for \"\(liveName)\" (AXError \(err.rawValue))."
            )
        }

        let afterOn: Bool?
        if toggleRoles.contains(roleStr) {
            if let v = copyAxValueString(resolved.element) {
                afterOn = (v == "1" || v.lowercased() == "true")
            } else {
                afterOn = nil
            }
        } else {
            afterOn = nil
        }

        return AxPressResult(kind: kind, name: liveName, on: afterOn, rehearsed: false)
        #else
        throw MacAccessibilityError.unsupportedPlatform
        #endif
    }

    public static func fillControl(
        pid: Int,
        title: String,
        name: String?,
        which: Int?,
        axPath: [Int]?,
        expectedRole: String?,
        text: String,
        rehearse: Bool = false
    ) throws -> AxFillResult {
        guard pid > 0, pid <= Int(Int32.max) else {
            throw MacAccessibilityError.invalidParameter("Invalid target PID for fill.")
        }
        #if os(macOS)
        guard AXIsProcessTrusted() else {
            throw MacAccessibilityError.accessibilityNotTrusted
        }
        guard let targetWin = findTargetWindow(pid: pid_t(pid), title: title) else {
            throw MacAccessibilityError.controlNotFound("Target macOS window not found.")
        }

        let resolved = try resolveLiveTargetElement(
            window: targetWin,
            name: name,
            which: which,
            axPath: axPath,
            expectedRole: expectedRole
        )

        // FAIL-CLOSED re-verification BEFORE reading title/description or setting AXValue!
        let liveRole = copyAxString(resolved.element, kAXRoleAttribute)
        let liveSubrole = copyAxString(resolved.element, kAXSubroleAttribute)
        if isSecureAxRole(role: liveRole, subrole: liveSubrole) {
            throw MacAccessibilityError.refusedSecureControl("Refused AXSecureTextField control.")
        }
        guard let roleStr = liveRole, !roleStr.isEmpty else {
            throw MacAccessibilityError.refusedSecureControl("Refused control with unreadable AXRole.")
        }
        guard editableRoles.contains(roleStr) else {
            throw MacAccessibilityError.refusedDisabledOrReadOnly(
                "Refused fill on non-editable macOS AXUIElement role: \(roleStr)."
            )
        }
        let liveName = copyAxControlName(resolved.element) ?? resolved.name
        if isSensitiveControlLabel(liveName) {
            throw MacAccessibilityError.refusedSecureControl("Refused sensitive/password field.")
        }
        let isEnabled = copyAxBool(resolved.element, kAXEnabledAttribute) ?? true
        if !isEnabled {
            throw MacAccessibilityError.refusedDisabledOrReadOnly(
                "Refused to fill disabled macOS field \"\(liveName)\"."
            )
        }
        var settable: DarwinBoolean = false
        let settableErr = AXUIElementIsAttributeSettable(
            resolved.element,
            kAXValueAttribute as CFString,
            &settable
        )
        guard settableErr == .success, settable.boolValue else {
            throw MacAccessibilityError.refusedDisabledOrReadOnly(
                "Refused to fill read-only macOS field \"\(liveName)\"."
            )
        }

        if rehearse {
            return AxFillResult(field: liveName, now: text, rehearsed: true)
        }

        let cfTrue: CFTypeRef = NSNumber(value: true)
        _ = AXUIElementSetAttributeValue(
            resolved.element,
            kAXFocusedAttribute as CFString,
            cfTrue
        )
        let cfText: CFString = text as CFString
        let setErr = AXUIElementSetAttributeValue(
            resolved.element,
            kAXValueAttribute as CFString,
            cfText
        )
        guard setErr == .success else {
            throw MacAccessibilityError.actionFailed(
                "AXUIElementSetAttributeValue(AXValue) failed for \"\(liveName)\" (AXError \(setErr.rawValue))."
            )
        }

        return AxFillResult(field: liveName, now: text, rehearsed: false)
        #else
        throw MacAccessibilityError.unsupportedPlatform
        #endif
    }

    public static func injectPointer(
        x: Double,
        y: Double,
        normalized: Bool,
        button: String?,
        clicks: Int,
        rehearse: Bool = false
    ) throws -> MacInputResult {
        let clampedClicks = min(max(0, clicks), 3)
        if let btn = button, !btn.isEmpty {
            guard btn == "left" || btn == "right" || btn == "middle" else {
                throw MacAccessibilityError.invalidParameter("Unsupported pointer button \"\(btn)\".")
            }
        }
        #if os(macOS)
        let desktopBounds = combinedDisplayBounds()
        let target = try clampPointerPoint(
            x: x,
            y: y,
            normalized: normalized,
            originX: Double(desktopBounds.origin.x),
            originY: Double(desktopBounds.origin.y),
            width: Double(desktopBounds.size.width),
            height: Double(desktopBounds.size.height)
        )
        if rehearse {
            return MacInputResult(ok: true, x: target.x, y: target.y, rehearsed: true)
        }
        let point = CGPoint(x: Double(target.x), y: Double(target.y))
        guard let moveEv = CGEvent(
            mouseEventSource: nil,
            mouseType: .mouseMoved,
            mouseCursorPosition: point,
            mouseButton: .left
        ) else {
            throw MacAccessibilityError.actionFailed("Failed to create CGEvent mouseMoved.")
        }
        try MacZeroCopySubstrate.shared.assertHidAllowed()
        moveEv.setIntegerValueField(.eventSourceUserData, value: MacZeroCopySubstrate.astraMagicTag)
        moveEv.post(tap: .cghidEventTap)

        if let btn = button, !btn.isEmpty, clampedClicks > 0 {
            let downType: CGEventType
            let upType: CGEventType
            let cgBtn: CGMouseButton
            switch btn {
            case "right":
                downType = .rightMouseDown
                upType = .rightMouseUp
                cgBtn = .right
            case "middle":
                downType = .otherMouseDown
                upType = .otherMouseUp
                cgBtn = .center
            default:
                downType = .leftMouseDown
                upType = .leftMouseUp
                cgBtn = .left
            }
            for clickIdx in 1...clampedClicks {
                guard let downEv = CGEvent(
                    mouseEventSource: nil,
                    mouseType: downType,
                    mouseCursorPosition: point,
                    mouseButton: cgBtn
                ), let upEv = CGEvent(
                    mouseEventSource: nil,
                    mouseType: upType,
                    mouseCursorPosition: point,
                    mouseButton: cgBtn
                ) else {
                    throw MacAccessibilityError.actionFailed("Failed to create CGEvent mouse click.")
                }
                try MacZeroCopySubstrate.shared.assertHidAllowed()
                downEv.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                downEv.setIntegerValueField(.eventSourceUserData, value: MacZeroCopySubstrate.astraMagicTag)
                upEv.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                upEv.setIntegerValueField(.eventSourceUserData, value: MacZeroCopySubstrate.astraMagicTag)
                downEv.post(tap: .cghidEventTap)
                upEv.post(tap: .cghidEventTap)
            }
        }
        return MacInputResult(ok: true, x: target.x, y: target.y, rehearsed: false)
        #else
        let target = try clampPointerPoint(
            x: x,
            y: y,
            normalized: normalized,
            originX: 0,
            originY: 0,
            width: 1728,
            height: 1117
        )
        if rehearse {
            return MacInputResult(ok: true, x: target.x, y: target.y, rehearsed: true)
        }
        throw MacAccessibilityError.unsupportedPlatform
        #endif
    }

    public static func injectKeys(
        keys: [String],
        times: Int = 1,
        rehearse: Bool = false
    ) throws -> MacInputResult {
        let spec = try resolveKeyStrokeSpec(keys: keys, times: times)
        if rehearse {
            return MacInputResult(ok: true, rehearsed: true)
        }
        #if os(macOS)
        var flags: CGEventFlags = []
        if spec.command { flags.insert(.maskCommand) }
        if spec.control { flags.insert(.maskControl) }
        if spec.option { flags.insert(.maskAlternate) }
        if spec.shift { flags.insert(.maskShift) }

        for _ in 0..<spec.repeatCount {
            guard let keyDown = CGEvent(
                keyboardEventSource: nil,
                virtualKey: CGKeyCode(spec.keyCode),
                keyDown: true
            ), let keyUp = CGEvent(
                keyboardEventSource: nil,
                virtualKey: CGKeyCode(spec.keyCode),
                keyDown: false
            ) else {
                throw MacAccessibilityError.actionFailed("Failed to create CGEvent keyboard event.")
            }
            if let scalar = spec.unicodeScalar {
                let utf16 = Array(scalar.utf16)
                utf16.withUnsafeBufferPointer { buf in
                    keyDown.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                    keyUp.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                }
            }
            try MacZeroCopySubstrate.shared.assertHidAllowed()
            keyDown.flags = flags
            keyUp.flags = flags
            keyDown.setIntegerValueField(.eventSourceUserData, value: MacZeroCopySubstrate.astraMagicTag)
            keyUp.setIntegerValueField(.eventSourceUserData, value: MacZeroCopySubstrate.astraMagicTag)
            keyDown.post(tap: .cghidEventTap)
            keyUp.post(tap: .cghidEventTap)
        }
        return MacInputResult(ok: true, rehearsed: false)
        #else
        throw MacAccessibilityError.unsupportedPlatform
        #endif
    }

    /// Converts contract scroll notches (positive = scroll down) into CoreGraphics line-wheel delta
    /// (negative `wheel1` = scroll down, positive `wheel1` = scroll up).
    public static func resolveScrollWheelDelta(notches: Int) -> Int32 {
        let clamped = min(max(notches, -40), 40)
        return Int32(-clamped)
    }

    public static func injectScroll(
        notches: Int,
        rehearse: Bool = false
    ) throws -> MacInputResult {
        let wheelDelta = resolveScrollWheelDelta(notches: notches)
        if rehearse || wheelDelta == 0 {
            return MacInputResult(ok: true, rehearsed: rehearse)
        }
        #if os(macOS)
        guard let ev = CGEvent(
            scrollWheelEvent2Source: nil,
            units: .line,
            wheelCount: 1,
            wheel1: wheelDelta,
            wheel2: 0,
            wheel3: 0
        ) else {
            throw MacAccessibilityError.actionFailed("Failed to create CGEvent scroll wheel event.")
        }
        try MacZeroCopySubstrate.shared.assertHidAllowed()
        ev.setIntegerValueField(.eventSourceUserData, value: MacZeroCopySubstrate.astraMagicTag)
        ev.post(tap: .cghidEventTap)
        return MacInputResult(ok: true, rehearsed: false)
        #else
        throw MacAccessibilityError.unsupportedPlatform
        #endif
    }

    // ---------- Private macOS AXUIElement & Display Helpers ----------

    #if os(macOS)
    private static func combinedDisplayBounds() -> CGRect {
        var displayCount: UInt32 = 0
        if CGGetActiveDisplayList(0, nil, &displayCount) == .success, displayCount > 0 {
            let maxDisplays = min(displayCount, 16)
            var displays = [CGDirectDisplayID](repeating: 0, count: Int(maxDisplays))
            var actual: UInt32 = 0
            if CGGetActiveDisplayList(maxDisplays, &displays, &actual) == .success, actual > 0 {
                var unionRect = CGDisplayBounds(displays[0])
                if actual > 1 {
                    for i in 1..<Int(actual) {
                        unionRect = unionRect.union(CGDisplayBounds(displays[i]))
                    }
                }
                if unionRect.size.width > 0 && unionRect.size.height > 0 {
                    return unionRect
                }
            }
        }
        let main = CGDisplayBounds(CGMainDisplayID())
        if main.size.width > 0 && main.size.height > 0 {
            return main
        }
        return CGRect(x: 0, y: 0, width: 1728, height: 1117)
    }

    private static func copyAxString(_ element: AXUIElement, _ attribute: String) -> String? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard err == .success, let str = value as? String else { return nil }
        return str
    }

    private static func copyAxBool(_ element: AXUIElement, _ attribute: String) -> Bool? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
        guard err == .success, let num = value as? NSNumber else { return nil }
        return num.boolValue
    }

    private static func copyAxValueString(_ element: AXUIElement) -> String? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &value)
        guard err == .success, let ref = value else { return nil }
        if let s = ref as? String { return s }
        if let n = ref as? NSNumber { return n.stringValue }
        return nil
    }

    private static func copyAxControlName(_ element: AXUIElement) -> String? {
        if let title = copyAxString(element, kAXTitleAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !title.isEmpty {
            return title
        }
        if let desc = copyAxString(element, kAXDescriptionAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
           !desc.isEmpty {
            return desc
        }
        return nil
    }

    private static func copyAxRect(_ element: AXUIElement) -> AxControlRect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let pRef = posRef,
              let sRef = sizeRef,
              CFGetTypeID(pRef) == AXValueGetTypeID(),
              CFGetTypeID(sRef) == AXValueGetTypeID() else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(pRef as! AXValue, .cgPoint, &pt),
              AXValueGetValue(sRef as! AXValue, .cgSize, &sz),
              sz.width > 0, sz.height > 0 else {
            return nil
        }
        return AxControlRect(
            x: Int(pt.x.rounded()),
            y: Int(pt.y.rounded()),
            width: Int(sz.width.rounded()),
            height: Int(sz.height.rounded())
        )
    }

    private static func copyAxChildren(_ element: AXUIElement) -> [AXUIElement] {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value) == .success,
              let rawArray = value as? [AnyObject] else {
            return []
        }
        var result: [AXUIElement] = []
        let limit = min(rawArray.count, maxChildrenPerNode)
        result.reserveCapacity(limit)
        for i in 0..<limit {
            let cfItem: CFTypeRef = rawArray[i]
            if CFGetTypeID(cfItem) == AXUIElementGetTypeID() {
                result.append(cfItem as! AXUIElement)
            }
        }
        return result
    }

    private static func findTargetWindow(pid: pid_t, title: String) -> AXUIElement? {
        let appEl = AXUIElementCreateApplication(pid)
        var winsRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &winsRef) == .success,
           let rawWins = winsRef as? [AnyObject] {
            var windows: [AXUIElement] = []
            for item in rawWins {
                let cf: CFTypeRef = item
                if CFGetTypeID(cf) == AXUIElementGetTypeID() {
                    windows.append(cf as! AXUIElement)
                }
            }
            let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmedTitle.isEmpty {
                for w in windows {
                    if let wTitle = copyAxString(w, kAXTitleAttribute)?.trimmingCharacters(in: .whitespacesAndNewlines),
                       wTitle == trimmedTitle {
                        return w
                    }
                }
                let lowerTitle = trimmedTitle.lowercased()
                for w in windows {
                    if let wTitle = copyAxString(w, kAXTitleAttribute)?.lowercased(),
                       wTitle.contains(lowerTitle) || lowerTitle.contains(wTitle) {
                        return w
                    }
                }
            }
            if let first = windows.first {
                return first
            }
        }
        var focusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
           let ref = focusedRef,
           CFGetTypeID(ref) == AXUIElementGetTypeID() {
            return (ref as! AXUIElement)
        }
        return nil
    }

    private static func liveAxNodeReader() -> AxNodeReader<AXUIElement> {
        AxNodeReader<AXUIElement>(
            role: { copyAxString($0, kAXRoleAttribute) },
            subrole: { copyAxString($0, kAXSubroleAttribute) },
            title: { copyAxString($0, kAXTitleAttribute) },
            description: { copyAxString($0, kAXDescriptionAttribute) },
            value: { copyAxValueString($0) },
            enabled: { copyAxBool($0, kAXEnabledAttribute) },
            focused: { copyAxBool($0, kAXFocusedAttribute) },
            selected: { copyAxBool($0, kAXSelectedAttribute) },
            hidden: { copyAxBool($0, "AXHidden") },
            rect: { copyAxRect($0) },
            children: { copyAxChildren($0) }
        )
    }

    private static func followAxPath(root: AXUIElement, path: [Int]) -> AXUIElement? {
        guard !path.isEmpty, path.count <= maxDepth else { return nil }
        var cur = root
        for idx in path {
            guard idx >= 0 else { return nil }
            let kids = copyAxChildren(cur)
            guard idx < kids.count else { return nil }
            cur = kids[idx]
        }
        return cur
    }

    private static func resolveLiveTargetElement(
        window: AXUIElement,
        name: String?,
        which: Int?,
        axPath: [Int]?,
        expectedRole: String?
    ) throws -> (element: AXUIElement, name: String) {
        let wantedName = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)

        // 1) If explicit axPath provided, verify role & name fail-closed.
        if let path = axPath, !path.isEmpty, let candidate = followAxPath(root: window, path: path) {
            let role = copyAxString(candidate, kAXRoleAttribute)
            let subrole = copyAxString(candidate, kAXSubroleAttribute)
            if isSecureAxRole(role: role, subrole: subrole) {
                throw MacAccessibilityError.refusedSecureControl("Refused AXSecureTextField control.")
            }
            let liveName = copyAxControlName(candidate) ?? ""
            let roleMatches = expectedRole == nil || expectedRole?.isEmpty == true || role == expectedRole
            let nameMatches = wantedName.isEmpty || liveName.lowercased() == wantedName.lowercased()
            if roleMatches && nameMatches {
                return (candidate, liveName)
            }
        }

        // 2) Bounded DFS across window matching exact full name or 1-based index.
        let list = traverseNodes(
            root: window,
            windowTitle: "",
            words: "",
            reader: liveAxNodeReader()
        )

        var chosen: AxControlEntry? = nil
        if !wantedName.isEmpty {
            let lowerWanted = wantedName.lowercased()
            let exact = list.controls.filter { $0.name.lowercased() == lowerWanted }
            if exact.count == 1 {
                chosen = exact[0]
            } else if exact.count > 1 {
                if let w = which, let disambig = exact.first(where: { $0.n == w }) {
                    chosen = disambig
                } else {
                    throw MacAccessibilityError.ambiguousControl(
                        "macOS AXUIElement control \"\(wantedName)\" is ambiguous (\(exact.count) matches)."
                    )
                }
            } else {
                throw MacAccessibilityError.controlNotFound(
                    "macOS AXUIElement control \"\(wantedName)\" not found."
                )
            }
        } else if let w = which, w > 0 {
            guard let byNum = list.controls.first(where: { $0.n == w }) else {
                throw MacAccessibilityError.controlNotFound(
                    "macOS AXUIElement control #\(w) not found."
                )
            }
            chosen = byNum
        } else {
            throw MacAccessibilityError.invalidParameter(
                "Control selector requires either \"name\", \"which\", or \"axPath\"."
            )
        }

        guard let picked = chosen, let path = picked.axPath,
              let el = followAxPath(root: window, path: path) else {
            throw MacAccessibilityError.controlNotFound(
                "macOS AXUIElement control no longer resolves at its AX path."
            )
        }
        return (el, picked.name)
    }
    #endif
}
