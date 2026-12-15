package dev.summitflow.nightshift.ui

import android.app.NotificationManager
import android.content.Intent
import androidx.core.net.toUri
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.PrimaryTabRow
import androidx.compose.material3.Tab
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.produceState
import androidx.compose.runtime.saveable.rememberSaveableStateHolder
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.LifecycleStartEffect
import dev.summitflow.nightshift.BuildConfig
import dev.summitflow.nightshift.R
import dev.summitflow.nightshift.DeviceState
import dev.summitflow.nightshift.alarm.OutageAlarm
import dev.summitflow.nightshift.data.ProbeLog
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.Action
import dev.summitflow.nightshift.model.Health
import dev.summitflow.nightshift.model.Item
import dev.summitflow.nightshift.model.usableActions
import dev.summitflow.nightshift.net.ApiClient
import dev.summitflow.nightshift.net.LiveState
import dev.summitflow.nightshift.push.Channels
import dev.summitflow.nightshift.push.Notifier
import dev.summitflow.nightshift.push.OpenLinkActivity
import dev.summitflow.nightshift.update.Updater

@Composable
fun Screens(
    vm: MainViewModel,
    openItem: String?,
    onItemOpened: () -> Unit,
    shortcut: String?,
    consumeShortcut: () -> Unit,
    openScreen: String?,
    onScreenShown: () -> Unit,
    onRequestNotifications: () -> Unit,
) {
    var route by rememberSaveable { mutableStateOf("main") }
    LaunchedEffect(openItem) {
        if (openItem != null) {
            // A notification can outlive its pairing. Never carry its shortcut through setup.
            if (vm.config.value == null) {
                consumeShortcut()
                route = "main"
            } else {
                route = "item:$openItem"
                // The push can beat the live event when Aico is already open.
                vm.openNotification()
            }
            onItemOpened()
        }
    }
    LaunchedEffect(openScreen) {
        when (openScreen) {
            Notifier.SCREEN_STATUS -> { route = "status"; onScreenShown() }
            Notifier.SCREEN_UPDATE -> { route = "update"; onScreenShown() }
            MainActivity.SCREEN_MONITORING -> {
                route = "main"
                if (vm.config.value == null) onScreenShown()
            }
        }
    }
    // A pairing that just went through lands on Status, where the setup rows to fix are.
    val justPaired by vm.justPaired.collectAsState()
    LaunchedEffect(justPaired) {
        if (justPaired) {
            route = "status"
            vm.justPaired.value = false
            onRequestNotifications()
        }
    }
    val saved = rememberSaveableStateHolder()
    BackHandler(enabled = route != "main") { consumeShortcut(); route = "main" }
    // Reuse the same foreground connection for settings, including after a network change.
    val cfg by vm.config.collectAsState()
    val ui by vm.items.collectAsState()
    val online by vm.phoneOnline.collectAsState()
    LifecycleStartEffect(Unit) {
        val stop = vm.observeNetwork()
        onStopOrDispose { stop() }
    }
    val settings = route == "status" || route == "update"
    val checkKey = settings || route.startsWith("item:a:") || openItem?.startsWith("a:") == true ||
        ui.snapshot?.needsYou?.any { it.mobileApproval } == true
    LifecycleStartEffect(cfg?.deviceId, checkKey && online) {
        if (cfg != null && checkKey && vm.phoneOnline.value) vm.approvals.registration()
        onStopOrDispose { }
    }
    val wantLive = cfg != null
    LifecycleStartEffect(wantLive) {
        if (wantLive) vm.startLive()
        onStopOrDispose { vm.stopLive() }
    }

    Column(Modifier.fillMaxSize().background(Ns.bg).statusBarsPadding().navigationBarsPadding()) {
        TopBar(route, onRoute = { consumeShortcut(); route = it })
        HorizontalDivider(color = Ns.line)
        Box(Modifier.weight(1f)) {
            when {
                settings -> StatusScreen(vm, updateFirst = route == "update")
                route.startsWith("item:") -> androidx.compose.runtime.key(route) {
                    DetailScreen(vm, route.removePrefix("item:"), shortcut.takeIf { openItem == null }, consumeShortcut,
                        onSetup = { consumeShortcut(); route = "status" })
                }
                else -> saved.SaveableStateProvider("inbox") {
                    MainScreen(vm, onOpen = { route = "item:${it.id}" }, onSetup = { route = "status" },
                        openMonitoring = openScreen == MainActivity.SCREEN_MONITORING, onScreenShown = onScreenShown)
                }
            }
        }
    }
}

