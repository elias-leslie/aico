package dev.summitflow.nightshift.ui

import android.app.Application
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.os.Handler
import android.os.Looper
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.summitflow.nightshift.PairFlow
import dev.summitflow.nightshift.data.Config
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.Item
import dev.summitflow.nightshift.model.Monitor
import dev.summitflow.nightshift.model.MonitorList
import dev.summitflow.nightshift.model.ItemsSnapshot
import dev.summitflow.nightshift.model.closedApprovalTags
import dev.summitflow.nightshift.model.PairingException
import dev.summitflow.nightshift.model.PairingParser
import dev.summitflow.nightshift.model.PhoneCheck
import dev.summitflow.nightshift.model.SiteCheck
import dev.summitflow.nightshift.net.Act
import dev.summitflow.nightshift.net.ApiClient
import dev.summitflow.nightshift.model.Origins
import dev.summitflow.nightshift.net.ApiResult
import dev.summitflow.nightshift.net.LiveFeed
import dev.summitflow.nightshift.net.LiveState
import dev.summitflow.nightshift.net.MonitorAlerts
import dev.summitflow.nightshift.net.PhoneConnection
import dev.summitflow.nightshift.net.PhoneSites
import dev.summitflow.nightshift.push.Notifier
import dev.summitflow.nightshift.push.OpenLinkActivity
import java.io.IOException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject

/** [snapshot] is what we last heard (from disk until the first refresh lands); [error] is why the newest try failed. */
data class ItemsUi(
    val snapshot: ItemsSnapshot?,
    val refreshing: Boolean,
    val error: String?,
    val current: Boolean = false,
) {
    /** A cached list, or a stream that lost contact, never authorizes a site preference change. */
    fun monitoringCurrent(online: Boolean, live: LiveState): Boolean =
        online && current && live is LiveState.Live && snapshot?.monitoring != null &&
            !snapshot.unavailable.contains("Status")

    /** A real pending request takes priority over a site notification. */
    fun pendingApproval(now: Long): String? =
        snapshot?.takeIf { current }?.needsYou?.firstOrNull {
            it.grantId != null && (it.ends == null || it.ends > now)
        }?.id

    /** Require a live request to start. Once authenticated, a dropped connection is not a rejection. */
    fun accepts(item: Item, now: Long, authenticated: Boolean = false): Boolean {
        if (!item.mobileApproval || (item.ends ?: 0) <= now || (!current && !authenticated)) return false
        val live = snapshot?.needsYou?.find { it.id == item.id }
        if (live != null) return live.copy(age = item.age) == item
        return authenticated && (!current || snapshot?.unavailable?.contains("approvals") == true)
    }

    fun discardShortcut(id: String): Boolean {
        if (refreshing) return false
        if (!current) return error != null
        return snapshot?.needsYou?.any { it.id == id && it.mobileApproval } != true
    }

    fun canAct(item: Item): Boolean = current && !refreshing && snapshot?.find(item.id) == item
}

sealed interface PairUi {
    data object Idle : PairUi
    data object Working : PairUi
    data class Failed(val message: String) : PairUi
}

data class AlertChange(val saving: String? = null, val error: String? = null)

/** Keep the rest of an older inbox response, without rolling back a locally confirmed switch. */
internal fun ItemsSnapshot.keepConfirmedAlerts(
    before: List<SiteCheck>?, latest: List<SiteCheck>?, response: JsonObject,
): Pair<ItemsSnapshot, JsonObject> =
    if (before != null && latest !== before)
        copy(monitoring = latest) to JsonObject(response - "site_alerts")
    else this to response

data class PhoneChecksUi(
    val rows: List<PhoneCheck> = emptyList(),
    val checking: Boolean = false,
    val targetId: String? = null,
    val error: String? = null,
    val revision: Long = 0,
) {
    fun canCheck(online: Boolean) = online && !checking
    fun forRules(current: Long) = if (revision == current) this else PhoneChecksUi(revision = current)
}

