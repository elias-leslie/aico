package dev.summitflow.nightshift.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.put

/** The server owns the specialized diagnostic and the phone owns its public probe URLs. */
data class BuiltinSource(
    val source: String, val description: String, val intervalMin: Int, val phone: Boolean, val paused: Boolean = false,
) {
    fun toJson() = buildJsonObject {
        put("source", source)
        put("description", description)
        put("intervalMin", intervalMin)
        put("phone", phone)
        if (paused) put("paused", true)
    }

    companion object {
        fun parse(raw: JsonObject): BuiltinSource? {
            return BuiltinSource(
                raw.str("source")?.takeIf { it in setOf("launch", "public", "access", "group") } ?: return null,
                raw.str("description") ?: return null,
                raw.long("intervalMin")?.takeIf { it in 1..60 }?.toInt() ?: return null,
                raw.bool("phone") ?: return null,
                raw.bool("paused") ?: false,
            )
        }
    }
}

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
    val builtin: BuiltinSource? = null,
) {
    val homeOnly get() = builtin?.phone == false || privateNetwork || (kind == "web" && target.trim().startsWith("http://", true))
    val fallback get() = enabled && !homeOnly && phoneMin > 0
    val paused get() = !enabled || builtin?.paused == true
    val address get() = if (port == null) target else if (':' in target) "[$target]:$port" else "$target:$port"

    // A home chart, label or Status schedule change doesn't alter the phone's last observation.
    fun samePhoneRule(other: Monitor?): Boolean = other != null &&
        builtin?.source == other.builtin?.source && builtin?.phone == other.builtin?.phone &&
        copy(title = other.title, project = other.project, homeMin = other.homeMin,
            builtin = other.builtin, latest = other.latest, next = other.next) == other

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
            builtin?.let { put("builtin", it.toJson()) }
            latest?.let { put("latest", it.toJson()) }
            put("next", next)
        }
    }

    companion object {
        val homeMinutes = listOf(1, 5, 15, 30, 60)
        val phoneMinutes = listOf(0, 15, 30, 60)
        val kinds = listOf("web", "tcp", "tls")
        private val builtinId = Regex("site:[a-z0-9][a-z0-9-]{0,62}")
        private val customId = Regex("site:custom-[a-f0-9]+")
        private fun JsonObject.number(name: String, range: IntRange) =
            long(name)?.takeIf { it in range.first.toLong()..range.last.toLong() }?.toInt()

        fun read(response: JsonObject, key: String = "monitors"): List<Monitor>? {
            val seen = mutableSetOf<String>()
            return response.arr(key)?.map { item ->
                val row = item as? JsonObject ?: return null
                val id = row.str("id")?.takeIf { seen.add(it) } ?: return null
                val builtin = if (key == "monitors") {
                    if (!customId.matches(id) || "builtin" in row) return null
                    null
                } else {
                    if (!builtinId.matches(id) || id.startsWith("site:custom-")) return null
                    row.obj("builtin")?.let(BuiltinSource::parse) ?: return null
                }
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
                    row.long("next"), builtin,
                )
            }
        }
    }
}

fun List<Monitor>.asRows() = JsonArray(map { it.toJson(results = true) })

/** Absent builtins means the old protocol. An empty list deliberately disables all the built-ins. */
data class MonitorList(
    val monitors: List<Monitor>,
    val builtins: List<Monitor>? = null,
    val removedBuiltins: List<Monitor> = emptyList(),
) {
    val active get() = monitors + builtins.orEmpty()

    fun settings(): MonitorList {
        fun Monitor.rule() = copy(latest = null, next = null)
        return MonitorList(monitors.map { it.rule() }, builtins?.map { it.rule() })
    }

    companion object {
        fun read(response: JsonObject): MonitorList? {
            val monitors = Monitor.read(response) ?: return null
            if ("builtins" !in response) return MonitorList(monitors)
            val builtins = Monitor.read(response, "builtins") ?: return null
            val removed = if ("removedBuiltins" in response)
                Monitor.read(response, "removedBuiltins") ?: return null else emptyList()
            val active = builtins.mapTo(hashSetOf()) { it.id }
            if (removed.any { it.id in active }) return null
            return MonitorList(monitors, builtins, removed)
        }
    }
}

data class HistoryPoint(val at: Long, val ms: Long?, val state: String)
data class Incident(val start: Long, val end: Long?, val detail: String)
data class MonitorHistory(
    val uptime: Double?, val count: Long, val points: List<HistoryPoint>, val incidents: List<Incident>,
    val start: Long? = null, val columns: Int? = null,
) {
    fun gap(from: Long, to: Long, period: Long, homeMin: Int): Boolean {
        val interval = homeMin * 60L
        if (start == null || columns == null) return to - from > interval * 2
        // A custom check can be less frequent than the server's chart columns.
        if (interval * columns > period) return to - from > interval + period / columns
        fun column(at: Long) = ((at - start) * columns / period).coerceIn(0L, columns - 1L)
        return column(to) > column(from) + 1
    }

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
            return MonitorHistory((o["uptime"] as? JsonPrimitive)?.doubleOrNull, o.long("count") ?: return null,
                points, incidents, o.long("start"), o.long("columns")?.toInt()?.takeIf { it > 0 })
        }
    }
}
