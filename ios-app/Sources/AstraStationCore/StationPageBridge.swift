import Foundation

/// How the Station's page, in the app's web view, shares its sign-in with the app.
///
/// The page is where the user pairs and signs in, and it already tells a phone app when it
/// has (`app.setApprovalSession(session)`, as it does for the Android app). The script here
/// is put into the web view before the page's own runs. It gives the page that one hook and,
/// when the page calls it, posts the session to the app together with the device token the
/// page keeps, so the offline outbox can send under the same sign-in.
///
/// It offers the page nothing else: no sign-in by the phone's own check, no native queue.
public enum StationPageBridge {
    /// The name the app's message handler is registered under in the web view.
    public static let handlerName = "astraStation"
    /// Where the Station's page keeps the device token (`TOKEN_KEY` in the page's script).
    public static let tokenStorageKey = "aichan.station.token"

    /// Injected at document start, in the main frame only.
    public static let script = """
    (function () {
      "use strict";
      if (window.AstraNaviApp || window.AiChanApp) return;
      function tell(message) {
        try { window.webkit.messageHandlers.\(handlerName).postMessage(message); }
        catch (e) { /* not inside the app */ }
      }
      function pairedToken() {
        try { return localStorage.getItem("\(tokenStorageKey)"); } catch (e) { return null; }
      }
      window.AstraNaviApp = {
        canUnlock: function () { return false; },
        hasKey: function () { return false; },
        forgetKey: function () {},
        setApprovalSession: function (session) {
          var given = typeof session === "string" ? session : "";
          tell({ session: given, token: given ? pairedToken() : null });
        }
      };
    })();
    """

    /// What the page handed over: a session with the device token it was opened under, or
    /// (both nil) that nobody is signed in any more.
    public struct HandOver: Equatable, Sendable {
        public let session: String?
        public let deviceToken: String?

        public init(session: String?, deviceToken: String?) {
            self.session = session
            self.deviceToken = deviceToken
        }

        public static let signedOut = HandOver(session: nil, deviceToken: nil)
    }

    /// Reads a message the script posted. Nil for anything that is not one: a body of
    /// another shape, a session or token that does not look like one, a session without
    /// its token. Such a message changes nothing.
    public static func handOver(from body: Any) -> HandOver? {
        guard let message = body as? [String: Any], let given = message["session"] as? String else {
            return nil
        }
        if given.isEmpty { return HandOver.signedOut }
        guard StationSecretShape.isSession(given),
              let token = message["token"] as? String,
              StationSecretShape.isDeviceToken(token)
        else {
            return nil
        }
        return HandOver(session: given, deviceToken: token)
    }
}
