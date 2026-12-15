package dev.summitflow.nightshift.model

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A measured check on the phone or at home. */
data class PhoneCheck(
    val id: String,
    val title: String,
    val checkedAt: Long,
    val state: String,
    val elapsedMs: Long?,
    val detail: String,
    val days: Long? = null,
    /** Last automatic round. A manual result changes the display but never defers a scheduled check. */
    val scheduledAt: Long? = null,
) {
    fun toJson() = buildJsonObject {
        put("id", id)
        put("title", title)
        put("at", checkedAt)
        put("state", state)
        elapsedMs?.let { put("ms", it) }
        put("detail", detail)
        days?.let { put("days", it) }
        scheduledAt?.let { put("scheduled_at", it) }
    }

    companion object {
        fun parse(row: JsonObject): PhoneCheck? {
            return PhoneCheck(
                row.str("id") ?: return null, row.str("title") ?: return null,
                row.long("at") ?: return null, row.str("state") ?: return null,
                row.long("ms"), row.str("detail").orEmpty(), row.long("days"), row.long("scheduled_at"),
            )
        }
    }
}