@Composable
internal fun TopBar(route: String, onRoute: (String) -> Unit) {
    Row(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        if (route == "main") {
            Icon(painterResource(R.drawable.ic_stat), null, tint = Ns.accent, modifier = Modifier.size(27.dp))
            Spacer(Modifier.width(8.dp))
            Text("Aico", color = Ns.text, fontWeight = FontWeight.SemiBold, fontSize = 22.sp,
                modifier = Modifier.weight(1f).semantics { heading() })
            val ctx = LocalContext.current
            TextButton(onClick = { OpenLinkActivity.launchTab(ctx, "${BuildConfig.AICO_ORIGIN}/") },
                modifier = Modifier.semantics { contentDescription = "Open Aico chats in browser" }) { Text("Chats ↗") }
            TextButton(onClick = { onRoute("status") }) { Text("This phone") }
        } else {
            TextButton(onClick = { onRoute("main") }) { Text("Back") }
            Spacer(Modifier.width(12.dp))
            Text(if (route == "status" || route == "update") "This phone" else "Details", color = Ns.text, fontSize = 18.sp,
                fontWeight = FontWeight.SemiBold, modifier = Modifier.semantics { heading() })
        }
    }
}

// ---------------------------------------------------------------- main

private fun clock(sec: Long?): String = if (sec == null || sec <= 0L) "unknown" else OutageAlarm.clock(sec)

@Composable
private fun OfflineLine(ui: ItemsUi) {
    val saved = ui.snapshot?.let { " · Last updated ${clock(it.fetchedAt)}" }.orEmpty()
    Text("This phone is offline$saved", color = Ns.dim, fontSize = 14.sp)
}

private fun healthLine(h: Health?, fetchedAt: Long?, stale: Boolean): String {
    val base = when {
        h == null -> "No word from home yet"
        (h.phoneConfirmedAt ?: 0L) <= 0 -> "Home check ${clock(h.checkedAt)} · No phone confirmation"
        else -> "Home check ${clock(h.checkedAt)} · Phone confirmed ${clock(h.phoneConfirmedAt)}"
    }
    return if (stale && fetchedAt != null) "$base · Saved at ${clock(fetchedAt)}" else base
}

@Composable
private fun LiveLine(state: LiveState, error: String?) {
    when (state) {
        LiveState.Connecting -> Text("Connecting to live updates…", color = Ns.dim, fontSize = 12.sp)
        is LiveState.Down -> {
            val reason = if (state.why == error) "" else " ${state.why}"
            val retry = if (state.retrying) " Retrying…" else " Pull down to reconnect."
            Text("Live updates paused since ${clock(state.since)}.$reason$retry", color = Ns.amber, fontSize = 12.sp)
        }
        is LiveState.Live, LiveState.Off -> Unit
    }
}

/**
 * What the server's health line says beyond [healthLine]: it reads "last check …, phone confirmed …" or
 * "last check …, phone can't buzz: …". Only the parts that aren't the last check or the confirmation are kept.
 */
private fun extraHealthLine(line: String?): String? =
    line?.split(", ")
        ?.filterNot { it.isBlank() || it.startsWith("last check") || it.startsWith("phone confirmed") }
        ?.joinToString(", ")
        ?.takeIf { it.isNotBlank() }

@Composable
private fun PairHint() {
    val ctx = LocalContext.current
    Text("Pair this phone", modifier = Modifier.semantics { heading() }, color = Ns.text, fontWeight = FontWeight.SemiBold, fontSize = 20.sp)
    Text("Get alerts and answer questions here. After pairing, you can set up biometric approvals with your desktop security key.", color = Ns.text)
    Text("In Aico, choose “Pair this phone”, then “Open in the app”.", color = Ns.dim)
    Button(onClick = { OpenLinkActivity.launchTab(ctx, "${BuildConfig.AICO_ORIGIN}/app") }) {
        Text("Open pairing in Aico")
    }
}

