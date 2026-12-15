package dev.summitflow.nightshift.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.summitflow.nightshift.alarm.OutageAlarm
import dev.summitflow.nightshift.model.HistoryDiagnostics
import dev.summitflow.nightshift.model.Monitor
import dev.summitflow.nightshift.model.MonitorHistory
import dev.summitflow.nightshift.model.PhoneCheck
import dev.summitflow.nightshift.net.PhoneSites
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private val stamp = DateTimeFormatter.ofPattern("MMM d, HH:mm")
private val hour = DateTimeFormatter.ofPattern("HH:mm")
private fun at(sec: Long) = stamp.withZone(ZoneId.systemDefault()).format(Instant.ofEpochSecond(sec))

@Composable
internal fun MonitorHeading(
    flow: MonitorFlow, ui: MonitorUi, access: MonitorAccess, empty: Boolean, refreshProblem: Boolean, refresh: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("My monitors", color = Ns.text, fontWeight = FontWeight.SemiBold, fontSize = 19.sp,
                modifier = Modifier.weight(1f).semantics { heading() })
            if (access.offerRefresh && !refreshProblem) Button(onClick = refresh) { Text("Refresh") }
            else if (!access.offerRefresh) Button(onClick = { flow.edit(Monitor()) },
                enabled = access == MonitorAccess.READY && ui.busy == null) { Text("Add monitor") }
        }
        if (!refreshProblem && (access.hint != null || empty)) Text(access.hint ?: "Track a website, service port or certificate.",
            color = Ns.dim, fontSize = 14.sp)
        if (ui.activeId == null && ui.detail == null && ui.editor == null) ui.error?.let { Text(it, color = Ns.amber) }
    }
}

internal enum class MonitorFilter(val label: String) {
    ALL("All"), ATTENTION("Attention"), PAUSED("Paused"), REMOVED("Removed"),
}

internal fun Monitor.matches(filter: MonitorFilter, query: String): Boolean {
    if (filter == MonitorFilter.PAUSED && !paused) return false
    if (filter == MonitorFilter.ATTENTION && (paused || latest == null || latest.state == "ok")) return false
    return query.isBlank() || listOf(title, project, target, address, kind, builtin?.description.orEmpty(), builtin?.source.orEmpty())
        .any { it.contains(query.trim(), ignoreCase = true) }
}

internal val Monitor.phoneSupported get() = !homeOnly && (builtin == null || PhoneSites.supports(id))

internal fun Monitor.showPhoneResult(local: PhoneCheck) = phoneSupported &&
    (latest == null || latest.state != "ok" || latest.checkedAt <= local.checkedAt)

internal fun Monitor.statusText(current: Boolean): String = when {
    paused -> (if (builtin?.paused == true) "Source paused" else "Paused") +
        (latest?.let { " · Last check ${OutageAlarm.clock(it.checkedAt)}" } ?: "")
    latest == null -> "Awaiting first check"
    else -> (if (current) "" else "Saved · ") + latest.resultLabel() + " · " + OutageAlarm.clock(latest.checkedAt)
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MonitorFilters(
    query: String, filter: MonitorFilter, removed: Int, search: (String) -> Unit, choose: (MonitorFilter) -> Unit,
) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp)) {
        OutlinedTextField(value = query, onValueChange = search, modifier = Modifier.fillMaxWidth(), singleLine = true,
            placeholder = { Text("Search name, address or project") },
            trailingIcon = { if (query.isNotEmpty()) TextButton(onClick = { search("") }) { Text("Clear") } })
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            for (choice in MonitorFilter.entries) {
                val label = if (choice == MonitorFilter.REMOVED) {
                    if (removed == 0) continue
                    "Removed ($removed)"
                } else choice.label
                MonitorChip(filter == choice, label) { choose(choice) }
            }
        }
    }
}

