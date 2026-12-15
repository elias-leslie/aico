package dev.summitflow.nightshift.net

import dev.summitflow.nightshift.model.SiteCheck
import java.util.UUID
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** Each signed request names the desired setting, so a lost reply can't invert it on the next try. */
object MonitorAlerts {
    data class Reply(val rows: List<SiteCheck>? = null, val error: String? = null)

    fun save(id: String, alerts: Boolean, post: (String, JsonObject) -> ApiResult): Reply {
        val request = buildJsonObject {
            put("id", id)
            put("alerts", alerts)
            put("nonce", UUID.randomUUID().toString())
        }
        return when (val response = post("/api/app/act/monitoring", request)) {
            is ApiResult.Err -> Reply(error = when (response.code) {
                0 -> "Couldn’t confirm the change. Refresh to check the setting."
                404 -> "Site alert settings are unavailable. Refresh to try again."
                else -> "Couldn’t change alerts. ${response.message}"
            })
            is ApiResult.Ok -> {
                val rows = SiteCheck.read(response.json)
                if (response.json["ok"] == JsonPrimitive(true) && rows?.any { it.id == id && it.alerts == alerts } == true)
                    Reply(rows)
                else Reply(error = "Couldn’t confirm the change. Refresh to check the setting.")
            }
        }
    }
}