@Composable
internal fun RefreshProblem(vm: MainViewModel, ui: ItemsUi) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Text(ui.error ?: "Unavailable · ${ui.snapshot?.unavailable?.joinToString()}", color = Ns.amber,
            fontSize = 14.sp, modifier = Modifier.weight(1f))
        if (ui.error == ApiClient.SIGN_FAILED) {
            val ctx = LocalContext.current
            TextButton(onClick = { OpenLinkActivity.launchTab(ctx, "${BuildConfig.AICO_ORIGIN}/app") }) {
                Text("Check pairing")
            }
        } else TextButton(onClick = vm::retryNow, enabled = !ui.refreshing) { Text("Retry") }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun MainScreen(
    vm: MainViewModel, onOpen: (Item) -> Unit, onSetup: () -> Unit,
    openMonitoring: Boolean, onScreenShown: () -> Unit,
) {
    val cfg by vm.config.collectAsState()
    val online by vm.phoneOnline.collectAsState()
    val ui by vm.items.collectAsState()
    val live by vm.live.collectAsState()
    var tab by rememberSaveable { mutableIntStateOf(0) }
    val needsState = rememberLazyListState()
    val recentState = rememberLazyListState()
    val monitorState = rememberLazyListState()

    if (cfg == null) {
        Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(20.dp), verticalArrangement = Arrangement.spacedBy(14.dp)) {
            Pairing(vm)
        }
        return
    }
    val snap = ui.snapshot
    val partial = !snap?.unavailable.isNullOrEmpty()
    val stale = !online || live !is LiveState.Live || !ui.current
    val firstApproval = if (online) ui.pendingApproval(System.currentTimeMillis() / 1000) else null
    LaunchedEffect(openMonitoring) {
        val monitors = vm.monitors.state.value
        if (openMonitoring) {
            tab = 2
            if (monitors.revealId == null) monitorState.scrollToItem(0)
            onScreenShown()
        }
    }
    LaunchedEffect(firstApproval) {
        // Never dispose a draft when a background approval arrives.
        if (firstApproval != null && !openMonitoring && vm.monitors.state.value.canReveal) {
            tab = 0
            needsState.scrollToItem(0)
        }
    }
    Column(Modifier.fillMaxSize()) {
        PrimaryTabRow(selectedTabIndex = tab, containerColor = Ns.bg, contentColor = Ns.accent) {
            val count = snap?.takeUnless { partial || stale }?.let { " (${it.needsYou.size})" }.orEmpty()
            listOf("Needs you$count", "Unread", "Monitoring").forEachIndexed { index, title ->
                Tab(selected = tab == index, onClick = { tab = index }, unselectedContentColor = Ns.dim,
                    modifier = Modifier.heightIn(min = 48.dp)) {
                    Text(title, fontSize = 14.sp, lineHeight = 18.sp, textAlign = TextAlign.Center,
                        fontWeight = FontWeight.Medium, modifier = Modifier.padding(horizontal = 3.dp, vertical = 6.dp))
                }
            }
        }
        val healthProblem = extraHealthLine(snap?.health?.line).takeUnless { stale }
        // Monitoring labels its independent sources separately. A lost home connection
        // does not prevent the phone from reaching public sites.
        if (tab != 2 && (stale || partial || healthProblem != null || ui.error != null)) Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp)) {
            if (!online) OfflineLine(ui) else {
                if (stale && snap != null) Text("Saved results from ${clock(snap.fetchedAt)}", color = Ns.dim, fontSize = 13.sp)
                healthProblem?.let { Text(it, color = Ns.amber, fontSize = 12.sp) }
                LiveLine(live, ui.error)
                if (ui.error != null || partial && ui.current) RefreshProblem(vm, ui)
            }
        }
        if (tab == 2) {
            MonitoringTab(vm, ui, monitorState, online, ui.monitoringCurrent(online, live))
            return@Column
        }
        val rows = if (tab == 0) snap?.needsYou?.sortedBy { it.grantId == null } else snap?.recent
        PullToRefreshBox(isRefreshing = ui.refreshing, onRefresh = vm::retryNow, modifier = Modifier.weight(1f).fillMaxWidth()) {
            LazyColumn(Modifier.fillMaxSize(), state = if (tab == 0) needsState else recentState) {
                when {
                    rows == null -> item {
                        Note(if (online && ui.error == null) "Loading…" else "No saved list on this phone.")
                        if (online && !ui.refreshing && ui.error == null) TextButton(onClick = vm::refresh) { Text("Refresh") }
                    }
                    rows.isEmpty() -> item {
                        Note(when {
                            stale -> "No items in the saved list."
                            tab != 0 -> "No unread alerts."
                            partial -> "No requests in the sections that loaded."
                            else -> "Nothing needs you."
                        })
                    }
                    else -> items(rows, key = { it.id }) {
                        if (tab == 0 && it.grantId != null) ApprovalCard(vm, it, online && ui.current, onSetup)
                        else RowItem(it, stale, onClick = { onOpen(it) })
                    }
                }
            }
        }
    }
}