@Composable
internal fun RestoreCard(flow: MonitorFlow, ui: MonitorUi, row: Monitor, current: Boolean) {
    HorizontalDivider(color = Ns.line)
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(row.title, color = Ns.text, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            Text(row.builtin?.description.orEmpty(), color = Ns.dim, fontSize = 14.sp)
            if (ui.activeId == row.id) ui.error?.let { Text(it, color = Ns.amber) }
        }
        TextButton(onClick = { flow.run("restore", row) }, enabled = current && ui.busy == null) {
            Text(if (ui.busy == "restore" && ui.activeId == row.id) "Restoring…" else "Restore")
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MonitorCard(
    vm: MainViewModel, ui: MonitorUi, row: Monitor, current: Boolean, phone: PhoneChecksUi, online: Boolean,
) {
    fun named(label: String) = Modifier.semantics { contentDescription = "$label · ${row.title}" }
    val action = current && ui.busy == null
    val latest = row.latest
    val local = phone.rows.find { it.id == row.id }
    val builtin = row.builtin
    val subject = when (builtin?.source) {
        "launch" -> if (latest?.state == "ok") builtin.description else "Launch check"
        "access" -> "Sign-in page only"
        "public" -> "Public homepage"
        "group" -> "Shared connection"
        else -> null
    }
    val color = when {
        !current || row.paused -> Ns.dim
        latest?.state == "ok" -> Ns.green
        latest?.state in listOf("failed", "warn") -> Ns.amber
        else -> Ns.dim
    }
    HorizontalDivider(color = Ns.line)
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 5.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(row.title, Modifier.semantics { heading() }, color = Ns.text, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                val labels = listOfNotNull(subject, row.project.takeIf { it.isNotBlank() }, row.address.takeIf { it != row.title })
                if (labels.isNotEmpty()) Text(labels.joinToString(" · "), color = Ns.dim, fontSize = 14.sp)
            }
            TextButton(modifier = named("Edit"), onClick = { vm.monitors.edit(row) }, enabled = action) { Text("Edit") }
        }
        Text(row.statusText(current), color = color, fontSize = 15.sp)
        if (latest != null && !row.paused && (latest.state != "ok" || builtin == null)) {
            Text(listOfNotNull(latest.detail.takeIf { it.isNotBlank() }, latest.days?.let { "TLS · $it days" })
                .joinToString(" · "), color = Ns.dim, fontSize = 14.sp)
        }
        val interval = if (builtin == null) "Home" else "History"
        val fallback = if (!row.phoneSupported) null else "Phone ${minutesLabel(row.phoneMin).lowercase()}"
        val alerts = if (row.alerts) "Alerts on" else "Alerts off"
        Text(listOfNotNull("$interval ${minutesLabel(row.homeMin)}", fallback, alerts).joinToString(" · "),
            color = Ns.dim, fontSize = 14.sp)
        if (local != null && row.showPhoneResult(local)) {
            val label = if (online) "Phone" else "Saved phone check"
            Text("$label · ${local.resultLabel()} · ${OutageAlarm.clock(local.checkedAt)}",
                color = if (online && !row.paused) Ns.text else Ns.dim, fontSize = 14.sp)
            if (local.state != "ok") Text(local.detail, color = Ns.dim, fontSize = 14.sp)
        }
        if (phone.targetId == row.id) phone.error?.let { Text(it, color = Ns.amber, fontSize = 14.sp) }
        if (ui.activeId == row.id && ui.editor == null && ui.detail == null) ui.error?.let { Text(it, color = Ns.amber) }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(2.dp)) {
            TextButton(modifier = named("History"), onClick = { vm.monitors.history(row) }, enabled = action) { Text("History") }
            if (builtin == null) TextButton(modifier = named("Check at home"), onClick = { vm.monitors.run("check", row) }, enabled = action) {
                Text(if (ui.busy == "check" && ui.activeId == row.id) "Checking…" else "Check at home")
            }
            if (row.phoneSupported) TextButton(modifier = named("From phone"), onClick = { vm.loadPhoneChecks(true, row.id) }, enabled = phone.canCheck(online)) {
                Text(if (phone.checking && phone.targetId == row.id) "Checking…" else "From phone")
            }
            TextButton(modifier = named(if (row.enabled) "Pause" else "Resume"), onClick = { vm.monitors.run("save", row.copy(enabled = !row.enabled), previous = row) }, enabled = action) {
                Text(when {
                    ui.busy == "save" && ui.activeId == row.id -> "Saving…"
                    row.enabled -> "Pause"
                    else -> "Resume"
                })
            }
        }
    }
}

