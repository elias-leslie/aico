package dev.summitflow.nightshift.crypto

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.Signature
import java.security.spec.ECGenParameterSpec

/** Separate from the keys that run in the background. Never generate a key during a read. */
object ApprovalKey {
    private fun alias(phone: String) = "aico-approval-$phone"
    private fun store() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }

    fun publicKey(phone: String): ByteArray? = store().getCertificate(alias(phone))?.publicKey?.encoded

    /** Biometrics can invalidate a private key while leaving its certificate readable. */
    fun registrationKey(
        action: String, phone: String,
        read: (String) -> ByteArray? = ::publicKey,
        generate: (String) -> ByteArray = ::create,
    ): ByteArray? = if (action == "enroll") generate(phone) else read(phone)

    fun create(phone: String): ByteArray {
        val spec = KeyGenParameterSpec.Builder(alias(phone), KeyProperties.PURPOSE_SIGN)
            .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
            .setDigests(KeyProperties.DIGEST_SHA256)
            .setUserAuthenticationRequired(true)
            .setUserAuthenticationParameters(0, KeyProperties.AUTH_BIOMETRIC_STRONG)
            .setInvalidatedByBiometricEnrollment(true)
            .build()
        return KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, "AndroidKeyStore")
            .apply { initialize(spec) }.generateKeyPair().public.encoded
    }

    fun signer(phone: String): Signature = Signature.getInstance("SHA256withECDSA").apply {
        initSign(store().getKey(alias(phone), null) as PrivateKey)
    }

    fun forget(phone: String) = store().deleteEntry(alias(phone))
}
