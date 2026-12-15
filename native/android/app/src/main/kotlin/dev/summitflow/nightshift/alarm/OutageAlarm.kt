package dev.summitflow.nightshift.alarm

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import androidx.work.workDataOf
import dev.summitflow.nightshift.data.ProbeLog
import dev.summitflow.nightshift.data.LocalAlert
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.Health
import dev.summitflow.nightshift.net.ApiClient
import dev.summitflow.nightshift.net.ApiResult
import dev.summitflow.nightshift.net.PhoneConnection
import dev.summitflow.nightshift.net.PhoneSites
import dev.summitflow.nightshift.push.Channels
import dev.summitflow.nightshift.push.Notifier
import dev.summitflow.nightshift.ui.MainActivity
import java.time.ZoneId
import java.util.Locale
import kotlinx.serialization.json.JsonObject

/**
 * One home probe: [cause] null when home is fine; [answered] home's side answered at all (OutageRule.answered);
 * [serverNow] the answering side's clock (health's `now`, else the Date header); [note] goes to the probe log.
 */
data class HomeProbe(val cause: HomeCause?, val answered: Boolean, val serverNow: Long?, val note: String)

/** The phone's own outage alarm: an exact allow-while-idle alarm every 15 minutes. */
object OutageAlarm {
    const val INTERVAL_MIN = 15L
    const val PROBE_TIMEOUT_SEC = 10L
    const val PUBLIC_URL = "https://www.gstatic.com/generate_204"
    const val HOME_QUIET_TAG = "home-quiet"
    const val TEST_TAG = "test-alarm"
    private const val RESUME_WORK = "home-check-connected"
    internal const val DISCONNECTED = "disconnected"

    private fun pending(ctx: Context, flags: Int): PendingIntent? =
        PendingIntent.getBroadcast(ctx, 1, Intent(ctx, AlarmReceiver::class.java), flags or PendingIntent.FLAG_IMMUTABLE)

    /** No repeating wakeups on a flight. One constrained job restores the same alarm after reconnection. */
    fun schedule(ctx: Context): Boolean {
        if (Store.get(ctx).config() == null) return false
        val wake = PhoneConnection.alarmNetwork(ctx) != null
        if (!wake && !PhoneConnection.online(ctx)) {
            cancelTimer(ctx)
            // Reset streaks once even on a disconnected reboot, before the next real check.
            val reset = OneTimeWorkRequestBuilder<HomeCheckWorker>()
                .setInputData(workDataOf(DISCONNECTED to true)).build()
            val resume = OneTimeWorkRequestBuilder<ResumeHomeChecksWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(ctx).beginUniqueWork(RESUME_WORK, ExistingWorkPolicy.KEEP, reset)
                .then(resume).enqueue()
            return false
        }
        arm(ctx, wake)
        return true
    }