@Composable
private fun Note(text: String) {
    Text(text, color = Ns.dim, modifier = Modifier.fillMaxWidth().padding(16.dp))
}

@Composable
private fun RowItem(item: Item, stale: Boolean, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(horizontal = 18.dp, vertical = 14.dp)) {
        Box(Modifier.padding(top = 7.dp).size(8.dp).background(if (stale) Ns.dim else Ns.severity(item.severity), CircleShape))
        Spacer(Modifier.width(12.dp))
        Column(Modifier.weight(1f)) {
            Text(item.title, color = Ns.text, fontWeight = FontWeight.Medium, maxLines = 2, lineHeight = 21.sp, overflow = TextOverflow.Ellipsis)
            if (item.body.isNotBlank()) Text(item.body, color = Ns.dim, fontSize = 14.sp, lineHeight = 19.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
            val time = if (!stale) item.age else item.ts.takeIf { it > 0 }?.let { clock(it) }
            val meta = listOfNotNull(item.severityLabel(), item.state, time).filter { it.isNotBlank() }.joinToString(" · ")
            if (meta.isNotEmpty()) Text(meta, color = Ns.dim, fontSize = 12.sp)
        }
    }
    HorizontalDivider(color = Ns.line)
}

private fun Item.severityLabel() = when (severity) {
    "critical" -> "Critical"
    "warning" -> if (id.startsWith("q:")) null else "Warning"
    else -> null
}

// ---------------------------------------------------------------- detail

