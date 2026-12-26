import ExpoModulesCore
import Foundation

public final class RemoteX25519Module: Module {
  public func definition() -> ModuleDefinition {
    Name("RemoteX25519")
    Function("derive") { (secret: Data, peer: Data) throws -> Data in
      try RemoteX25519.derive(secret: secret, peer: peer)
    }
  }
}
