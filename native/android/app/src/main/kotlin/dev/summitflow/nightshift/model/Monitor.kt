package dev.summitflow.nightshift.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

/** Owner-configured targets, separate from the built-in launch and sign-in checks. */
data class Monitor(
    val id: String = "",
    val title: String = "",
    val target: String = "",
    val kind: String = "web",
    val port: Int? = null,
    val project: String = "",
    val homeMin: Int = 5,
    val phoneMin: Int = 30,
    val privateNetwork: Boolean = false,
    val enabled: Boolean = true,
    val alerts: Boolean = false,
    val recovery: Boolean = true,
    val failures: Int = 2,
    val slowMs: Int = 2000,
    val certDays: Int = 14,
    val contains: String = "",
    val latest: PhoneCheck? = null,
    val next: Long? = null,
) {
    val homeOnly get() = privateNetwork || (kind == "web" && target.trim().startsWith("http://", true))
    val fallback get() = enabled && !homeOnly && phoneMin > 0
    val address get() = if (port == null) target else if (':' in target) "[$target]:$port" else "$target:$port"

    fun toJson(results: Boolean = false) = buildJsonObject {
        put("id", id)
        put("title", title)
        put("target", target)
        put("kind", kind)
        put("port", port)
        put("project", project)
        put("homeMin", homeMin)
        put("phoneMin", if (homeOnly) 0 else phoneMin)
        put("private", privateNetwork)
        put("enabled", enabled)
        put("alerts", alerts)
        put("recovery", recovery)
        put("failures", failures)
        put("slowMs", slowMs)
        put("certDays", certDays)
        put("contains", contains)
        if (results) {
            latest?.let { put("latest", it.toJson()) }
            put("next", next)
        }
    }

    companion object {
        val homeMinutes = listOf(1, 5, 15, 30, 60)
        val phoneMinutes = listOf(0, 15, 30, 60)
        val kinds = listOf("web", "tcp", "tls")
        private val customId = Regex("site:custom-[a-f0-9]+")
        private fun JsonObject.number(name: String, range: IntRange) =
            long(name)?.takeIf { it in range.first.toLong()..range.last.toLong() }?.toInt()

        fun read(response: JsonObject): List<Monitor>? {
            val seen = mutableSetOf<String>()
            return response.arr("monitors")?.map { item ->
                val row = item as? JsonObject ?: return null
                val id = row.str("id")?.takeIf { customId.matches(it) && seen.add(it) } ?: return null
                val kind = row.str("kind")?.takeIf { it in kinds } ?: return null
                val title = row.str("title") ?: return null
                Monitor(
                    id, title, row.str("target")?.takeIf { it.isNotBlank() } ?: return null, kind,
                    if (kind == "web") null else row.number("port", 1..65535) ?: return null,
                    row.str("project").orEmpty(),
                    row.number("homeMin", 1..60)?.takeIf { it in homeMinutes } ?: return null,
                    row.number("phoneMin", 0..60)?.takeIf { it in phoneMinutes } ?: return null,
                    row.bool("private") ?: return null, row.bool("enabled") ?: return null,
                    row.bool("alerts") ?: return null, row.bool("recovery") ?: return null,
                    row.number("failures", 1..10) ?: return null, row.number("slowMs", 0..60000) ?: return null,
                    row.number("certDays", 0..365) ?: return null, row.str("contains").orEmpty(),
                    row.obj("latest")?.let { result ->
                        PhoneCheck.parse(JsonObject(result + mapOf("id" to JsonPrimitive(id), "title" to JsonPrimitive(title))))
                    },
                    row.long("next"),
                )
            }
        }
    }
}

fun List<Monitor>.asRows() = JsonArray(map { it.toJson(results = true) })

data class HistoryPoint(val at: Long, val ms: Long?, val state: String)
data class Incident(val start: Long, val end: Long?, val detail: String)
data class MonitorHistory(val uptime: Double?, val count: Long, val points: List<HistoryPoint>, val incidents: List<Incident>) {
    companion object {
        fun read(o: JsonObject): MonitorHistory? {
            val points = o.arr("points")?.map {
                val p = it as? JsonObject ?: return null
                HistoryPoint(p.long("at") ?: return null, p.long("ms"), p.str("state") ?: "unknown")
            } ?: return null
            val incidents = o.arr("incidents")?.map {
                val i = it as? JsonObject ?: return null
                Incident(i.long("start") ?: return null, i.long("end"), i.str("detail").orEmpty())
            } ?: return null
            return MonitorHistory((o["uptime"] as? JsonPrimitive)?.doubleOrNull, o.long("count") ?: return null, points, incidents)
        }
    }
}
