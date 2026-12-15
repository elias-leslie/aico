package dev.summitflow.nightshift.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.summitflow.nightshift.model.Monitor

@Composable
internal fun MonitorSheet(
    title: String, close: () -> Unit, busy: Boolean, error: String?, action: @Composable () -> Unit = {},
    content: @Composable () -> Unit,
) {
    Dialog(onDismissRequest = { if (!busy) close() }, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Surface(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding().imePadding(), color = Ns.bg) {
            Column {
                Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
                    TextButton(onClick = close, enabled = !busy) { Text("Close") }
                    Text(title, Modifier.weight(1f).padding(horizontal = 8.dp).semantics { heading() },
                        fontWeight = FontWeight.SemiBold, fontSize = 18.sp)
                    action()
                }
                HorizontalDivider(color = Ns.line)
                error?.let { Text(it, color = Ns.amber, modifier = Modifier.padding(16.dp)) }
                Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)) { content() }
            }
        }
    }
}

@Composable
private fun Setting(label: String, enabled: Boolean, set: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().toggleable(enabled, role = Role.Switch, onValueChange = set),
        verticalAlignment = Alignment.CenterVertically) {
        Text(label, Modifier.weight(1f))
        Switch(checked = enabled, onCheckedChange = null)
    }
}

@Composable
internal fun MonitorChip(selected: Boolean, label: String, choose: () -> Unit) {
    FilterChip(selected, onClick = choose, label = { Text(label) },
        colors = FilterChipDefaults.filterChipColors(labelColor = Ns.text,
            selectedContainerColor = Ns.accent.copy(alpha = .16f), selectedLabelColor = Ns.amber))
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun <T> MonitorOptions(label: String, values: List<T>, current: T, text: (T) -> String, choose: (T) -> Unit) {
    Column {
        Text(label, color = Ns.text, fontWeight = FontWeight.Medium)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(7.dp)) {
            for (value in values) MonitorChip(current == value, text(value)) { choose(value) }
        }
    }
}

@Composable
private fun Field(label: String, text: String, numeric: Boolean = false, hint: String = "", change: (String) -> Unit) {
    OutlinedTextField(text, { value -> if (!numeric || value.all(Char::isDigit)) change(value) },
        Modifier.fillMaxWidth(), label = { Text(label) }, singleLine = true, placeholder = { Text(hint) },
        keyboardOptions = KeyboardOptions(keyboardType = if (numeric) KeyboardType.Number else KeyboardType.Text,
            autoCorrectEnabled = false))
}

internal fun minutesLabel(minutes: Int): String = when (minutes) {
    0 -> "Off"
    60 -> "1 hr"
    else -> "$minutes min"
}

