package io.github.liguobao.dshremote.transport

import android.os.Build
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.security.KeyFactory
import java.security.spec.PKCS8EncodedKeySpec
import java.security.spec.X509EncodedKeySpec
import javax.crypto.KeyAgreement

/** Stateless Android XDH provider. No key handles or shared secrets are cached. */
class RemoteX25519Module : Module() {
  override fun definition() = ModuleDefinition {
    Name("RemoteX25519")
    Function("derive") { secret: ByteArray, peer: ByteArray ->
      val encoded = PKCS8_PREFIX.copyOf(PKCS8_PREFIX.size + 32)
      try {
        require(Build.VERSION.SDK_INT >= 33 && secret.size == 32 && peer.size == 32)
        secret.copyInto(encoded, PKCS8_PREFIX.size)
        val factory = KeyFactory.getInstance("XDH")
        val agreement = KeyAgreement.getInstance("XDH")
        agreement.init(factory.generatePrivate(PKCS8EncodedKeySpec(encoded)))
        agreement.doPhase(factory.generatePublic(X509EncodedKeySpec(SPKI_PREFIX + peer)), true)
        agreement.generateSecret()
      } finally {
        secret.fill(0)
        encoded.fill(0)
      }
    }
  }

  companion object {
    // RFC 8410 DER wrappers for a raw 32-byte X25519 key (OID 1.3.101.110).
    private val PKCS8_PREFIX = byteArrayOf(0x30, 46, 2, 1, 0, 0x30, 5, 6, 3, 43, 101, 110, 4, 34, 4, 32)
    private val SPKI_PREFIX = byteArrayOf(0x30, 42, 0x30, 5, 6, 3, 43, 101, 110, 3, 33, 0)
  }
}