class MainViewModel(app: Application) : AndroidViewModel(app) {
    companion object {
        /** Events come in bursts (one per changed item): re-read once they settle. */
        private const val DEBOUNCE_MS = 400L
    }

    private val store = Store.get(app)
    // Network calls can overlap. Apply their results to disk and memory in one order.
    private val snapshotEdit = Mutex()

    val config = MutableStateFlow<Config?>(store.config())
    val items = MutableStateFlow(ItemsUi(null, false, null))
    val pairing = MutableStateFlow<PairUi>(PairUi.Idle)
    val pendingPair = MutableStateFlow(false)
    /** A pairing link that would replace the current pairing, waiting for the owner's yes. */
    val confirmPair = MutableStateFlow<String?>(null)
    /** Server answers to buttons, by row id. */
    val answers = MutableStateFlow<Map<String, String>>(emptyMap())
    val acting = MutableStateFlow<String?>(null)
    val approvals = ApprovalFlow(this)
    internal val monitors = MonitorFlow(this)
    val alertChange = MutableStateFlow(AlertChange())
    val phoneChecks = MutableStateFlow(PhoneChecksUi())
    /** True right after a pairing went through: the screen moves to Status, then clears it. */
    val justPaired = MutableStateFlow(false)
    /** The live feed (/api/app/stream), held while the lists or an item view show. */
    val live = MutableStateFlow<LiveState>(LiveState.Off)
    val phoneOnline = MutableStateFlow(PhoneConnection.online(app))

    @Volatile private var feed: LiveFeed? = null
    private var wantLive = false
    private var lastEventId: String? = null
    /** A refresh asked for while one was in flight: run once more after it (the event may be newer than its read). */
    private var again = false
    private var pendingRefresh: Job? = null

    init {
        val initial = config.value
        viewModelScope.launch {
            val pending = withContext(Dispatchers.IO) { PairFlow.hasPending(app) }
            if (initial === config.value && pairing.value == PairUi.Idle) pendingPair.value = pending
        }
        if (initial != null) viewModelScope.launch {
            val cached = withContext(Dispatchers.IO) { store.snapshot() }
            if (initial === config.value && items.value.snapshot == null) items.update { it.copy(snapshot = cached) }
        }
    }