    private fun arm(ctx: Context, wake: Boolean) {
        val am = ctx.getSystemService(AlarmManager::class.java)
        val at = SystemClock.elapsedRealtime() + INTERVAL_MIN * 60_000
        val pi = pending(ctx, PendingIntent.FLAG_UPDATE_CURRENT)!!
        // Airplane Wi-Fi is connected, so a CONNECTED job would fire immediately.
        // Leave a non-waking alarm instead. Probing still requires a validated network.
        if (!wake) {
            am.set(AlarmManager.ELAPSED_REALTIME, at, pi)
            return
        }
        try {
            am.setExactAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pi)
        } catch (e: SecurityException) {
            am.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, at, pi)
        }
    }

    /** App start: keep an alarm that is already counting down, start one if none is. */
    fun ensureScheduled(ctx: Context, reconnected: Boolean = false) {
        if (pending(ctx, PendingIntent.FLAG_NO_CREATE) != null) return
        if (!reconnected) schedule(ctx)
        else if (Store.get(ctx).config() != null) arm(ctx, PhoneConnection.alarmNetwork(ctx) != null)
    }

    fun cancel(ctx: Context) {
        WorkManager.getInstance(ctx).cancelUniqueWork(RESUME_WORK)
        cancelTimer(ctx)
    }

    private fun cancelTimer(ctx: Context) {
        val am = ctx.getSystemService(AlarmManager::class.java)
        pending(ctx, PendingIntent.FLAG_NO_CREATE)?.let { am.cancel(it); it.cancel() }
    }

    /** A fresh signed health check already establishes connectivity. Verify failures independently. */
    internal fun hasInternet(probe: HomeProbe, confirm: () -> Boolean) = probe.cause == null || confirm()

    /** One round on the existing alarm schedule. Never block the broadcast receiver on network I/O. */
    fun runOnce(ctx: Context, disconnected: Boolean = false) {
        val startedAt = System.currentTimeMillis() / 1000
        val store = Store.get(ctx)
        val cfg = store.config() ?: return
        val network = if (disconnected) null else PhoneConnection.alarmNetwork(ctx)
        fun skipped() {
            round(store, HomeProbe(HomeCause.Unreachable, false, null, "Check skipped"), false, System.currentTimeMillis() / 1000)
            PhoneSites.background(ctx, cfg.deviceId, null, false, startedAt) { false }
        }
        if (network == null) return skipped()
        val request = store.beginSettingsRead()
        val probe = try {
            probeHome(ApiClient(cfg)) { store.updateLocalAlerts(cfg.deviceId, it, request) }
        } catch (e: Exception) {
            // A lost probe also breaks the evidence for consecutive failures.
            return skipped()
        }
        val verified = hasInternet(probe) {
            network == PhoneConnection.alarmNetwork(ctx) && ApiClient.publicProbe(PUBLIC_URL, PROBE_TIMEOUT_SEC)
        } && network == PhoneConnection.alarmNetwork(ctx)
        if (store.config()?.deviceId != cfg.deviceId) return
        val effect = round(store, probe, verified, System.currentTimeMillis() / 1000, network) { alarm ->
            val (title, body) = OutageRule.alarmText(alarm, ::clock)
            Notifier.local(ctx, LocalAlert.HOME, Channels.CRITICAL, HOME_QUIET_TAG, title, body, alarm = true)
        }
        if (effect == OutageEffect.Clear || effect == OutageEffect.Recover)
            Notifier.cancel(ctx, listOf(HOME_QUIET_TAG))
        if (effect == OutageEffect.Recover) Notifier.local(
            ctx, LocalAlert.HOME, Channels.INFO, "home-answers", "Home answers again", "Aico at home is back.",
            alarm = false,
        )
        PhoneSites.background(ctx, cfg.deviceId, network.takeIf { verified }, probe.cause == HomeCause.Unreachable, startedAt) { site ->
            val ok = site.state == "ok"
            Notifier.local(
                ctx, null, if (ok) Channels.INFO else Channels.WARNING, "phone-${site.id}",
                when (site.state) {
                    "ok" -> "${site.title} responded normally again"
                    "failed" -> "${site.title} failed its check"
                    else -> "${site.title} needs attention"
                },
                "Checked from this phone. ${site.detail}", alarm = false, screen = MainActivity.SCREEN_MONITORING, siteId = site.id,
            )
        }
    }

    /**
     * The rule over one finished round, with what it keeps: count, probe log, last answer, the planned-off mark.
     * One Store step, so a home-off arriving meanwhile is judged against this round's answer (Store.recordRound).
     */
    fun round(
        store: Store, probe: HomeProbe, publicOk: Boolean, now: Long, network: Long? = null,
        post: (OutageEffect.Raise) -> Boolean = { true },
    ): OutageEffect {
        // The first disconnected round clears any partial streak. Repeating it must not
        // evict all actual checks from the short history or move a planned-off mark.
        if (!publicOk && !probe.answered && store.probes().firstOrNull()?.publicOk == false)
            return OutageEffect.None
        val homeOk = probe.cause == null
        return store.recordRound(ProbeLog(now, homeOk, probe.note, publicOk), if (probe.answered) probe.serverNow ?: now else null) {
            s, planned ->
            val (next, effect) = OutageRule.step(s, homeOk, publicOk, now, probe.cause ?: HomeCause.Unreachable, planned, probe.answered, network)
            // Keep the confirmed failures, but a blocked notice has no recovery to announce.
            if (effect is OutageEffect.Raise && !post(effect)) next.copy(alarmed = false) to OutageEffect.None
            else next to effect
        }
    }

    /** One GET of home's health, read into a [HomeProbe]. [now]: the phone's clock. */
    internal fun probeHome(
        api: ApiClient, now: Long = System.currentTimeMillis() / 1000, timeoutSec: Long = PROBE_TIMEOUT_SEC,
        onHealth: (JsonObject) -> Unit = {},
    ): HomeProbe =
        when (val r = api.get("/api/app/health", timeoutSec)) {
            is ApiResult.Err -> {
                val cause = OutageRule.cause(r.code, r.json?.get("drill") != null, null, null, now)
                val note = if (cause == HomeCause.Drill) "drill" else if (r.code == 0) r.message else "answered ${r.code}"
                // any response from home on this call counts, not just the last: OkHttp may have retried a 503 or 408
                // into a timeout or the edge's 530, and a 2xx whose body isn't health JSON is home answering too
                val home = r.answers.lastOrNull { OutageRule.answered(it.status) }
                HomeProbe(cause, home != null, home?.date, note)
            }
            is ApiResult.Ok -> {
                val h = Health.parse(r.json)
                onHealth(r.json)
                val cause = OutageRule.cause(200, false, h.checkedAt, h.now, now)
                HomeProbe(cause, true, h.now, when (cause) {
                    null -> "ok"
                    is HomeCause.Stale -> if (cause.checkedAt == null) "no check on record" else "last check too old"
                    else -> "unexpected"
                })
            }
        }

    /** Status screen: a local critical notification, using the current channel settings. False: not posted. */
    fun test(ctx: Context): Boolean = Notifier.local(
        ctx, null, Channels.CRITICAL, TEST_TAG, "Test notification",
        "This is how an outage alert appears on this phone.", alarm = true,
    )

    /** "17:12" today, "Fri 17:12" otherwise, in the phone's zone. */
    fun clock(epochSec: Long): String =
        Clock.short(epochSec, System.currentTimeMillis() / 1000, ZoneId.systemDefault(), Locale.getDefault())
}

class AlarmReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext
        if (!OutageAlarm.schedule(app)) return
        // A slow home request followed by the public checks can outlast a receiver.
        // Keep one pass, without a second repeating schedule or a retry chain.
        WorkManager.getInstance(app).enqueueUniqueWork(
            "home-check", ExistingWorkPolicy.KEEP, OneTimeWorkRequestBuilder<HomeCheckWorker>().build(),
        )
    }
}

class HomeCheckWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result {
        OutageAlarm.runOnce(applicationContext, inputData.getBoolean(OutageAlarm.DISCONNECTED, false))
        return Result.success()
    }
}

class ResumeHomeChecksWorker(ctx: Context, params: WorkerParameters) : Worker(ctx, params) {
    override fun doWork(): Result {
        OutageAlarm.ensureScheduled(applicationContext, reconnected = true)
        return Result.success()
    }
}

/** Alarms don't survive a reboot or an update: put the chain back. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext
        if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
        OutageAlarm.schedule(app)
    }
}