@OptIn(ExperimentalMaterial3Api::class)
@Composable
internal fun DetailScreen(vm: MainViewModel, id: String, shortcut: String?, consumeShortcut: () -> Unit, onSetup: () -> Unit) {
    val ui by vm.items.collectAsState()
    val online by vm.phoneOnline.collectAsState()
    val cfg by vm.config.collectAsState()
    val answers by vm.answers.collectAsState()
    val acting by vm.acting.collectAsState()
    val live by vm.live.collectAsState()
    val ctx = LocalContext.current
    val direct = if (id.startsWith("a:")) ui.snapshot?.needsYou?.find { it.id == id } else ui.snapshot?.find(id)
    // Keep the push receipt and trusted browser link as a fallback. A question's
    // signed inbox row uses the ask id, not the delivery id in the notification.
    val pushed by produceState<Item?>(null, id, direct == null) {
        value = if (direct == null && !id.startsWith("a:")) vm.received(id) else null
    }
    val question = pushed?.questionRow(cfg?.origins.orEmpty())
    val current = direct ?: question?.let { ui.snapshot?.find(it) }
    LaunchedEffect(shortcut, ui, online) {
        if (shortcut == id && (!online || vm.items.value.discardShortcut(id))) consumeShortcut()
    }
    if (current?.grantId != null) {
        PullToRefreshBox(isRefreshing = ui.refreshing, onRefresh = vm::retryNow, modifier = Modifier.fillMaxSize()) {
            Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState())) {
                if (!online || ui.error != null || live is LiveState.Down) Column(Modifier.padding(16.dp)) {
                    if (!online) OfflineLine(ui) else {
                        LiveLine(live, ui.error)
                        if (ui.error != null) RefreshProblem(vm, ui)
                    }
                }
                ApprovalCard(vm, current, online && ui.current, onSetup, shortcut == id && !ui.refreshing, consumeShortcut)
            }
        }
        return
    }
    val answer = answers[question ?: Item.rowIdOf(id)]
    val item = current ?: pushed?.takeUnless { question != null && answer != null }
    val incomplete = ui.error != null || !ui.snapshot?.unavailable.isNullOrEmpty()
    if (item == null) {
        Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp)) {
            if (!online) OfflineLine(ui) else if (incomplete) RefreshProblem(vm, ui)
            Note(answer ?: when {
                !online -> "This item isn’t saved on this phone."
                ui.refreshing || !ui.current && ui.error == null -> "Loading…"
                incomplete -> "Couldn’t find this item in the saved list."
                id.startsWith("a:") -> "This request is no longer pending."
                else -> "This item is no longer on the list."
            })
            if (online && !incomplete) TextButton(onClick = vm::retryNow, enabled = !ui.refreshing) { Text("Refresh") }
            if (online && id.startsWith("a:") && answer != null && id.drop(2).matches(Regex("[a-f0-9]{32}"))) {
                TextButton(onClick = { OpenLinkActivity.launchTab(ctx, "${BuildConfig.AICO_ORIGIN}/grants?request=${id.drop(2)}") }) {
                    Text("Check request in Aico")
                }
            }
        }
        return
    }
    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            val saved = !online || current == null || !ui.current || live !is LiveState.Live
            Box(Modifier.width(8.dp).height(8.dp).background(if (saved) Ns.dim else Ns.severity(item.severity)))
            Spacer(Modifier.width(8.dp))
            val age = item.age.takeIf { current != null && ui.current && live is LiveState.Live }
            Text(listOfNotNull(item.severityLabel(), item.state, age, if (item.ts > 0) OutageAlarm.clock(item.ts) else null).joinToString(" · "), color = Ns.dim, fontSize = 12.sp)
        }
        if (!online) OfflineLine(ui) else {
            LiveLine(live, ui.error)
            if (incomplete) RefreshProblem(vm, ui)
        }
        if (current == null) Text("Saved notification", color = Ns.dim, fontSize = 13.sp)
        else if (online && (!ui.current || live !is LiveState.Live)) Text("Saved at ${clock(ui.snapshot?.fetchedAt)}", color = Ns.dim, fontSize = 13.sp)
        Text(item.title, modifier = Modifier.semantics { heading() }, color = Ns.text, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
        if (item.body.isNotBlank()) Text(item.body, color = Ns.text)
        item.detail?.let { Text(it, color = Ns.dim, fontSize = 13.sp, fontFamily = FontFamily.Monospace) }
        if (acting == item.rowId) Text("Sending…", color = Ns.dim)
        else answer?.let { Text(it, color = Ns.accent) }
        val actions = item.usableActions(cfg?.origins ?: emptyList())
        if (actions.size < item.actions.size) Text("Some links are outside this phone’s paired sites.", color = Ns.amber)
        for (a in actions) ActionButton(a, enabled = online && acting == null && (a.url != null || ui.canAct(item))) {
            if (a.url != null) OpenLinkActivity.launchTab(ctx, a.url) else vm.act(item, a.id)
        }
    }
}

/** Key-tier actions (approvals) are filled, everything else outlined. Unknown ids render the same way. */
@Composable
private fun ActionButton(a: Action, enabled: Boolean, onClick: () -> Unit) {
    if (a.tier == "key") Button(onClick = onClick, enabled = enabled, modifier = Modifier.fillMaxWidth()) { Text(a.label) }
    else OutlinedButton(onClick = onClick, enabled = enabled, modifier = Modifier.fillMaxWidth(),
        colors = ButtonDefaults.outlinedButtonColors(contentColor = Ns.text, disabledContentColor = Ns.dim)) { Text(a.label) }
}

