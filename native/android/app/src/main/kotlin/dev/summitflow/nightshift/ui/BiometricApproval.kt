package dev.summitflow.nightshift.ui

import android.app.Activity
import android.hardware.biometrics.BiometricManager.Authenticators.BIOMETRIC_STRONG
import android.hardware.biometrics.BiometricPrompt
import android.os.CancellationSignal
import dev.summitflow.nightshift.net.ApprovalError
import java.security.Signature
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.suspendCancellableCoroutine

/** Bound to the visible screen. Navigation, cancellation or an authentication error never signs a decision. */
suspend fun Activity.authorize(action: String, title: String, reason: String, signer: Signature): Signature =
    suspendCancellableCoroutine { continuation ->
        val signal = CancellationSignal()
        continuation.invokeOnCancellation { signal.cancel() }
        fun stop(message: String) {
            if (continuation.isActive) continuation.resumeWithException(ApprovalError(message))
        }
        val prompt = BiometricPrompt.Builder(this)
            .setTitle("$action access")
            .setSubtitle(title)
            .setDescription(reason)
            .setAllowedAuthenticators(BIOMETRIC_STRONG)
            .setConfirmationRequired(true)
            .setNegativeButton("Cancel", mainExecutor) { _, _ -> stop("Canceled. No decision sent.") }
            .build()
        prompt.authenticate(BiometricPrompt.CryptoObject(signer), signal, mainExecutor,
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    stop(errString.toString())
                }

                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    if (!continuation.isActive) return
                    if (result.cryptoObject?.signature !== signer) stop("Couldn’t verify the approval key.")
                    else continuation.resume(signer)
                }
            })
    }
