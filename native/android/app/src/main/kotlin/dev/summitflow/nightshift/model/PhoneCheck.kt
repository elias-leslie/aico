package dev.summitflow.nightshift.model

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A direct public HTTPS observation, separate from Aico's home feed. */
data class PhoneCheck(
    val id: String,
    val title: String,
    val checkedAt: Long,
    val state: String,
    val elapsedMs: Long?,
    val detail: String,
) {
    fun toJson() = buildJsonObject {
        put("id", id)
        put("title", title)
        put("at", checkedAt)
        put("state", state)
        elapsedMs?.let { put("ms", it) }
        put("detail", detail)
    }

    companion object {
        fun parse(row: JsonObject): PhoneCheck? {
            return PhoneCheck(
                row.str("id") ?: return null, row.str("title") ?: return null,
                row.long("at") ?: return null, row.str("state") ?: return null,
                row.long("ms"), row.str("detail").orEmpty(),
            )
        }
    }
}