// ---------------------------------------------------------------- settings

@Composable
private fun Pairing(vm: MainViewModel) {
    val ctx = LocalContext.current
    val cfg by vm.config.collectAsState()
    val pairing by vm.pairing.collectAsState()
    val pendingLink by vm.confirmPair.collectAsState()
    val pending by vm.pendingPair.collectAsState()
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        when (val p = pairing) {
            PairUi.Working -> Text("Pairing…", color = Ns.accent)
            is PairUi.Failed -> Text(p.message, color = Ns.amber)
            PairUi.Idle -> Unit
        }
        if (pending && pairing != PairUi.Working) {
            if (pairing == PairUi.Idle) Text("Aico hasn’t confirmed the new pairing yet.", color = Ns.amber)
            Button(onClick = vm::checkPairing) { Text("Check pairing") }
            TextButton(onClick = { OpenLinkActivity.launchTab(ctx, "${BuildConfig.AICO_ORIGIN}/app") }) {
                Text("Get a fresh pairing link")
            }
        }
        val c = cfg
        if (c == null) {
            if (!pending && pairing != PairUi.Working) PairHint()
        } else {
            var details by rememberSaveable { mutableStateOf(false) }
            Row(verticalAlignment = Alignment.CenterVertically) {
                val label = if (pending) "Previous pairing saved" else if (c.name.isBlank()) "Paired" else "Paired · ${c.name}"
                Text(label, color = if (pending) Ns.dim else Ns.green, modifier = Modifier.weight(1f))
                TextButton(onClick = { details = !details }) { Text(if (details) "Hide details" else "Pairing details") }
            }
            if (details) {
                KeyValue("Home", c.base)
                KeyValue("Device ID", c.deviceId)
                KeyValue("Allowed links", c.origins.joinToString("\n"))
                TextButton(onClick = { OpenLinkActivity.launchTab(ctx, "${BuildConfig.AICO_ORIGIN}/app") }) {
                    Text("Manage paired phones in Aico ↗")
                }
            }
        }
    }
    val current = cfg
    if (pendingLink != null && current != null) AlertDialog(
        onDismissRequest = { vm.confirmPairLink(false) },
        title = { Text("Replace this phone's pairing?") },
        text = {
            Text(
                "This phone is already paired with ${current.base}" + (if (current.name.isNotBlank()) " as ${current.name}" else "") +
                    ". Replacing it removes this phone’s approval key. You’ll need your desktop security key to set up biometric approvals again."
            )
        },
        confirmButton = { TextButton(onClick = { vm.confirmPairLink(true) }) { Text("Replace pairing") } },
        dismissButton = { TextButton(onClick = { vm.confirmPairLink(false) }) { Text("Keep current") } },
    )
}

@Composable
private fun KeyValue(k: String, v: String) {
    Column {
        Text(k, color = Ns.dim, fontSize = 12.sp)
        Text(v, color = Ns.text, fontFamily = FontFamily.Monospace, fontSize = 13.sp)
    }
}

// ---------------------------------------------------------------- status

/** A failed public check is inconclusive about home. Keep successful and planned results intact. */
internal fun ProbeLog.historyLine(planned: Long?): Pair<String, Boolean> {
    val homeOff = planned != null && at >= planned
    return when {
        homeOk -> "Home OK" to false
        homeOff -> "Home off as planned" to false
        !publicOk -> "Check skipped · Phone connection unconfirmed" to false
        else -> "Home unavailable ($homeNote)" to true
    }
}

