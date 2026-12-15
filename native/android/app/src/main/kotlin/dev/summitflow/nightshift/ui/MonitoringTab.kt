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
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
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
import androidx.lifecycle.compose.LifecycleResumeEffect
import dev.summitflow.nightshift.alarm.OutageAlarm
import dev.summitflow.nightshift.model.PhoneCheck
import dev.summitflow.nightshift.model.SiteCheck

/** Phone checks can run independently of the signed feed and never change the saved home results. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MonitoringTab(vm: MainViewModel, ui: ItemsUi, scroll: LazyListState, online: Boolean, current: Boolean) {
    val rows = ui.snapshot?.monitoring
    val unified = ui.snapshot?.builtins != null
    val configured = ui.snapshot?.monitors.orEmpty() + ui.snapshot?.builtins.orEmpty()
    val removed = ui.snapshot?.removedBuiltins.orEmpty()
    var query by rememberSaveable { mutableStateOf("") }
    var selected by rememberSaveable { mutableStateOf(MonitorFilter.ALL) }
    val filter = if (removed.isEmpty() && selected == MonitorFilter.REMOVED) MonitorFilter.ALL else selected
    val candidates = if (filter == MonitorFilter.REMOVED) removed else configured
    val visible = candidates.filter { it.matches(filter, query) }
    val management by vm.monitors.state.collectAsState()
    LaunchedEffect(management.revealId) {
        val id = management.revealId ?: return@LaunchedEffect
        // After a rename, add or restore the saved row may no longer match this view.
        query = ""
        selected = MonitorFilter.ALL
        val index = configured.indexOfFirst { it.id == id }
        scroll.requestScrollToItem(if (index <= 0 || management.error != null) 0 else index + 1)
        vm.monitors.state.compareAndSet(management, management.copy(revealId = null))
    }
    val access = ui.monitorAccess(online)
    val connected = access == MonitorAccess.READY
    management.editor?.let { MonitorEditor(it, management, vm.monitors, access, vm::refresh) }
    management.detail?.let { HistorySheet(it, management, vm.monitors) }
    val change by vm.alertChange.collectAsState()
    val local by vm.phoneChecks.collectAsState()
    LifecycleResumeEffect(vm) {
        vm.openMonitoring()
        onPauseOrDispose { }
    }
    val refresh = {
        if (change.error != null) vm.alertChange.value = AlertChange()
        vm.loadPhoneChecks()
        vm.retryNow()
    }
    PullToRefreshBox(isRefreshing = ui.refreshing, onRefresh = refresh, modifier = Modifier.fillMaxSize()) {
        LazyColumn(state = scroll, modifier = Modifier.fillMaxSize()) {
            item("monitor-heading") {
                val refreshProblem = online && ui.error != null
                MonitorHeading(vm.monitors, management, access, configured.isEmpty(), refreshProblem, refresh)
                if (refreshProblem) RefreshProblem(vm, ui)
                if (!connected && ui.snapshot != null) Text("Saved at ${OutageAlarm.clock(ui.snapshot.fetchedAt)}",
                    color = Ns.dim, fontSize = 14.sp, modifier = Modifier.padding(horizontal = 16.dp))
                if (configured.size > 1 || removed.isNotEmpty() || query.isNotEmpty() || filter != MonitorFilter.ALL) {
                    MonitorFilters(query, filter, removed.size, { query = it }, { selected = it })
                    if (filter == MonitorFilter.REMOVED) Text("Restore a built-in with default settings and alerts off.",
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp), color = Ns.dim, fontSize = 14.sp)
                    if (visible.isEmpty()) Text(when {
                        query.isNotBlank() -> "No matching monitors."
                        filter == MonitorFilter.ATTENTION -> if (connected) "No monitors need attention." else "No issues in the saved results."
                        filter == MonitorFilter.PAUSED -> "No paused monitors."
                        else -> "No active monitors."
                    }, modifier = Modifier.padding(16.dp), color = Ns.dim)
                }
            }
            items(visible, key = { it.id }) { row ->
                if (filter == MonitorFilter.REMOVED) RestoreCard(vm.monitors, management, row, connected)
                else MonitorCard(vm, management, row, connected, local, online)
            }
            // Older Aico servers offer only a read-only Status feed with site alert switches.
            if (unified) return@LazyColumn
            item("phone-checks") {
                HorizontalDivider(color = Ns.line)
                PhoneResults(local, online) { vm.loadPhoneChecks(checkNow = true) }
                HorizontalDivider(color = Ns.line)
            }
            item("home-checks") {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text("From home", color = Ns.text, fontWeight = FontWeight.SemiBold, fontSize = 19.sp,
                            modifier = Modifier.weight(1f).semantics { heading() })
                        if (ui.error == null && !access.offerRefresh) TextButton(onClick = refresh, enabled = online && !ui.refreshing) { Text("Refresh") }
                    }
                    val hint = when {
                        rows == null && online && ui.refreshing -> "Loading home checks…"
                        rows == null || rows.isEmpty() && !current -> "No saved checks from home."
                        !current -> "Saved at ${OutageAlarm.clock(ui.snapshot.fetchedAt)}. Reconnect to Aico to change alerts."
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

internal fun PhoneCheck.resultLabel(): String {
    val result = when (state) {
        "ok" -> "Passed"
        "warn" -> "Warning"
        "failed" -> "Check failed"
        else -> "Couldn’t confirm"
    }
    return elapsedMs?.takeIf { it >= 0 }?.let { "$result · Response $it ms" } ?: result
}

@Composable
private fun PhoneResults(local: PhoneChecksUi, online: Boolean, check: () -> Unit) {
    Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("From this phone", color = Ns.text, fontWeight = FontWeight.SemiBold, fontSize = 19.sp,
                modifier = Modifier.weight(1f).semantics { heading() })
            val enabled = local.canCheck(online)
            OutlinedButton(onClick = check, enabled = enabled) {
                Text(if (local.checking) "Checking…" else "Check from phone", color = if (enabled) Ns.accent else Ns.dim)
            }
        }
        val hint = if (online)
            "Built-in public sites with alerts on are checked when home is unavailable, about every ${OutageAlarm.INTERVAL_MIN} min. Battery Saver doubles this."
        else "This phone is offline. Checks resume when it reconnects."
        Text(hint, color = Ns.dim, fontSize = 14.sp, lineHeight = 20.sp)
        local.error?.let { Text(it, color = Ns.dim, fontSize = 14.sp) }
        Column(Modifier.semantics { liveRegion = LiveRegionMode.Polite }) {
            for (row in local.rows.filter { dev.summitflow.nightshift.net.PhoneSites.supports(it.id) }) {
                val color = when {
                    !online || local.checking || local.error != null -> Ns.dim
                    row.state == "failed" -> Ns.amber
                    row.state == "ok" -> Ns.green
                    else -> Ns.dim
                }
                Text(row.title, color = Ns.text, fontWeight = FontWeight.SemiBold, fontSize = 16.sp,
                    modifier = Modifier.padding(top = 6.dp))
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                    Box(Modifier.size(9.dp).background(color, CircleShape))
                    Text("${row.resultLabel()} · Checked ${OutageAlarm.clock(row.checkedAt)}",
                        color = Ns.dim, fontSize = 14.sp, lineHeight = 20.sp)
                }
                if (row.state != "ok" && row.detail.isNotBlank())
                    Text(row.detail, color = Ns.dim, fontSize = 14.sp, lineHeight = 20.sp)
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
