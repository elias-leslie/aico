package dev.summitflow.nightshift

import android.content.Context
import android.os.Build
import dev.summitflow.nightshift.alarm.OutageAlarm
import dev.summitflow.nightshift.crypto.B64
import dev.summitflow.nightshift.crypto.ApprovalKey
import dev.summitflow.nightshift.crypto.DeviceKeys
import dev.summitflow.nightshift.data.Config
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.PairingException
import dev.summitflow.nightshift.model.PairingParser
import dev.summitflow.nightshift.model.bool
import dev.summitflow.nightshift.model.long
import dev.summitflow.nightshift.model.str
import dev.summitflow.nightshift.net.ApiClient
import dev.summitflow.nightshift.net.ApiResult
import dev.summitflow.nightshift.push.Fcm
import dev.summitflow.nightshift.update.Updater
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.IOException
import java.security.SecureRandom

object PairFlow {
    fun hasPending(ctx: Context): Boolean = Store.get(ctx).pendingPairing() != null

    /** Check the spare keys after a lost reply, including after an app restart. Never replay a code. */
    fun resume(ctx: Context): String? {
        val cfg = Store.get(ctx).pendingPairing() ?: return "There’s no new pairing to check."
        return finish(ctx, cfg, null)
    }

    /**
     * Blocking. Null on success, else the words to show the owner.
     *
     * All or nothing: the new keys go to the spare Keystore slot and nothing else changes until home accepts
     * them. Only then does the config switch over (one file write), the old keys go and the alarm restarts.
     * A spent code, a refusal or no push token leaves a working pairing exactly as it was.
     */
    fun run(ctx: Context, p: String?): String? {
        val pairing = try { PairingParser.parse(p) } catch (e: PairingException) { return e.message }
        val store = Store.get(ctx)
        val old = store.config()
        if (!Fcm.init(ctx, pairing.fcm)) return "Push settings changed. Close the app completely and open the link again."
        val token = Fcm.token(25) ?: return "Google didn't give this phone a push token. Check the connection and try again."

        val slot = DeviceKeys.spareSlot(old?.keySlot)
        // A second link may arrive while home already knows the new keys. Check before replacing them.
        val pending = store.pendingPairing()?.takeIf { it.base == pairing.base }
            ?.copy(cid = pairing.cid, csec = pairing.csec)
        if (pending != null) {
            val check = ApiClient(pending).get("/api/app/health")
            if (recognized(check)) return finish(ctx, pending, null, check)
            if (check !is ApiResult.Err || (!unknownDevice(check) && check.message != ApiClient.SIGN_FAILED))
                return unconfirmed(check)
        }
        store.discardPairing()
        val cfg = try {
            DeviceKeys.create(slot)
            val sigPub = DeviceKeys.sigPublic(slot)
            Config(
                base = pairing.base, cid = pairing.cid, csec = pairing.csec, origins = pairing.origins,
                webLabel = pairing.webLabel, fcm = pairing.fcm,
                deviceId = DeviceKeys.deviceId(sigPub), name = Build.MODEL,
                auth = B64.encode(ByteArray(16).also { SecureRandom().nextBytes(it) }),
                encPub = B64.encode(DeviceKeys.encPublic(slot)), sigPub = B64.encode(sigPub),
                fcmToken = token, tokenPending = false, keySlot = slot,
            )
        } catch (e: Exception) {
            dropQuietly(slot)
            return "Couldn’t make the phone’s keys. Unlock the phone and try again."
        }
        val body = buildJsonObject {
            put("v", 1); put("code", pairing.code)
            put("sig_pub", cfg.sigPub); put("enc_pub", cfg.encPub); put("auth", cfg.auth)
            put("fcm_token", token); put("model", Build.MODEL); put("app_version", BuildConfig.VERSION_NAME)
        }
        try {
            store.stagePairing(cfg)
        } catch (_: IOException) {
            dropQuietly(slot)
            return "Couldn’t save the new pairing. Check the phone’s free space."
        }
        return finish(ctx, cfg, ApiClient(cfg).register(body))
    }

    private fun finish(ctx: Context, cfg: Config, reply: ApiResult?, checked: ApiResult? = null): String? {
        val store = Store.get(ctx)
        val old = store.config()
        val error = reconcile(store, cfg, reply) { checked ?: ApiClient(cfg).get("/api/app/health") }
        if (error != null) return error
        if (old != null && old.keySlot != cfg.keySlot) {
            dropQuietly(old.keySlot)
            runCatching { ApprovalKey.forget(old.deviceId) }
        }
        Fcm.init(ctx, cfg.fcm)
        OutageAlarm.schedule(ctx)
        Updater.schedule(ctx)
        return null
    }

    private fun recognized(result: ApiResult) = result is ApiResult.Ok &&
        result.json.bool("ok") == true && result.json.long("now") != null

    private fun unknownDevice(error: ApiResult.Err) = error.code == 401 &&
        error.json?.str("error")?.startsWith("unknown device") == true

    private fun unconfirmed(result: ApiResult): String = when {
        result is ApiResult.Err && unknownDevice(result) ->
            "Aico doesn’t recognize the new keys. Check pairing again or get a fresh link."
        result is ApiResult.Err && (result.code == 401 || result.code == 403 ||
            result.message == ApiClient.SIGN_FAILED) -> result.message
        else -> "Couldn’t confirm the new pairing. Reconnect, then tap Check pairing."
    }

    /** A lost response can mean home already replaced the old phone. Only a signed check can settle it. */
    internal fun reconcile(
        store: Store, cfg: Config, reply: ApiResult?, drop: (Int) -> Unit = ::dropQuietly,
        check: () -> ApiResult,
    ): String? {
        if (reply is ApiResult.Err && (reply.message == ApiClient.SIGN_FAILED ||
                (reply.code in 300..499 && reply.code != 408 && reply.code != 409 &&
                    reply.answers.none { it.status in 200..299 }))) {
            store.discardPairing()
            drop(cfg.keySlot)
            return reply.message
        }
        val accepted = (reply as? ApiResult.Ok)?.json?.takeIf { it.str("device_id") == cfg.deviceId }
        if (accepted == null) {
            val result = check()
            if (!recognized(result)) return unconfirmed(result)
        }
        if (store.pendingPairing()?.deviceId != cfg.deviceId) return "Pairing changed. Reopen Aico."
        return try {
            store.replaceConfig(cfg.copy(name = accepted?.str("name") ?: cfg.name))
            null
        } catch (_: IOException) {
            "Aico accepted the pairing. Free up storage on this phone and tap Check pairing."
        }
    }

    private fun dropQuietly(slot: Int) = try { DeviceKeys.drop(slot) } catch (_: Exception) { }

    fun unpair(ctx: Context) {
        OutageAlarm.cancel(ctx)
        val store = Store.get(ctx)
        store.config()?.let { runCatching { ApprovalKey.forget(it.deviceId) } }
        store.wipe()
        try { DeviceKeys.dropAll() } catch (_: Exception) { }
    }
}