@Composable
internal fun MonitorEditor(
    initial: Monitor, ui: MonitorUi, flow: MonitorFlow, access: MonitorAccess, refresh: () -> Unit,
) {
    val connected = access == MonitorAccess.READY
    var kind by rememberSaveable { mutableStateOf(initial.kind) }
    var target by rememberSaveable { mutableStateOf(initial.target) }
    var title by rememberSaveable { mutableStateOf(initial.title) }
    var project by rememberSaveable { mutableStateOf(initial.project) }
    var port by rememberSaveable { mutableStateOf((initial.port ?: 443).toString()) }
    var privateNetwork by rememberSaveable { mutableStateOf(initial.privateNetwork) }
    var homeMin by rememberSaveable { mutableStateOf(initial.homeMin) }
    var phoneMin by rememberSaveable { mutableStateOf(initial.phoneMin) }
    var enabled by rememberSaveable { mutableStateOf(initial.enabled) }
    var alerts by rememberSaveable { mutableStateOf(initial.alerts) }
    var recovery by rememberSaveable { mutableStateOf(initial.recovery) }
    var slow by rememberSaveable { mutableStateOf(initial.slowMs.toString()) }
    var cert by rememberSaveable { mutableStateOf(initial.certDays.toString()) }
    var failures by rememberSaveable { mutableStateOf(initial.failures.toString()) }
    var contains by rememberSaveable { mutableStateOf(initial.contains) }
    var advanced by rememberSaveable { mutableStateOf(false) }
    var remove by rememberSaveable { mutableStateOf(false) }
    var warning by rememberSaveable { mutableStateOf<String?>(null) }

    val builtin = initial.builtin
    val web = kind == "web"
    val http = web && target.trim().startsWith("http://", true)
    val homeOnly = privateNetwork || http || builtin?.phone == false
    val tls = kind != "tcp" && !http
    val creating = initial.id.isEmpty()
    val changedTarget = !creating && (initial.kind != kind || initial.target != target.trim() ||
        initial.privateNetwork != privateNetwork || !web && initial.port != port.toIntOrNull())
    val busy = ui.busy != null
    fun save() {
        if (builtin != null) {
            flow.run("save", initial.copy(title = title.trim(), project = project.trim(), enabled = enabled,
                alerts = alerts, recovery = recovery, homeMin = homeMin, phoneMin = if (homeOnly) 0 else phoneMin))
            return
        }
        warning = when {
            target.isBlank() -> "Enter an address."
            !web && port.toIntOrNull() !in 1..65535 -> "Enter a port from 1 to 65535."
            failures.toIntOrNull() !in 1..10 -> "Use 1 to 10 checks before an alert."
            slow.toIntOrNull() !in 0..60000 -> "Use a response limit from 0 to 60000 ms."
            tls && cert.toIntOrNull() !in 0..365 -> "Use a certificate warning from 0 to 365 days."
            else -> null
        }
        if (warning != null) return
        flow.run("save", initial.copy(kind = kind, target = target.trim(), title = title.trim(), project = project.trim(),
            port = if (web) null else port.toInt(), privateNetwork = privateNetwork, enabled = enabled,
            homeMin = homeMin, phoneMin = if (homeOnly) 0 else phoneMin, alerts = alerts, recovery = recovery,
            failures = failures.toInt(), slowMs = slow.toInt(), certDays = if (tls) cert.toInt() else 0,
            contains = if (web) contains else ""))
    }
    val error = when {
        !connected -> access.hint
        warning != null || ui.error != null -> warning ?: ui.error
        changedTarget -> "Changing the check type, address, port or network starts a new history. Add a separate monitor to keep the old history."
        else -> null
    }
    MonitorSheet(if (creating) "New monitor" else "Edit monitor", flow::reset, busy, error, action = {
        if (access.offerRefresh) Button(onClick = refresh) { Text("Refresh") }
        else Button(onClick = ::save, enabled = connected && !busy) { Text(if (busy) "Saving…" else "Save") }
    }) {
        if (builtin == null) {
            MonitorOptions("Check", Monitor.kinds, kind, {
                when (it) { "web" -> "Website"; "tcp" -> "TCP port"; else -> "TLS" }
            }) { kind = it }
            Field(if (web) "URL, hostname or IP" else "Hostname or IP", target,
                hint = if (web) "https://example.org/health" else "service.example.org") { target = it }
            if (!web) Field("Port", port, numeric = true) { port = it }
        } else {
            Text(initial.target, fontWeight = FontWeight.SemiBold)
            Text(builtin.description, color = Ns.dim, fontSize = 14.sp)
        }
        Field("Name (optional)", title) { title = it }
        if (builtin == null) {
            Setting("Private network", privateNetwork) { privateNetwork = it }
            MonitorOptions("Home interval", Monitor.homeMinutes, homeMin, ::minutesLabel) { homeMin = it }
        } else {
            Field("Project (optional)", project) { project = it }
            MonitorOptions("History interval", Monitor.homeMinutes.filter { it >= builtin.intervalMin },
                homeMin, ::minutesLabel) { homeMin = it }
            Text(if (builtin.paused) "Source paused. Charts will update when the Status check resumes."
                else "Status checks every ${minutesLabel(builtin.intervalMin)}. The chart groups results but keeps each incident.",
                color = Ns.dim, fontSize = 14.sp)
        }
        if (builtin?.phone == true && !initial.phoneSupported) {
            Text("Update the Aico app to run this check from your phone.", color = Ns.dim, fontSize = 14.sp)
        } else if (!homeOnly) {
            MonitorOptions("Phone fallback", Monitor.phoneMinutes, phoneMin, ::minutesLabel) { phoneMin = it }
            val scope = if (builtin != null) "Checks the public homepage" else "Checks this service"
            Text("$scope only when Aico is unreachable. Battery Saver doubles the interval.", color = Ns.dim, fontSize = 14.sp)
        } else if (builtin == null) {
            Text("Only home systems check private addresses and HTTP sites.", color = Ns.dim)
        } else {
            Text("This check runs at home. You can still get alerts on your phone.", color = Ns.dim, fontSize = 14.sp)
        }
        Setting("Send phone alerts", alerts) { alerts = it }
        Setting("Notify on recovery", recovery) { recovery = it }
        Setting(if (builtin == null) "Scheduled checks" else "Track results", enabled) { enabled = it }
        HorizontalDivider(color = Ns.line)
        if (builtin == null) TextButton(onClick = { advanced = !advanced }) {
            Text(if (advanced) "Hide advanced settings" else "Advanced settings")
        }
        if (advanced && builtin == null) {
            Field("Project (optional)", project) { project = it }
            Field("Checks before alert (1–10)", failures, numeric = true) { failures = it }
            Field("Slow response at home (ms)", slow, numeric = true) { slow = it }
            if (tls) Field("Certificate warning (days)", cert, numeric = true) { cert = it }
            Text("Use 0 to disable a warning.", color = Ns.dim, fontSize = 14.sp)
            if (web) {
                Field("Expected text (optional)", contains) { contains = it }
                Text("Matches exact text in the first 64 KiB.", color = Ns.dim, fontSize = 14.sp)
            }
        }
        if (!creating) TextButton(onClick = { remove = true }, enabled = !busy && connected) {
            Text("Remove monitor", color = Ns.amber)
        }
    }
    if (remove) AlertDialog(onDismissRequest = { remove = false }, title = { Text("Remove ${initial.title}?") },
        text = {
            Text(if (builtin == null) "Aico will stop checking this monitor and remove its history."
                else "Aico will remove the history and turn off alerts. The Status check keeps running. You can restore this monitor with its default settings.")
        },
        confirmButton = { TextButton(onClick = { remove = false; flow.run("delete", initial) }) { Text("Remove") } },
        dismissButton = { TextButton(onClick = { remove = false }) { Text("Cancel") } })
}
