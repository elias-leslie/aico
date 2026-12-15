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

    /** Called from the existing home probe, never from an extra timer. */
    fun background(ctx: Context, device: String, network: Long?, unavailable: Boolean, notify: (PhoneCheck) -> Boolean) {
        val store = Store.get(ctx)
        val old = store.phoneIncidents() ?: JsonObject(emptyMap())
        if (old.isEmpty() && (network == null || !unavailable)) return
        val revision = store.monitorRevision
        val monitors = store.monitors().filter { it.fallback }.associateBy { it.id }
        val builtin = store.siteAlerts().filterTo(mutableSetOf(), ::supports)
        val enabled = builtin + monitors.filterValues { it.alerts }.keys
        val rows = if (network != null && unavailable && (builtin.isNotEmpty() || monitors.isNotEmpty())) {
            val last = store.phoneChecks().associateBy { it.id }
            val now = System.currentTimeMillis() / 1000
            val saver = ctx.getSystemService(PowerManager::class.java)?.isPowerSaveMode == true
            val pages = builtin.filterTo(mutableSetOf()) { due(last[it]?.scheduledAt, now, OutageAlarm.INTERVAL_MIN.toInt(), saver) }
            val targets = monitors.values.filter { due(last[it.id]?.scheduledAt, now, it.phoneMin, saver) }
            val observed = if (pages.isEmpty()) emptyList() else PublicSites.check(pages)
            if (targets.isEmpty() || network != PhoneConnection.alarmNetwork(ctx)) observed else observed + MonitorProbe.check(targets)
        } else emptyList()
        val verified = network != null && network == PhoneConnection.alarmNetwork(ctx)
        if (store.config()?.deviceId != device || store.monitorRevision != revision) return
        if (verified && rows.isNotEmpty()) store.mergePhoneChecks(device, rows, scheduled = true)
        val next = incidents(old, if (verified) network else null, unavailable, rows, enabled, monitors, notify)
        // Home owns the incident again when it answers. Don't claim a recovery.
        val retired = old.keys.filter { id ->
            old.obj(id)?.bool("shown") == true && (id !in enabled || (verified &&
                (!unavailable || monitors[id]?.recovery == false && id !in next)))
        }
        if (retired.isNotEmpty()) Notifier.cancel(ctx, retired.map { "phone-$it" })
        if (old != next) store.savePhoneIncidents(device, next)
    }

    /** Only consecutive explicit failures on a stable network count. An idle slot isn't a sample. */
    internal fun incidents(
        old: JsonObject, network: Long?, unavailable: Boolean, rows: List<PhoneCheck>,
        enabled: Set<String>, monitors: Map<String, Monitor> = emptyMap(), notify: (PhoneCheck) -> Boolean,
    ) = buildJsonObject {
        val checked = rows.associateBy { it.id }
        for (id in enabled) {
            val previous = old.obj(id)
            val shown = previous?.bool("shown") == true
            val row = checked[id]
            val rule = monitors[id]
            when {
                !unavailable && network != null -> continue
                network == null || row?.state == "unknown" -> if (shown) put(id, previous)
                row == null -> if (shown || previous?.long("network") == network) put(id, previous)
                row.state == "ok" -> if (shown && rule?.recovery != false) notify(row)
                shown -> put(id, previous)
                row.state == "failed" || row.state == "warn" -> {
                    val same = previous?.long("network") == network
                    val count = 1 + if (same) (previous.long("count") ?: 1) else 0
                    val posted = count >= (rule?.failures ?: 2) && notify(row)
                    put(id, buildJsonObject { put("network", network); put("shown", posted); put("count", count) })
                }
            }
        }
    }
}
