package dev.summitflow.nightshift.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.summitflow.nightshift.alarm.OutageAlarm
import dev.summitflow.nightshift.model.SiteCheck

/** Reuses the foreground inbox feed and its offline snapshot. The server performs all site checks. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MonitoringTab(vm: MainViewModel, ui: ItemsUi, scroll: LazyListState, online: Boolean, current: Boolean) {
    val rows = ui.snapshot?.monitoring
    val change by vm.alertChange.collectAsState()
    val refresh = {
        if (change.error != null) vm.alertChange.value = AlertChange()
        vm.refresh()
    }
    PullToRefreshBox(isRefreshing = ui.refreshing, onRefresh = refresh, modifier = Modifier.fillMaxSize()) {
        LazyColumn(state = scroll, modifier = Modifier.fillMaxSize()) {
            item {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("Site checks", color = Ns.text, fontWeight = FontWeight.SemiBold, fontSize = 20.sp,
                            modifier = Modifier.weight(1f).semantics { heading() })
                        TextButton(onClick = refresh, enabled = online && !ui.refreshing) { Text("Refresh") }
                    }
                    val hint = when {
                        !online && rows.isNullOrEmpty() -> "No site checks are saved on this phone."
                        !online -> "Showing saved checks. You can change alerts after this phone reconnects."
                        ui.snapshot == null && ui.error == null -> "Loading site checks…"
                        rows == null || "Status" in ui.snapshot?.unavailable.orEmpty() ->
                            "No current checks available. Refresh to try again."
                        !current -> "Waiting for current checks before you can change alerts."
                        rows.isEmpty() -> "No sites are being monitored yet."
                        else -> "Alerts go to all paired phones when a check fails or recovers."
                    }
                    Text(hint, color = Ns.dim, fontSize = 14.sp, lineHeight = 20.sp)
                    change.error?.takeIf { current }?.let {
                        Text(it, color = Ns.amber, fontSize = 14.sp, modifier = Modifier.padding(top = 8.dp)
                            .semantics { liveRegion = LiveRegionMode.Polite })
                    }
                }
            }
            items(rows.orEmpty(), key = { it.id }) { row ->
                SiteRow(row, busy = current && change.saving == row.id, current = current, enabled = current && change.saving == null) {
                    vm.setSiteAlerts(row.id, it)
                }
            }
        }
    }
}

@Composable
private fun SiteRow(row: SiteCheck, busy: Boolean, current: Boolean, enabled: Boolean, toggle: (Boolean) -> Unit) {
    val (status, color) = when (row.state) {
        "ok" -> "Passed" to Ns.green
        "warn" -> "Warning" to Ns.amber
        "failed" -> "Check failed" to Ns.red
        "late" -> "Check overdue" to Ns.amber
        "off" -> "Paused" to Ns.dim
        else -> "Unknown" to Ns.dim
    }
    HorizontalDivider(color = Ns.line)
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Column(Modifier.weight(1f)) {
                Text(row.title, color = Ns.text, fontWeight = FontWeight.SemiBold, fontSize = 17.sp,
                    modifier = Modifier.semantics { heading() })
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                    Box(Modifier.size(9.dp).background(if (current) color else Ns.dim, CircleShape))
                    Text(if (current) status else "Saved · $status", color = if (current) Ns.text else Ns.dim, fontSize = 14.sp)
                }
            }
            Column(horizontalAlignment = Alignment.CenterHorizontally) {
                Switch(checked = row.alerts, onCheckedChange = toggle, enabled = enabled,
                    modifier = Modifier.semantics { contentDescription = "Alerts for ${row.title}" })
                Text(if (busy) "Saving…" else "Alerts", color = if (busy) Ns.accent else Ns.dim, fontSize = 12.sp)
            }
        }
        if (row.detail.isNotBlank()) Text(row.detail, color = Ns.text, fontSize = 14.sp, lineHeight = 19.sp)
        val last = row.checkedAt?.let { "Last check ${OutageAlarm.clock(it)}" } ?: "No check recorded"
        val next = row.nextAt?.takeIf { current }?.let { "Due ${OutageAlarm.clock(it)}" }
        Text(listOfNotNull(last, next).joinToString(" · "), color = Ns.dim, fontSize = 13.sp)
    }
}