@Composable
internal fun StatusScreen(vm: MainViewModel, updateFirst: Boolean = false) {
    val ctx = LocalContext.current
    var tick by remember { mutableIntStateOf(0) }
    LifecycleResumeEffect(Unit) { tick++; onPauseOrDispose { } }
    val cfg by vm.config.collectAsState()
    val online by vm.phoneOnline.collectAsState()
    val status by produceState<Pair<DeviceState, Store.HomeStatus>?>(null, tick, cfg) {
        value = withContext(Dispatchers.IO) { DeviceState.read(ctx) to Store.get(ctx).homeStatus() }
    }
    val (st, home) = status ?: return
    val (probes, outage, planned) = home

    val scroll = androidx.compose.runtime.key(updateFirst) { rememberScrollState() }
    Column(Modifier.fillMaxSize().verticalScroll(scroll).padding(16.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (updateFirst) AppVersion(paired = cfg != null, online = online)
        Pairing(vm)
        HorizontalDivider(color = Ns.line)
        if (cfg != null) {
            val ui by vm.items.collectAsState()
            if (online) {
                ApprovalSettings(vm)
                TextButton(onClick = { OpenLinkActivity.launchTab(ctx, "${BuildConfig.AICO_ORIGIN}/grants#approval-keys") }) {
                    Text("Security keys in Aico ↗")
                }
                HorizontalDivider(color = Ns.line)
                Text(healthLine(ui.snapshot?.health, ui.snapshot?.fetchedAt, !ui.current), fontSize = 13.sp, color = Ns.dim)
            } else {
                OfflineLine(ui)
                Text("Approval settings will refresh when this phone reconnects.", color = Ns.dim)
            }
        }
        Section("Notifications")
        StatusRow(if (st.notifications) "Allowed" else "Android is blocking notifications", st.notifications) {
            if (!st.notifications) TextButton(onClick = {
                ctx.openSettings(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName))
            }) { Text("Open settings") }
        }
        if (cfg != null) TextButton(onClick = { OpenLinkActivity.launchTab(ctx, "${BuildConfig.AICO_ORIGIN}/notifications") }) {
            Text("Choose alerts in Aico")
        }
        // How loud each channel is, is the owner's setting (silent or blocked included), never a fault: shown, not flagged.
        var showChannels by rememberSaveable { mutableStateOf(false) }
        TextButton(onClick = { showChannels = !showChannels }) {
            Text(if (showChannels) "Hide Android channels" else "Android notification channels")
        }
        for (id in Channels.ALL) {
            val imp = st.channels[id]
            if (!showChannels && !(id == Channels.NEEDS_YOU && imp == NotificationManager.IMPORTANCE_NONE)) continue
            StatusRow("${Channels.label(id)} · ${importanceWord(imp)}", good = null) {
                TextButton(modifier = Modifier.semantics { contentDescription = "Open ${Channels.label(id)} settings" }, onClick = {
                    ctx.openSettings(
                        Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                            .putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName).putExtra(Settings.EXTRA_CHANNEL_ID, id)
                    )
                }) { Text("Open") }
            }
        }

        Section("Background activity")
        StatusRow(if (st.batteryUnrestricted) "Unrestricted battery use" else "Battery limits may delay alerts", st.batteryUnrestricted) {
            if (!st.batteryUnrestricted) TextButton(onClick = {
                ctx.openSettings(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, "package:${ctx.packageName}".toUri()))
            }) { Text("Allow") }
        }
        StatusRow(
            if (st.autoRevokeExempt) "Won't be paused when unused" else "Android may pause this app if unused. Turn off \"Pause app activity if unused\".",
            st.autoRevokeExempt,
        ) {
            TextButton(onClick = {
                ctx.openSettings(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, "package:${ctx.packageName}".toUri()))
            }) { Text("App settings") }
        }

        Section("Outage alarm")
        if (cfg == null) Text("Pair this phone to check home.", color = Ns.dim)
        else if (planned != null) Text("Home shut down at ${clock(planned)}. Alerts are paused until it answers.", color = Ns.dim)
        else if (!online) Text("Checks resume when this phone reconnects.", color = Ns.dim)
        else if (probes.isEmpty()) Text("No check yet. Home is checked every ${OutageAlarm.INTERVAL_MIN} minutes.", color = Ns.dim)
        var showChecks by rememberSaveable { mutableStateOf(false) }
        for (p in if (showChecks) probes else probes.take(1)) {
            val (line, failed) = p.historyLine(planned)
            Text("${OutageAlarm.clock(p.at)}  $line", color = if (failed) Ns.amber else Ns.text, fontSize = 13.sp, fontFamily = FontFamily.Monospace)
        }
        if (probes.size > 1) TextButton(onClick = { showChecks = !showChecks }) {
            Text(if (showChecks) "Hide earlier checks" else "Show earlier checks")
        }
        if (planned == null && outage.fails > 0) Text(
            "${outage.fails} failed checks in a row since ${OutageAlarm.clock(outage.firstFailAt)}" + if (outage.alarmed) " · alarm raised" else "",
            color = Ns.amber, fontSize = 13.sp,
        )
        OutlinedButton(onClick = {
            val posted = OutageAlarm.test(ctx)
            Toast.makeText(ctx, if (posted) "Test notification posted." else "Android blocked the test notification.", Toast.LENGTH_LONG).show()
        }) { Text("Test notification", color = Ns.text) }

        if (!updateFirst) AppVersion(paired = cfg != null, online = online)
    }
}