@Composable
internal fun HistorySheet(row: Monitor, ui: MonitorUi, flow: MonitorFlow) {
    MonitorSheet("History", flow::reset, false, ui.error) {
        Text(row.title, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
        row.builtin?.let { Text(it.description, color = Ns.dim, fontSize = 14.sp) }
        MonitorOptions("Home checks", listOf(1, 7), ui.days, { if (it == 1) "24 hours" else "7 days" }) {
            if (ui.days != it && ui.busy == null) flow.history(row, it)
        }
        if (ui.busy != null) Text("Loading history…", color = Ns.dim)
        val data = ui.history ?: return@MonitorSheet
        val info = data.diagnostics
        if (data.points.isEmpty() && data.incidents.isEmpty() && info?.recent.isNullOrEmpty()) {
            Text("No checks in this period.", color = Ns.dim)
            return@MonitorSheet
        }
        val uptime = data.uptime?.let { "%.2f%% uptime".format(it) } ?: "Uptime unavailable"
        val total = data.count + (info?.unknown ?: 0L)
        val checks = if (info == null) "${data.count} results" else "$total scheduled ${if (total == 1L) "check" else "checks"}"
        Text("$uptime · $checks", color = Ns.text, fontWeight = FontWeight.SemiBold)
        if (info != null) {
            Text("${info.failed} failed · ${info.warnings} ${if (info.warnings == 1L) "warning" else "warnings"} · ${info.unknown} unconfirmed",
                color = Ns.dim, fontSize = 14.sp)
            if (info.timed > 0) {
                val scope = if (row.builtin?.source == "launch") "Homepage response" else "Response time"
                Text("$scope · ${info.timed} ${if (info.timed == 1L) "reading" else "readings"}",
                    color = Ns.text, fontWeight = FontWeight.Medium)
                Text(info.timings(), color = Ns.text, fontSize = 14.sp)
            }
        }
        ResponseGraph(data, ui.days, row.homeMin)
        if (info != null && info.recent.isNotEmpty()) {
            HorizontalDivider(color = Ns.line)
            Text("Recent issues", fontWeight = FontWeight.SemiBold, modifier = Modifier.semantics { heading() })
            for (issue in info.recent) {
                Column {
                    val ms = issue.ms?.let { " · $it ms" }.orEmpty()
                    Text("${at(issue.at)} · ${checkLabel(issue.state)}$ms",
                        color = if (issue.state == "unknown") Ns.dim else Ns.amber, fontSize = 14.sp)
                    if (issue.detail.isNotBlank()) Text(issue.detail, color = Ns.dim, fontSize = 14.sp)
                }
            }
        }
        HorizontalDivider(color = Ns.line)
        Text("Incidents", fontWeight = FontWeight.SemiBold, modifier = Modifier.semantics { heading() })
        if (data.incidents.isEmpty()) Text("No incidents recorded.", color = Ns.dim)
        for (incident in data.incidents) {
            Text("${at(incident.start)} – ${incident.end?.let(::at) ?: "Ongoing"}",
                color = if (incident.end == null) Ns.amber else Ns.text, fontSize = 14.sp)
            Text(incident.detail, color = Ns.dim, fontSize = 14.sp)
        }
    }
}

private fun checkLabel(state: String?) = when (state) {
    "failed" -> "Failed"
    "warn" -> "Warning"
    "unknown" -> "Unconfirmed"
    "ok" -> "Passed"
    else -> "No checks"
}

internal fun HistoryDiagnostics.timings(): String {
    val usual = listOfNotNull(medianMs?.let { "Median $it ms" },
        p95Ms?.let { "95% within $it ms" }).joinToString(" · ")
    val peak = peakMs?.let { "Peak $it ms" + peakAt?.let { time -> " · ${at(time)}" }.orEmpty() }
    return listOfNotNull(usual.takeIf { timed > 1 && it.isNotEmpty() }, peak).joinToString("\n")
}

internal fun MonitorHistory.intervalLabel(index: Int, period: Long): String? {
    if (start == null || columns == null || index !in 0 until columns) return null
    val point = points.firstOrNull { column(it.at, period) == index }
    val from = start + index * period / columns
    val to = start + (index + 1) * period / columns
    val peak = point?.ms?.let { " · Peak $it ms" }.orEmpty()
    return "${at(from)}–${hour.withZone(ZoneId.systemDefault()).format(Instant.ofEpochSecond(to))} · ${checkLabel(point?.state)}$peak"
}

@Composable
private fun ResponseGraph(history: MonitorHistory, days: Int, homeMin: Int) {
    val points = history.points
    if (points.isEmpty()) return
    val peak = remember(points) { points.mapNotNull { it.ms }.maxOrNull() }
    val period = days * 86400L
    val end = remember(history, days) {
        history.start?.plus(period) ?: maxOf(System.currentTimeMillis() / 1000, points.maxOf { it.at })
    }
    val label = when {
        peak == null -> "Status · Blue for healthy, amber for issues, gray for unknown"
        history.diagnostics == null -> "Response time · Peak $peak ms"
        else -> "Interval peaks, including manual checks"
    }
    val columns = history.columns?.takeIf { history.start != null }
    var selected by remember(history, days) { mutableIntStateOf(-1) }
    val detail = history.intervalLabel(selected, period)
    val inspect = if (columns == null) Modifier else Modifier.pointerInput(history, days) {
        detectTapGestures { tap ->
            val index = (tap.x / size.width * columns).toInt().coerceIn(0, columns - 1)
            selected = if (selected == index) -1 else index
        }
    }.semantics {
        stateDescription = detail ?: "No interval selected"
        customActions = listOf(
            CustomAccessibilityAction("Previous interval") {
                selected = if (selected <= 0) columns - 1 else selected - 1
                true
            },
            CustomAccessibilityAction("Next interval") {
                selected = (selected + 1) % columns
                true
            },
        )
    }
    Text(label, color = Ns.dim, fontSize = 14.sp)
    Canvas(Modifier.fillMaxWidth().height(if (peak == null) 48.dp else 118.dp).then(inspect).semantics {
        contentDescription = if (peak == null) label else "$label. Amber marks warnings or failures."
    }) {
        fun xAt(at: Long) = (1f - (end - at).toFloat() / period) * size.width
        fun y(ms: Long?) = if (ms == null || peak == null) size.height
            else size.height * (1f - ms.toFloat() / maxOf(peak, 1L))
        if (peak != null) for (i in 0..2) drawLine(Ns.line, Offset(0f, i * size.height / 2), Offset(size.width, i * size.height / 2))
        if (columns != null && selected >= 0) {
            val center = size.width * (selected + 0.5f) / columns
            drawLine(Ns.dim, Offset(center, 0f), Offset(center, size.height), 1.dp.toPx())
        }
        var previous: Offset? = null
        for ((index, point) in points.withIndex()) {
            val x = xAt(point.at)
            if (peak == null) {
                val color = if (point.state == "ok") Ns.blue else Ns.dim
                drawLine(color, Offset(x, 0f), Offset(x, size.height), 1.dp.toPx())
                continue
            }
            if (point.ms == null || point.state == "unknown") {
                previous = null
                continue
            }
            val pos = Offset(x, y(point.ms))
            val color = if (point.state == "ok") Ns.blue else Ns.amber
            if (previous != null && !history.gap(points[index - 1].at, point.at, period, homeMin))
                drawLine(color, previous, pos, 1.5.dp.toPx())
            drawCircle(color, 1.5.dp.toPx(), pos)
            previous = pos
        }
        // An hour of healthy samples can share a pixel with a brief failure.
        for (point in points) {
            if (point.state != "failed" && point.state != "warn") continue
            val x = xAt(point.at)
            if (peak == null) drawLine(Ns.amber, Offset(x, 0f), Offset(x, size.height), 2.dp.toPx())
            else drawCircle(Ns.amber, 2.dp.toPx(), Offset(x, y(point.ms)))
        }
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(if (days == 1) "24 hours ago" else "7 days ago", color = Ns.dim, fontSize = 13.sp)
        if (columns != null && detail == null) Text("Tap to inspect", color = Ns.dim, fontSize = 13.sp)
        Text("Now", color = Ns.dim, fontSize = 13.sp)
    }
    if (detail != null) Text(detail, color = Ns.text, fontSize = 14.sp)
}
