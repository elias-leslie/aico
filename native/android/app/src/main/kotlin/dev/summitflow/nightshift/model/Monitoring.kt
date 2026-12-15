package dev.summitflow.nightshift.model

import java.time.LocalDateTime
import java.time.ZoneOffset
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** What the server checked can vary by site. A failed check alone doesn't say the site is down. */
data class SiteCheck(
    val id: String,
    val title: String,
    val detail: String,
    val state: String,
    val checkedAt: Long?,
    val nextAt: Long?,
    val alerts: Boolean,
) {
    fun toJson() = buildJsonObject {
        put("id", id)
        put("title", title)
        put("detail", detail)
        put("state", state)
        checkedAt?.let { put("checked_at", it) }
        nextAt?.let { put("next_at", it) }
        put("alerts", alerts)
    }

    companion object {
        private val latestTime = LocalDateTime.MAX.toEpochSecond(ZoneOffset.MAX)
        private fun JsonObject.time(key: String) = long(key)?.takeIf { it in 1..latestTime }

        /** A missing or malformed monitoring section never breaks approvals or implies an all-clear. */
        fun read(response: JsonObject): List<SiteCheck>? {
            val ids = mutableSetOf<String>()
            return response.arr("monitoring")?.map { raw ->
                val row = raw as? JsonObject ?: return null
                val id = row.str("id")?.takeIf { it.isNotBlank() && ids.add(it) } ?: return null
                val checked = row.time("checked_at")
                val state = row.str("state") ?: "unknown"
                SiteCheck(
                    id = id,
                    title = row.str("title")?.takeIf { it.isNotBlank() } ?: return null,
                    detail = row.str("detail").orEmpty(),
                    state = if (state == "ok" && checked == null) "unknown" else state,
                    checkedAt = checked,
                    nextAt = row.time("next_at"),
                    alerts = when (row["alerts"]) {
                        JsonPrimitive(true) -> true
                        JsonPrimitive(false) -> false
                        else -> return null
                    },
                )
            }
        }
    }
}
