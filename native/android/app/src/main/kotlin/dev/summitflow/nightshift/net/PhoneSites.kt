package dev.summitflow.nightshift.net

import android.content.Context
import dev.summitflow.nightshift.data.Store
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

    fun run(ctx: Context): List<PhoneCheck> {
        val store = Store.get(ctx)
        val device = store.config()?.deviceId ?: return emptyList()
        if (!PhoneConnection.online(ctx)) return emptyList()
        val rows = PublicSites.check()
        if (!PhoneConnection.online(ctx) || store.config()?.deviceId != device) return emptyList()
        store.savePhoneChecks(device, rows)
        return rows
    }

    /** Called from the existing home probe, never from an extra timer. */
    fun background(ctx: Context, device: String, network: Long?, unavailable: Boolean, notify: (PhoneCheck) -> Boolean) {
        val store = Store.get(ctx)
        val old = store.phoneIncidents() ?: JsonObject(emptyMap())
        if (old.isEmpty() && (network == null || !unavailable)) return
        val enabled = store.siteAlerts().filterTo(mutableSetOf(), ::supports)
        val rows = if (network != null && unavailable && enabled.isNotEmpty()) PublicSites.check(enabled) else emptyList()
        val verified = network != null && network == PhoneConnection.alarmNetwork(ctx)
        if (store.config()?.deviceId != device) return
        if (verified && rows.isNotEmpty()) store.savePhoneChecks(device, rows)
        val next = incidents(old, if (verified) network else null, unavailable, rows, enabled, notify)
        // The shared monitor owns the incident again when home returns. Do not claim a recovery.
        val retired = old.keys.filter { id ->
            old.obj(id)?.bool("shown") == true && (id !in enabled || (verified && !unavailable))
        }
        if (retired.isNotEmpty()) Notifier.cancel(ctx, retired.map { "phone-$it" })
        if (old != next) store.savePhoneIncidents(device, next)
    }

    /** Require consecutive explicit failures on one stable network. A timeout alone is inconclusive. */
    internal fun incidents(
        old: JsonObject, network: Long?, unavailable: Boolean, rows: List<PhoneCheck>,
        enabled: Set<String>, notify: (PhoneCheck) -> Boolean,
    ) = buildJsonObject {
        for (id in enabled) {
            val previous = old.obj(id)
            val shown = previous?.bool("shown") == true
            val row = rows.firstOrNull { it.id == id }
            when {
                !unavailable && network != null -> continue
                network == null || row == null || row.state == "unknown" -> if (shown) put(id, previous)
                row.state == "ok" -> if (shown) notify(row)
                shown -> put(id, previous)
                row.state == "failed" -> {
                    val posted = previous?.long("network") == network && notify(row)
                    put(id, buildJsonObject { put("network", network); put("shown", posted) })
                }
            }
        }
    }
}