/** Installed build, the last update check word for word, a pending install to confirm, and Check for update. */
@Composable
private fun AppVersion(paired: Boolean, online: Boolean) {
    val confirmation by Updater.confirm.collectAsState()
    val ctx = LocalContext.current
    val u by Updater.state(ctx).collectAsState()
    val checking by Updater.checking.collectAsState()
    Section("App version")
    Text("${BuildConfig.VERSION_NAME} (build ${BuildConfig.VERSION_CODE})", color = Ns.text, fontSize = 14.sp)
    // Advanced Protection refused an update: updates come over USB, which is no error, so normal text.
    val ap = u.blockedCode > 0
    val last = if (u.checkedAt == 0L) "Last update check: never" else "Last update check ${OutageAlarm.clock(u.checkedAt)} · ${u.result}"
    Text(last, color = if (!u.ok) Ns.amber else if (ap) Ns.text else Ns.dim, fontSize = 13.sp)
    if (u.checkedAt != 0L && u.detail.isNotBlank()) Text(u.detail, color = Ns.dim, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
    if (u.pendingCode > BuildConfig.VERSION_CODE) {
        StatusRow("Update ${u.pendingName} is ready.", good = null) {
            TextButton(onClick = { Updater.installPending(ctx) },
                enabled = paired && !checking && (online || confirmation?.code == u.pendingCode)) { Text("Install") }
        }
    }
    if (paired) OutlinedButton(onClick = { Updater.checkNow(ctx, manual = true) }, enabled = online && !checking,
        colors = ButtonDefaults.outlinedButtonColors(contentColor = Ns.text, disabledContentColor = Ns.dim)) {
        Text(if (checking) "Checking…" else "Check for update")
    }
    else Text("Pair this phone to get app updates from home.", color = Ns.dim, fontSize = 13.sp)
}

private fun android.content.Context.openSettings(intent: Intent) {
    try {
        startActivity(intent)
    } catch (_: android.content.ActivityNotFoundException) {
        Toast.makeText(this, "Open Aico in Android app settings.", Toast.LENGTH_LONG).show()
    }
}

private fun importanceWord(i: Int?) = when (i) {
    null -> "unavailable"
    NotificationManager.IMPORTANCE_NONE -> "blocked"
    NotificationManager.IMPORTANCE_MIN -> "minimal"
    NotificationManager.IMPORTANCE_LOW -> "silent"
    NotificationManager.IMPORTANCE_DEFAULT -> "sound"
    NotificationManager.IMPORTANCE_HIGH -> "sound + pop-up"
    else -> "level $i"
}

@Composable
private fun Section(title: String) {
    Text(title, color = Ns.accent, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(top = 8.dp).semantics { heading() })
}

@Composable
private fun StatusRow(text: String, good: Boolean?, trailing: @Composable () -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        if (good != null) {
            Box(Modifier.width(8.dp).height(8.dp).background(if (good) Ns.green else Ns.amber))
            Spacer(Modifier.width(10.dp))
        }
        Text(text, color = Ns.text, modifier = Modifier.weight(1f), fontSize = 14.sp)
        trailing()
    }
}
