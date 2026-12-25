import Foundation
import Security

/// Where the phone keeps a secret between launches. In the app this is the Keychain; a
/// secret is never written to `UserDefaults` or to a file.
public protocol SecretStore: Sendable {
    func read(_ name: String) -> String?
    /// Replaces the value in one step. False: the one before is still there.
    @discardableResult func write(_ value: String, for name: String) -> Bool
    @discardableResult func remove(_ name: String) -> Bool
}

/// The Keychain, as generic passwords under one service name.
///
/// Items are readable only while the phone is unlocked and never leave this device (not in
/// a backup restored elsewhere, not through iCloud Keychain).
public struct KeychainSecretStore: SecretStore {
    public static let defaultService = "app.astranavi.station"

    public let service: String

    public init(service: String = KeychainSecretStore.defaultService) {
        self.service = service
    }

    /// What names one item: its class, this service, and `name` as its account.
    static func itemQuery(service: String, name: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: name,
        ]
    }

    /// What an item holds, and its protection: readable only while unlocked, on this device only.
    static func content(_ value: String) -> [String: Any] {
        var content: [String: Any] = [kSecValueData as String: Data(value.utf8)]
        content[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        return content
    }

    static func addQuery(service: String, name: String, value: String) -> [String: Any] {
        itemQuery(service: service, name: name).merging(content(value)) { _, new in new }
    }

    public func read(_ name: String) -> String? {
        var query = Self.itemQuery(service: service, name: name)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var found: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess,
              let data = found as? Data
        else {
            return nil
        }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    public func write(_ value: String, for name: String) -> Bool {
        // Changed in place: the value before stays when this fails. The protection is written
        // with it, so an item always carries the one it is added with here.
        let changed = SecItemUpdate(
            Self.itemQuery(service: service, name: name) as CFDictionary,
            Self.content(value) as CFDictionary
        )
        guard changed == errSecItemNotFound else { return changed == errSecSuccess }
        let added = SecItemAdd(
            Self.addQuery(service: service, name: name, value: value) as CFDictionary,
            nil
        )
        return added == errSecSuccess
    }

    @discardableResult
    public func remove(_ name: String) -> Bool {
        let status = SecItemDelete(Self.itemQuery(service: service, name: name) as CFDictionary)
        return status == errSecSuccess || status == errSecItemNotFound
    }
}

/// Secrets held in memory only: for tests, which must not touch a real Keychain.
public final class InMemorySecretStore: SecretStore, @unchecked Sendable {
    private let lock = NSLock()
    private var values: [String: String]

    public init(_ values: [String: String] = [:]) {
        self.values = values
    }

    public func read(_ name: String) -> String? {
        lock.lock()
        defer { lock.unlock() }
        return values[name]
    }

    @discardableResult
    public func write(_ value: String, for name: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        values[name] = value
        return true
    }

    @discardableResult
    public func remove(_ name: String) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        values[name] = nil
        return true
    }
}

/// The device token an earlier build may have left in `UserDefaults`, which is not a place
/// for a secret: moved into the secret store once, and the plain copy removed either way.
///
/// Earlier builds did not write down whose the token is. They knew one PC, whose fingerprint
/// is still in `UserDefaults`. Where that is gone (the app was deleted in between), the token
/// has no owner and is given to nobody.
public enum LegacyStationToken {
    public static let defaultsKey = "astra_station_token"
    static let pairedPinKey = "astra_station_cert_sha256"

    public static func moveOut(of defaults: UserDefaults, into secrets: any SecretStore) {
        movePlainToken(of: defaults, into: secrets)
        guard let kept = KeptDeviceToken(secrets.read(StationCredentialStore.deviceTokenName)),
              kept.owner == nil,
              let pin = StationPin(defaults.string(forKey: pairedPinKey) ?? "")
        else {
            return
        }
        let owned = KeptDeviceToken(token: kept.token, owner: pin)
        secrets.write(owned.text, for: StationCredentialStore.deviceTokenName)
    }

    private static func movePlainToken(of defaults: UserDefaults, into secrets: any SecretStore) {
        guard let plain = defaults.string(forKey: defaultsKey) else { return }
        if StationSecretShape.isDeviceToken(plain),
           secrets.read(StationCredentialStore.deviceTokenName) == nil
        {
            secrets.write(plain, for: StationCredentialStore.deviceTokenName)
        }
        defaults.removeObject(forKey: defaultsKey)
    }
}
