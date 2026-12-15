package dev.summitflow.nightshift.net

import android.content.Context
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import dev.summitflow.nightshift.DeviceState
import dev.summitflow.nightshift.data.Config
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.push.Fcm
import dev.summitflow.nightshift.push.Notifier
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.UUID
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit

// Only token updates and receipts: a 409 needs a fresh signature after home restarts.
internal fun retryableSync(code: Int) = code == 0 || code == 408 || code == 409 || code == 429 || code >= 500

/** A token callback or re-pair can win the race with the blocking Firebase lookup. */
internal fun rememberToken(store: Store, cfg: Config, token: String?): Boolean {
    if (token.isNullOrEmpty()) {
        val current = store.config() ?: return true
        return current.deviceId != cfg.deviceId || !current.fcmToken.isNullOrEmpty()
    }
    if (token != cfg.fcmToken) store.updateConfig {
        if (it.deviceId == cfg.deviceId && it.fcmToken == cfg.fcmToken)
            it.copy(fcmToken = token, tokenPending = true) else it
    }
    return true
}

/** Coalesce only until the worker starts. A push after its final read must still schedule another pass. */
internal class QueuedSync {
    private var waiting: Pair<UUID, Future<*>>? = null

    @Synchronized fun enqueue(id: UUID, submit: () -> Future<*>) {
        val accepted = waiting?.second
        // Only inspect completed submissions. An enqueue failure must not suppress the next push.
        if (accepted != null && (!accepted.isDone || runCatching { accepted.get() }.isSuccess)) return
        waiting = id to submit()
    }

    @Synchronized fun started(id: UUID) {
        if (waiting?.first == id) waiting = null // an older worker can also wake up for a retry
    }
}

/**
 * Sends what is waiting: the FCM token, then acks with the device state. Always from WorkManager, never on the
 * thread FCM delivers on; retried with backoff when home or the network is away.
 */
object Sync {
    private const val TAG = "NsSync"
    private const val BATCH = 40
    private val queue = QueuedSync()

    /** Blocking, workers only. True when nothing is left to retry (done, or waiting on a re-pair). */
    @Synchronized
    fun run(ctx: Context, worker: UUID? = null): Boolean {
        if (worker != null) queue.started(worker)
        val store = Store.get(ctx)
        val cfg = store.config() ?: return true
        if (!cfg.tokenPending && store.pendingAcks().isEmpty()) return true
        if (!PhoneConnection.online(ctx)) return false
        val api = ApiClient(cfg)

        if (cfg.tokenPending && cfg.fcmToken != null) {
            when (val r = api.post("/api/app/token", buildJsonObject { put("fcm_token", cfg.fcmToken) })) {
                is ApiResult.Ok -> store.updateConfig {
                    if (it.deviceId == cfg.deviceId && it.fcmToken == cfg.fcmToken) it.copy(tokenPending = false) else it
                }
                is ApiResult.Err -> { Log.w(TAG, "token: ${r.code}"); return !retryableSync(r.code) }
            }
        }

        while (true) {
            val acks = store.pendingAcks().take(BATCH)
            if (acks.isEmpty()) return true
            val body = buildJsonObject {
                put("acks", JsonArray(acks.map { it.toJson() }))
                val sites = acks.filter { it.site != null }.map { JsonPrimitive(it.id) }
                if (sites.isNotEmpty()) put("pending_sites", JsonArray(sites))
                put("state", DeviceState.read(ctx).toJson())
            }
            when (val r = api.post("/api/app/ack", body)) {
                is ApiResult.Ok -> store.confirmAcks(acks, r.json, System.currentTimeMillis() / 1000) {
                    Notifier.show(ctx, it)
                }
                is ApiResult.Err -> {
                    Log.w(TAG, "ack: ${r.code}")
                    if (r.code == 400) { store.dropAcks(acks); continue } // the server can't take it; retrying won't help
                    return !retryableSync(r.code)
                }
            }
        }
    }

    /** Blocking, workers only. Learn the current token and tell home (covers a token that rotated while we were dead). */
    fun announceToken(ctx: Context): Boolean {
        val store = Store.get(ctx)
        val cfg = store.config() ?: return true
        if (!Fcm.init(ctx, cfg.fcm)) return run(ctx)
        val ready = rememberToken(store, cfg, Fcm.token())
        return run(ctx) && ready // drain receipts even if Firebase timed out
    }

    private val online = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    /**
     * Send acks soon: expedited (falls back to normal work when the quota is spent). APPEND_OR_REPLACE so an ack
     * queued while a send runs gets its own pass after it instead of being dropped as a duplicate.
     */
    fun enqueue(ctx: Context) {
        val req = OneTimeWorkRequestBuilder<SyncWorker>()
            .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
            .setConstraints(online)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        queue.enqueue(req.id) {
            WorkManager.getInstance(ctx).enqueueUniqueWork("sync", ExistingWorkPolicy.APPEND_OR_REPLACE, req).result
        }
    }

    /** Foreground launch or missing token. Leave expedited quota for receipts. */
    fun enqueueAnnounce(ctx: Context) {
        val req = OneTimeWorkRequestBuilder<AnnounceWorker>()
            .setConstraints(online)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(ctx).enqueueUniqueWork("announce", ExistingWorkPolicy.KEEP, req)
    }
}

// Plain Workers: expedited work only asks for getForegroundInfo below API 31 (WorkManager 2.11 checks SDK_INT),
// and minSdk is 31, so the default that throws is never reached.
class SyncWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result = if (Sync.run(applicationContext, id)) Result.success() else Result.retry()
}

class AnnounceWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result = if (Sync.announceToken(applicationContext)) Result.success() else Result.retry()
}
