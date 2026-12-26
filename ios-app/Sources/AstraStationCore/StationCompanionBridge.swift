import Foundation

/// What the app adds to the Station's page beside the sign-in hand-over
/// (`StationPageBridge`): the pairing is there again after a cold start, and the page's
/// settings can open the app's own.
///
/// The page is the paired Station's, in the main frame, over its pinned certificate; every
/// message is checked for that again where it is received.
public enum StationCompanionBridge {
    /// The name the app's message handler is registered under in the web view.
    public static let handlerName = "astraCompanion"

    /// Puts the device token back where the page keeps it, before the page's own script
    /// runs. The web view stores nothing between launches, so without this the page asks to
    /// be paired again each time.
    ///
    /// The script checks where it runs before it writes, because a user script is given to
    /// whatever page the main frame shows. A token the page already has is left alone. Nil
    /// when `deviceToken` is not one.
    public static func seedScript(deviceToken: String, address: StationAddress) -> String? {
        guard StationSecretShape.isDeviceToken(deviceToken) else { return nil }
        let key = literal(StationPageBridge.tokenStorageKey)
        let token = literal(deviceToken)
        let host = literal(address.host)
        let port = literal(String(address.port ?? 443))
        return """
        (function () {
          "use strict";
          function bare(name) { return String(name || "").toLowerCase().replace(/^\\[|\\]$/g, ""); }
          if (location.protocol !== "https:") return;
          if (bare(location.hostname) !== bare(\(host))) return;
          if ((location.port || "443") !== \(port)) return;
          try {
            if (!localStorage.getItem(\(key))) localStorage.setItem(\(key), \(token));
          } catch (e) { /* no storage: the page asks to be paired */ }
        })();
        """
    }

    /// Adds to the object `StationPageBridge.script` made. Injected after it.
    public static let script = """
    (function () {
      "use strict";
      var app = window.AstraNaviApp;
      if (!app) return;
      function tell(message) {
        try { window.webkit.messageHandlers.\(handlerName).postMessage(message); }
        catch (e) { /* not inside the app */ }
      }
      app.setDeviceToken = function (token) {
        tell({ kind: "token", token: typeof token === "string" ? token : "" });
      };
      app.openCompanionSettings = function () { tell({ kind: "settings" }); };
      app.notifyPttState = function (state) {
        tell({ kind: "voice", state: typeof state === "string" ? state : "" });
      };
    })();
    """

    /// Asks the page to open its listening foot, as a tap on its microphone does. Answers
    /// true only when the page says it did: a page without the function did not.
    public static let startTalkingScript = """
    (function () {
      var page = window.AstraStationBridge;
      if (!page || typeof page.startTalking !== "function") return false;
      try { return page.startTalking() === true; } catch (e) { return false; }
    })();
    """

    /// Where a voice turn on the page stands.
    public enum VoiceState: String, Equatable, Sendable {
        case idle
        case listening
        case speaking
    }

    public enum Message: Equatable, Sendable {
        /// The page is paired with this token.
        case paired(deviceToken: String)
        /// The person unpaired the phone on the page, or the PC no longer knows it.
        case unpaired
        case openSettings
        case voice(VoiceState)
    }

    /// Reads a message the script posted. Nil for anything that is not one; it changes
    /// nothing.
    public static func message(from body: Any) -> Message? {
        guard let dict = body as? [String: Any], let kind = dict["kind"] as? String else { return nil }
        switch kind {
        case "token":
            guard let token = dict["token"] as? String else { return nil }
            if token.isEmpty { return .unpaired }
            return StationSecretShape.isDeviceToken(token) ? .paired(deviceToken: token) : nil
        case "settings":
            return .openSettings
        case "voice":
            guard let raw = dict["state"] as? String, let state = VoiceState(rawValue: raw) else { return nil }
            return .voice(state)
        default:
            return nil
        }
    }

    /// `value` as a JavaScript string literal, quotes included.
    static func literal(_ value: String) -> String {
        guard let data = try? JSONEncoder().encode([value]),
              let text = String(data: data, encoding: .utf8),
              text.count >= 4
        else {
            return "\"\""
        }
        return String(text.dropFirst().dropLast())
    }
}
