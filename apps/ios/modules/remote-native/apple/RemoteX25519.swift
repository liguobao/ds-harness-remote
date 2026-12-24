import CryptoKit
import Foundation

enum RemoteX25519 {
  static func derive(secret: Data, peer: Data) throws -> Data {
    guard secret.count == 32, peer.count == 32 else {
      throw CryptoKitError.incorrectKeySize
    }
    let key = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: secret)
    let remote = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: peer)
    // Noise owns the KDF. Multiplication by the base point also uses this path.
    let shared = try key.sharedSecretFromKeyAgreement(with: remote)
    return shared.withUnsafeBytes { Data($0) }
  }
}
