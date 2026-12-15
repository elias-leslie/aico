package dev.summitflow.nightshift.net

import android.content.Context
import android.os.PowerManager
import dev.summitflow.nightshift.alarm.OutageAlarm
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.Monitor
import dev.summitflow.nightshift.model.PhoneCheck
import dev.summitflow.nightshift.model.bool
import dev.summitflow.nightshift.model.long
import dev.summitflow.nightshift.model.obj
import dev.summitflow.nightshift.model.str
import dev.summitflow.nightshift.push.Notifier
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Manual observations don't vote in an outage or change Aico's shared status. */
object PhoneSites {
    fun supports(id: String) = PublicSites.supports(id)
    fun latest(ctx: Context) = Store.get(ctx).phoneChecks()

    fun run(ctx: Context, id: String? = null): List<PhoneCheck> {
        val store = Store.get(ctx)
        val device = store.config()?.deviceId ?: return emptyList()
        if (!PhoneConnection.online(ctx)) return emptyList()
        val revision = store.monitorRevision
        val rows = if (id == null) PublicSites.check() else {
            val target = store.monitors().find { it.id == id && !it.homeOnly } ?: return emptyList()
            MonitorProbe.check(listOf(target))
        }
        if (!PhoneConnection.online(ctx) || store.config()?.deviceId != device || revision != store.monitorRevision) return emptyList()
        return store.mergePhoneChecks(device, rows)
    }

    internal fun due(last: Long?, now: Long, minutes: Int, saver: Boolean): Boolean {
        if (minutes <= 0) return false
        val interval = minutes * if (saver) PublicSiteConfig.SAVER_MULTIPLIER else 1
        return last == null || now < last || now / 60 - last / 60 >= interval
    }

    /** Unattempted services go first next time, even if earlier ones hung for the entire budget. */
    internal fun dueTargets(
        monitors: Collection<Monitor>, last: Map<String, PhoneCheck>, now: Long, saver: Boolean,
    ) = monitors.filter { it.fallback && due(last[it.id]?.scheduledAt, now, it.phoneMin, saver) }
        .sortedBy { last[it.id]?.scheduledAt }

    /** Called from the existing home probe, never from an extra timer. */
    fun background(
        ctx: Context, device: String, network: Long?, unavailable: Boolean, startedAt: Long, notify: (PhoneCheck) -> Boolean,
    ) {
        val store = Store.get(ctx)
        val revision = store.fallbackRevision
        val old = store.phoneIncidents() ?: JsonObject(emptyMap())
        if (old.isEmpty() && (network == null || !unavailable)) return
        val monitors = store.monitors().filter { it.fallback }.associateBy { it.id }
        val builtin = store.siteAlerts().filterTo(mutableSetOf(), ::supports)
        val enabled = builtin + monitors.filterValues { it.alerts }.keys
        val rows = if (network != null && unavailable && (builtin.isNotEmpty() || monitors.isNotEmpty())) {
            val last = store.phoneChecks().associateBy { it.id }
            val saver = ctx.getSystemService(PowerManager::class.java)?.isPowerSaveMode == true
            val pages = builtin.filterTo(mutableSetOf()) {
                due(last[it]?.scheduledAt, startedAt, OutageAlarm.INTERVAL_MIN.toInt(), saver)
            }
            val targets = dueTargets(monitors.values, last, startedAt, saver)
            val observed = if (pages.isEmpty()) emptyList() else PublicSites.check(pages)
            if (targets.isEmpty() || network != PhoneConnection.alarmNetwork(ctx)) observed else observed + MonitorProbe.check(targets)
        } else emptyList()
        val verified = network != null && network == PhoneConnection.alarmNetwork(ctx)
        store.finishFallback(device, revision) {
            if (verified && rows.isNotEmpty()) store.mergePhoneChecks(device, rows, startedAt)
            val replacements = mutableSetOf<String>()
            val next = incidents(old, if (verified) network else null, unavailable, rows, enabled, monitors) {
                notify(it).also { sent -> if (sent) replacements.add(it.id) }
            }
            val retired = retiredTags(old, next, replacements)
            if (retired.isNotEmpty()) Notifier.cancel(ctx, retired)
            if (old != next) store.savePhoneIncidents(device, next)
        }
    }

    // A disabled recovery channel must still clear its warning. A delivered recovery
    // takes over the same tag and must survive.
    internal fun retiredTags(old: JsonObject, next: JsonObject, replacements: Set<String>) = old.keys.filter {
        old.obj(it)?.bool("shown") == true && it !in next && it !in replacements
    }.map { "phone-$it" }

    /** Only consecutive observations of the same problem count toward a new notification.
     * A posted certificate warning must never hide a subsequent outage. */
    internal fun incidents(
        old: JsonObject, network: Long?, unavailable: Boolean, rows: List<PhoneCheck>,
        enabled: Set<String>, monitors: Map<String, Monitor> = emptyMap(), notify: (PhoneCheck) -> Boolean,
    ) = buildJsonObject {
        if (!unavailable && network != null) return@buildJsonObject
        val checked = rows.associateBy { it.id }
        for (id in enabled) {
            val previous = old.obj(id)
            val posted = if (previous?.bool("shown") == true) previous.str("posted") ?: "failed" else null
            val row = checked[id]
            val rule = monitors[id]
            val same = network != null && previous?.long("network") == network
            when {
                network == null || row?.state == "unknown" || row == null && !same -> {
                    // Losing a connection breaks a partial streak, including an escalation.
                    if (posted != null) put(id, buildJsonObject { put("shown", true); put("posted", posted) })
                }
                row == null -> if (previous != null) put(id, previous)
                row.state == "ok" -> if (posted != null && rule?.recovery != false) notify(row)
                row.state == "failed" || row.state == "warn" -> {
                    val consecutive = same && previous.str("state") == row.state
                    val count = 1 + if (consecutive) (previous.long("count") ?: 0) else 0
                    val threshold = rule?.failures ?: 2
                    val post = posted != row.state && count >= threshold && notify(row)
                    val level = if (post) row.state else posted
                    put(id, buildJsonObject {
                        put("network", network)
                        put("state", row.state)
                        put("count", minOf(count, threshold.toLong()))
                        put("shown", level != null)
                        if (level != null) put("posted", level)
                    })
                }
            }
        }
    }
}
