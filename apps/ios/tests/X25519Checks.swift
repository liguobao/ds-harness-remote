import Foundation

@main
enum X25519Checks {
  static func main() throws {
    // RFC 7748 section 6.1, Alice's public key and shared secret with Bob.
    let secret = Data(base64Encoded: "dwdtCnMYpX08FsFyUbJmRd9ML4frwJkqsXf7pR25LCo=")!
    let peer = Data(base64Encoded: "3p7bfXt9wbTTW2HC7OQ1Nz+DQ8hbeGdNrfx+FG+IK08=")!
    let basePoint = Data([9]) + Data(repeating: 0, count: 31)
    let publicKey = try RemoteX25519.derive(secret: secret, peer: basePoint)
    precondition(publicKey.base64EncodedString() == "hSDwCYkwp1R0i33ctD73Wg2/Og0mOBr066SpjqqbTmo=")
    let shared = try RemoteX25519.derive(secret: secret, peer: peer)
    precondition(shared.base64EncodedString() == "Sl2dW6TOLeFyjjv0gDUPJeB+IclH0Z4zdvCbPB4WF0I=")
    precondition((try? RemoteX25519.derive(secret: Data(), peer: peer)) == nil)
    precondition((try? RemoteX25519.derive(secret: secret, peer: Data())) == nil)
  }
}
