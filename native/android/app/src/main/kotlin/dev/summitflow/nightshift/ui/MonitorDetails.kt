package dev.summitflow.nightshift.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.summitflow.nightshift.alarm.OutageAlarm
import dev.summitflow.nightshift.model.HistoryPoint
import dev.summitflow.nightshift.model.Monitor
import dev.summitflow.nightshift.model.PhoneCheck
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

private val stamp = DateTimeFormatter.ofPattern("MMM d, HH:mm").withZone(ZoneId.systemDefault())
private fun at(sec: Long) = stamp.format(Instant.ofEpochSecond(sec))

@Composable
internal fun MonitorHeading(
    flow: MonitorFlow, ui: MonitorUi, access: MonitorAccess, empty: Boolean, refresh: () -> Unit,
) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text("My monitors", color = Ns.text, fontWeight = FontWeight.SemiBold, fontSize = 19.sp,
                modifier = Modifier.weight(1f).semantics { heading() })
            if (access.offerRefresh) OutlinedButton(onClick = refresh) { Text("Refresh") }
            else OutlinedButton(onClick = { flow.edit(Monitor()) },
                enabled = access == MonitorAccess.READY && ui.busy == null) { Text("Add monitor") }
        }
        if (access.hint != null || empty) Text(access.hint ?: "Track a website, service port or certificate.",
            color = Ns.dim, fontSize = 14.sp)
        if (ui.detail == null && ui.editor == null) ui.error?.let { Text(it, color = Ns.amber) }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun MonitorCard(
    vm: MainViewModel, ui: MonitorUi, row: Monitor, current: Boolean, local: PhoneCheck?, canCheck: Boolean,
) {
    val action = current && ui.busy == null
    val latest = row.latest
    val status = when {
        !row.enabled -> "Paused"
        latest == null -> "Awaiting first check"
        else -> (if (current) "" else "Saved · ") + latest.resultLabel()
    }
    val color = when {
        !current || !row.enabled -> Ns.dim
        latest?.state == "ok" -> Ns.green
        latest?.state in listOf("failed", "warn") -> Ns.amber
        else -> Ns.dim
    }
    HorizontalDivider(color = Ns.line)
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(row.title, Modifier.weight(1f).semantics { heading() }, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
            TextButton(onClick = { vm.monitors.edit(row) }, enabled = action) { Text("Edit") }
        }
        val labels = listOf(row.project, row.address.takeIf { it != row.title }.orEmpty()).filter { it.isNotBlank() }
        if (labels.isNotEmpty()) Text(labels.joinToString(" · "), color = Ns.dim, fontSize = 14.sp)
        Text(status, color = color, fontSize = 15.sp)
        if (latest != null && row.enabled) {
            Text(listOfNotNull(latest.detail, latest.days?.let { "TLS · $it days" }, OutageAlarm.clock(latest.checkedAt))
                .joinToString(" · "), color = Ns.dim, fontSize = 14.sp)
        }
        val phone = if (row.homeOnly) "Home only" else "Phone ${minutesLabel(row.phoneMin)}"
        val alerts = if (row.alerts) "Alerts on" else "Alerts off"
        Text("Home ${minutesLabel(row.homeMin)} · $phone · $alerts", color = Ns.dim, fontSize = 14.sp)
        if (local != null) Text("Phone · ${local.resultLabel()} · ${OutageAlarm.clock(local.checkedAt)}", fontSize = 14.sp)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            TextButton(onClick = { vm.monitors.run("check", row) }, enabled = action) { Text("Check at home") }
            if (!row.homeOnly) TextButton(onClick = { vm.loadPhoneChecks(true, row.id) }, enabled = canCheck) {
                Text("From phone")
            }
            TextButton(onClick = { vm.monitors.history(row) }, enabled = action) { Text("History") }
        }
        if (local != null && local.state != "ok") Text(local.detail, color = Ns.dim, fontSize = 14.sp)
    }
}

@Composable
internal fun HistorySheet(row: Monitor, ui: MonitorUi, flow: MonitorFlow) {
    MonitorSheet("History", flow::reset, false, ui.error) {
        Text(row.title, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
        MonitorOptions("Home checks", listOf(1, 7), ui.days, { if (it == 1) "24 hours" else "7 days" }) {
            if (ui.days != it && ui.busy == null) flow.history(row, it)
        }
        if (ui.busy != null) Text("Loading history…", color = Ns.dim)
        val data = ui.history ?: return@MonitorSheet
        if (data.points.isEmpty() && data.incidents.isEmpty()) {
            Text("No checks in this period.", color = Ns.dim)
            return@MonitorSheet
        }
        val uptime = data.uptime?.let { "%.2f%% uptime".format(it) } ?: "Uptime unavailable"
        Text("$uptime · ${data.count} scheduled results", color = Ns.text)
        ResponseGraph(data.points, ui.days)
        HorizontalDivider(color = Ns.line)
        Text("Incidents", fontWeight = FontWeight.SemiBold)
        if (data.incidents.isEmpty()) Text("No incidents recorded.", color = Ns.dim)
        for (incident in data.incidents) {
            Text("${at(incident.start)} – ${incident.end?.let(::at) ?: "Ongoing"}",
                color = if (incident.end == null) Ns.amber else Ns.text, fontSize = 14.sp)
            Text(incident.detail, color = Ns.dim, fontSize = 14.sp)
        }
    }
}

@Composable
private fun ResponseGraph(points: List<HistoryPoint>, days: Int) {
    val peak = remember(points) { points.mapNotNull { it.ms }.maxOrNull() }
    if (peak == null) {
        Text("No response times recorded.", color = Ns.dim)
        return
    }
    val end = remember(points) { maxOf(System.currentTimeMillis() / 1000, points.maxOf { it.at }) }
    val period = days * 86400L
    val label = "Response time · Peak $peak ms"
    Text(label, fontSize = 14.sp)
    Canvas(Modifier.fillMaxWidth().height(118.dp).semantics { contentDescription = "$label. Amber marks warnings or failures." }) {
        for (i in 0..2) drawLine(Ns.line, Offset(0f, i * size.height / 2), Offset(size.width, i * size.height / 2))
        var previous: Offset? = null
        for (point in points) {
            val x = (1f - (end - point.at).toFloat() / period) * size.width
            val ms = point.ms
            if (ms == null || point.state == "unknown") {
                if (point.state == "failed") drawCircle(Ns.amber, 2.dp.toPx(), Offset(x, size.height))
                previous = null
                continue
            }
            val pos = Offset(x, size.height * (1f - ms.toFloat() / maxOf(peak, 1L)))
            val color = if (point.state == "ok") Ns.blue else Ns.amber
            previous?.let { drawLine(color, it, pos, 1.5.dp.toPx()) }
            drawCircle(color, 1.5.dp.toPx(), pos)
            previous = pos
        }
    }
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
        Text(if (days == 1) "24 hours ago" else "7 days ago", color = Ns.dim, fontSize = 13.sp)
        Text("Now", color = Ns.dim, fontSize = 13.sp)
    }
}
