package dev.summitflow.nightshift.ui

import android.app.Activity
import android.hardware.biometrics.BiometricManager
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.widget.Toast
import androidx.lifecycle.viewModelScope
import dev.summitflow.nightshift.crypto.ApprovalKey
import dev.summitflow.nightshift.data.Config
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.Item
import dev.summitflow.nightshift.net.ApiClient
import dev.summitflow.nightshift.net.ApprovalError
import dev.summitflow.nightshift.net.Approvals
import dev.summitflow.nightshift.net.Trust
import dev.summitflow.nightshift.push.Notifier
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

data class ApprovalState(
    val trust: Trust? = null,
    val fingerprint: String? = null,
    val busy: Boolean = false,
    val error: String? = null,
    val canRemove: Boolean = false,
)

private fun Exception.explain() = when (this) {
    is CancellationException -> throw this
    is ApprovalError -> reason
    is KeyPermanentlyInvalidatedException -> "Biometrics changed. Remove phone approval in This phone, then set it up again."
    is IllegalArgumentException -> "The request changed or expired. Refresh and review it again."
    else -> "Couldn’t use this phone’s approval key. Check biometrics and try again."
}

private fun client(cfg: Config, key: ByteArray) = Approvals(key, ApiClient(cfg)::post)

class ApprovalFlow(private val vm: MainViewModel) {
    val state = MutableStateFlow(ApprovalState())
    private fun available() = vm.getApplication<android.app.Application>()
        .getSystemService(BiometricManager::class.java)
        .canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG) == BiometricManager.BIOMETRIC_SUCCESS

    /** Checking an existing key on resume is read-only. Only an explicit setup action requests trust. */
    fun registration(action: String = "status") {
        val cfg = vm.config.value ?: return
        if (state.value.busy || (action != "status" && vm.acting.value != null)) return
        if (action == "enroll" && state.value.trust != Trust.UNREGISTERED) return
        // A stale ready state or setup code must not survive a failed check.
        state.value = ApprovalState(busy = true)
        vm.viewModelScope.launch {
            val result = try {
                withContext(Dispatchers.IO) {
                    val phone = cfg.deviceId
                    if (action == "enroll" && !available()) {
                        throw ApprovalError("Set up a strong biometric in Android settings first.")
                    }
                    val key = ApprovalKey.registrationKey(action, phone)
                    if (key == null) ApprovalState(Trust.UNREGISTERED)
                    else {
                        val registration = client(cfg, key).registration(action)
                        if (!key.contentEquals(ApprovalKey.publicKey(phone))) {
                            throw ApprovalError("This phone’s approval key changed. Check setup again.")
                        }
                        if (action == "revoke" && registration.state == Trust.UNREGISTERED) ApprovalKey.forget(phone)
                        if (registration.state == Trust.REGISTERED) {
                            // A changed fingerprint can leave a readable certificate with an unusable key.
                            // Initializing the signer neither prompts nor signs a decision.
                            try {
                                if (!available()) throw ApprovalError("Strong biometrics are unavailable. Check Android settings or use a security key.")
                                ApprovalKey.signer(phone)
                            } catch (e: Exception) {
                                return@withContext ApprovalState(error = e.explain(), canRemove = true)
                            }
                        }
                        ApprovalState(registration.state, registration.fingerprint.takeIf { registration.state == Trust.PENDING })
                    }
                }
            } catch (e: Exception) {
                ApprovalState(error = e.explain())
            }
            if (cfg === vm.config.value) {
                state.value = result
                if (action != "status") vm.refresh()
            }
        }
    }

    /** A push only navigates. The server's current list and a fresh, matching challenge are both required. */
    suspend fun decide(activity: Activity, item: Item, decision: String, onStarted: () -> Unit = {}) {
        val cfg = vm.config.value ?: return
        if (vm.acting.value != null || state.value.busy || state.value.trust != Trust.REGISTERED) return
        fun checkCurrent(authenticated: Boolean = false) {
            val now = System.currentTimeMillis() / 1000
            require(cfg === vm.config.value && vm.items.value.accepts(item, now, authenticated))
        }
        vm.acting.value = item.id
        onStarted()
        vm.answers.value = emptyMap()
        try {
            checkCurrent()
            val (api, challenge, signer) = withContext(Dispatchers.IO) {
                if (!available()) throw ApprovalError("Biometrics unavailable. Try again or use your security key in Aico.")
                val key = ApprovalKey.publicKey(cfg.deviceId) ?: throw ApprovalError("Set up approvals in This phone.")
                val api = client(cfg, key)
                Triple(api, api.challenge(item, cfg.deviceId, decision), ApprovalKey.signer(cfg.deviceId))
            }
            checkCurrent()
            val reason = listOfNotNull(item.requester?.let { "Requested by $it" }, item.body).joinToString("\n")
            val signature = activity.authorize(if (decision == "approve") "Approve" else "Deny", item.title, reason, signer)
            checkCurrent(authenticated = true)
            val reply = withContext(Dispatchers.IO) {
                signature.update(challenge)
                val result = api.answer(item, decision, signature.sign())
                // Home also sends a cancellation. A local cleanup failure must not hide a confirmed answer.
                val ctx = activity.applicationContext
                if (cfg === vm.config.value) runCatching {
                    Notifier.cancel(ctx, Store.get(ctx).closeApproval(item, System.currentTimeMillis() / 1000))
                }
                result
            }
            if (cfg === vm.config.value) {
                vm.answers.value = mapOf(item.id to reply)
                // The row can leave the inbox immediately when the server closes it.
                val oneTime = item.isBackupChange || item.isAgentCoordination || item.isLoginAction
                val duration = if (oneTime && decision == "approve") Toast.LENGTH_LONG else Toast.LENGTH_SHORT
                Toast.makeText(activity.applicationContext, reply, duration).show()
            }
        } catch (e: Exception) {
            if (cfg === vm.config.value) vm.answers.value = mapOf(item.id to e.explain())
        } finally {
            if (cfg === vm.config.value) {
                vm.acting.value = null
                vm.refresh()
            }
        }
    }
}