    /** Only while the app is visible. Reconnect immediately, without waiting for the old stream's timeout. */
    fun observeNetwork(): () -> Unit {
        val app = getApplication<Application>()
        val manager = app.getSystemService(ConnectivityManager::class.java)
        var active = manager.activeNetwork
        fun update(network: Network?, online: Boolean) {
            if (phoneOnline.value == online && active == network) return
            // A direct switch from Wi-Fi to mobile data can skip the offline state entirely.
            active = network
            disconnect()
            ApiClient.networkChanged()
            phoneOnline.value = online
            if (online && wantLive) startLive()
            if (online && approvals.state.value.error != null) approvals.registration()
        }
        // Android's activeNetwork query can still return the old connection during onLost.
        // Use the event itself, including the capabilities of a replacement network.
        val callback = object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) =
                update(network, PhoneConnection.usable(caps))
            override fun onLost(network: Network) {
                if (active == network) update(null, false)
            }
        }
        manager.registerDefaultNetworkCallback(callback, Handler(Looper.getMainLooper()))
        update(manager.activeNetwork, PhoneConnection.online(app))
        return { manager.unregisterNetworkCallback(callback) }
    }

    /** The lists or an item view came up: hold the live feed. Main thread. */
    fun startLive() {
        wantLive = true
        if (feed != null || !phoneOnline.value) return
        val cfg = config.value ?: return
        // Fetch immediately, in parallel with the stream. A reconnect still needs a fresh list.
        var initial = true
        lateinit var f: LiveFeed
        f = LiveFeed(
            open = { ApiClient(cfg).openStream("/api/app/stream", it) },
            onEvent = {
                if (it.type in LiveFeed.REFRESH_ON && !(initial && it.type == "hello")) requestRefresh(f)
                initial = false
            },
            onState = { state ->
                if (state is LiveState.Down) initial = false
                viewModelScope.launch {
                    if (feed !== f) return@launch
                    // A reconnected feed gets a fresh list on hello before saved results are current.
                    if (state is LiveState.Live && live.value is LiveState.Down)
                        items.update { it.copy(current = false) }
                    live.value = state
                }
            },
            lastEventId = lastEventId,
        )
        feed = f
        refresh()
        viewModelScope.launch(Dispatchers.IO) { f.run() }
    }

    /** They left the screen (or the app left the foreground): drop the feed. Main thread. */
    fun stopLive() {
        wantLive = false
        disconnect()
    }

    private fun disconnect() {
        val f = feed ?: return
        feed = null
        items.update { it.copy(current = false, refreshing = false, error = null) }
        pendingRefresh?.cancel()
        again = false
        lastEventId = f.lastEventId
        f.stop()
        live.value = LiveState.Off
    }

    override fun onCleared() = stopLive()

    /** One check on entry or resume, sharing any existing inbox read or queued live update. */
    internal fun openMonitoring() {
        loadPhoneChecks()
        if (feed != null && pendingRefresh?.isActive != true &&
            items.value.needsMonitorRefresh(phoneOnline.value, live.value)) refresh()
    }

    fun openNotification() {
        // A cold start already launched its read. On a foreground tap, fetch even if SSE is down.
        if (feed != null && (items.value.current || !items.value.refreshing)) refresh()
    }

    /** A manual refresh can wake a disconnected feed without replaying any owner action. */
    fun retryNow() {
        if (!phoneOnline.value) return
        if (approvals.state.value.error != null) approvals.registration()
        if (wantLive && live.value is LiveState.Down) {
            disconnect()
            startLive()
        } else refresh()
    }

    /** From the feed (any thread): re-read the list once a burst of events settles. */
    private fun requestRefresh(source: LiveFeed) {
        viewModelScope.launch {
            if (feed !== source || pendingRefresh?.isActive == true) return@launch
            pendingRefresh = launch { delay(DEBOUNCE_MS); refresh() }
        }
    }

    fun refresh() {
        val cfg = config.value ?: return
        if (!phoneOnline.value) return
        // An answer can finish after onStop. The next foreground feed owns the next read.
        val source = feed ?: return
        if (items.value.refreshing) { again = true; return }
        again = false
        val before = items.value.snapshot?.monitoring
        val request = store.beginSettingsRead()
        items.update { it.copy(refreshing = true) }
        viewModelScope.launch {
            var superseded = false
            val (delivered, response) = withContext(Dispatchers.IO) {
                // A push arriving after this read can be newer than the server's response.
                val now = System.currentTimeMillis() / 1000
                val received = store.received().filter { it.approvalId != null && (it.ends == null || it.ends > now) }
                received to ApiClient(cfg).get("/api/app/items")
            }
            snapshotEdit.withLock {
                if (cfg !== config.value || source !== feed) return@launch
                val latest = items.value.snapshot?.monitoring
                val result = when (response) {
                    is ApiResult.Err -> ItemsUi(null, false, response.message)
                    is ApiResult.Ok -> withContext(Dispatchers.IO) {
                        val parsed = try {
                            ItemsSnapshot.parse(response.json, System.currentTimeMillis() / 1000)
                        } catch (_: IllegalArgumentException) {
                            return@withContext ItemsUi(null, false, "Couldn’t read the list from home.")
                        }
                        val (fresh, settings) = parsed.keepConfirmedAlerts(before, latest, response.json)
                        val current = items.value.snapshot
                        superseded = !store.updateLocalAlerts(cfg.deviceId, settings, request) &&
                            store.config()?.deviceId == cfg.deviceId
                        val snap = if (superseded) fresh.copy(
                            monitoring = latest,
                            monitors = current?.monitors, builtins = current?.builtins,
                            removedBuiltins = current?.removedBuiltins.orEmpty(),
                        ) else fresh
                        if (cfg === config.value && delivered.isNotEmpty()) runCatching {
                            Notifier.cancel(getApplication(), snap.closedApprovalTags(delivered))
                        }
                        try {
                            store.saveSnapshot(snap, cfg.deviceId)
                            ItemsUi(snap, false, null)
                        } catch (_: IOException) {
                            ItemsUi(snap, false, "Couldn’t save this list for offline use.")
                        }
                    }
                }
                if (cfg !== config.value || source !== feed) return@launch
                if (phoneChecks.value.revision != store.monitorRevision) loadPhoneChecks()
                items.update {
                    result.copy(snapshot = result.snapshot ?: it.snapshot, current = result.snapshot != null && phoneOnline.value)
                }
            }
            // A newer health reply has the rules but not the full list or its latest observations.
            if (again || superseded) refresh()
        }
    }

    internal suspend fun installMonitors(cfg: Config, rows: MonitorList): Boolean = snapshotEdit.withLock {
        if (cfg !== config.value) return@withLock false
        val updated = items.value.snapshot?.copy(
            monitors = rows.monitors, builtins = rows.builtins, removedBuiltins = rows.removedBuiltins,
        ) ?: return@withLock false
        val saved = withContext(Dispatchers.IO) {
            try {
                store.saveMonitors(cfg.deviceId, rows.monitors, builtins = rows.builtins)
                store.saveSnapshot(updated, cfg.deviceId)
                true
            } catch (_: IOException) { false }
        }
        if (cfg === config.value) {
            phoneChecks.update { it.forRules(store.monitorRevision) }
            items.update { it.copy(snapshot = updated) }
        }
        saved
    }

    /** Opening Monitoring only reads the last local run. An explicit tap checks public sites directly. */
    fun loadPhoneChecks(checkNow: Boolean = false, id: String? = null) {
        val cfg = config.value ?: return
        val revision = store.monitorRevision
        val before = phoneChecks.value.forRules(revision)
        if (before.checking || (checkNow && !phoneOnline.value)) return
        val shown: Monitor? = if (checkNow && id != null) {
            val snapshot = items.value.snapshot ?: return
            snapshot.monitors?.find { it.id == id } ?: snapshot.builtins?.find { it.id == id } ?: return
        } else null
        phoneChecks.value = if (checkNow) before.copy(checking = true, error = null, targetId = id) else before
        val pending = phoneChecks.value
        viewModelScope.launch {
            val rows = withContext(Dispatchers.IO) {
                try {
                    val app = getApplication<Application>()
                    if (checkNow) PhoneSites.run(app, shown, revision) else PhoneSites.latest(app)
                } catch (_: Exception) {
                    null
                }
            }
            // A delayed cache read must not replace a manual result or a new pairing.
            if (cfg !== config.value || phoneChecks.value !== pending) return@launch
            if (revision != store.monitorRevision) {
                loadPhoneChecks()
                return@launch
            }
            phoneChecks.value = when {
                rows == null || checkNow && rows.isEmpty() ->
                    before.copy(targetId = id, error = if (checkNow) "Couldn’t confirm this check from the phone." else "Couldn’t read saved phone checks.")
                else -> PhoneChecksUi(rows, revision = revision)
            }
        }
    }

    fun setSiteAlerts(id: String, enabled: Boolean) {
        val cfg = config.value ?: return
        val source = feed ?: return
        val ui = items.value
        val row = ui.snapshot?.monitoring?.find { it.id == id } ?: return
        if (!ui.monitoringCurrent(phoneOnline.value, live.value) || alertChange.value.saving != null || row.alerts == enabled) return
        alertChange.value = AlertChange(saving = id)
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) { MonitorAlerts.save(id, enabled, ApiClient(cfg)::post) }
            if (cfg !== config.value) return@launch
            if (result.rows == null) {
                alertChange.value = AlertChange(error = result.error.takeIf { source === feed })
                refresh()
                return@launch
            }
            // A confirmed reply already contains the current rows. The live feed handles later updates.
            snapshotEdit.withLock {
                if (cfg !== config.value) return@launch
                val snapshot = items.value.snapshot
                if (snapshot == null || (source !== feed && snapshot !== ui.snapshot)) {
                    alertChange.value = AlertChange()
                    return@launch
                }
                // If the live refresh arrived first, keep its newer site observations.
                val rows = if (snapshot === ui.snapshot) result.rows else snapshot.monitoring?.map {
                    if (it.id == id) it.copy(alerts = enabled) else it
                }
                val updated = snapshot.copy(monitoring = rows)
                val error = withContext(Dispatchers.IO) {
                    store.saveSiteChoice(cfg.deviceId, id, enabled)
                    try {
                        if (updated != snapshot) store.saveSnapshot(updated, cfg.deviceId)
                        null
                    } catch (_: IOException) {
                        "Couldn’t save this list for offline use."
                    }
                }
                if (cfg !== config.value) return@launch
                items.update { if (it.snapshot === snapshot) it.copy(snapshot = updated) else it }
                alertChange.value = AlertChange(error = error)
            }
        }
    }

    suspend fun received(id: String): Item? = withContext(Dispatchers.IO) { store.findReceived(id) }

    fun act(item: Item, action: String) {
        if (acting.value != null || !phoneOnline.value || !items.value.canAct(item)) return
        val cfg = config.value ?: return
        acting.value = item.rowId
        viewModelScope.launch {
            try {
                val a = withContext(Dispatchers.IO) { Act.run(getApplication(), item, action) }
                if (cfg !== config.value) return@launch
                answers.value = mapOf(item.rowId to a.text)
                a.openUrl?.takeIf { Origins.allowed(it, cfg.origins) }?.let {
                    OpenLinkActivity.launchTab(getApplication(), it)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                if (cfg === config.value) answers.value = mapOf(item.rowId to Act.UNCONFIRMED)
            } finally {
                if (cfg === config.value) {
                    acting.value = null
                    items.update { it.copy(current = false) }
                    refresh()
                }
            }
        }
    }

    /** A tapped pairing link: pair straight away when unpaired, ask first when a pairing exists. */
    fun pairLink(p: String?) {
        if (pairing.value == PairUi.Working) return
        val link = try { PairingParser.parse(p); p!! } catch (e: PairingException) {
            pairing.value = PairUi.Failed(e.message ?: "The pairing link is damaged.")
            return
        }
        if (store.config() == null) pair(link) else confirmPair.value = link
    }

    fun confirmPairLink(yes: Boolean) {
        val p = confirmPair.value ?: return
        confirmPair.value = null
        if (yes) pair(p)
    }

    fun checkPairing() { if (pendingPair.value) pair(null) }

    private fun pair(p: String?) {
        if (pairing.value == PairUi.Working) return
        pairing.value = PairUi.Working
        viewModelScope.launch {
            val err = withContext(Dispatchers.IO) {
                if (p == null) PairFlow.resume(getApplication()) else PairFlow.run(getApplication(), p)
            }
            pendingPair.value = withContext(Dispatchers.IO) { PairFlow.hasPending(getApplication()) }
            pairing.value = if (err == null) PairUi.Idle else PairUi.Failed(err)
            if (err == null) {
                config.value = withContext(Dispatchers.IO) { store.config() }
                alertChange.value = AlertChange()
                phoneChecks.value = PhoneChecksUi()
                monitors.reset()
                approvals.state.value = ApprovalState()
                items.value = ItemsUi(null, false, null)
                answers.value = emptyMap()
                acting.value = null
                // a running feed belongs to the old pairing: start over with the new keys
                val wasLive = wantLive
                stopLive()
                lastEventId = null
                if (wasLive) startLive()
                justPaired.value = true
            }
        }
    }

    fun unpair() {
        if (pairing.value == PairUi.Working) return
        stopLive()
        lastEventId = null
        PairFlow.unpair(getApplication())
        pendingPair.value = false
        config.value = null
        alertChange.value = AlertChange()
        phoneChecks.value = PhoneChecksUi()
        monitors.reset()
        approvals.state.value = ApprovalState()
        items.value = ItemsUi(null, false, null)
        pairing.value = PairUi.Idle
    }
}
