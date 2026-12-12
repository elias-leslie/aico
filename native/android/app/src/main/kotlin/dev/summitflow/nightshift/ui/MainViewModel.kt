package dev.summitflow.nightshift.ui

import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import dev.summitflow.nightshift.PairFlow
import dev.summitflow.nightshift.data.Config
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.Item
import dev.summitflow.nightshift.model.ItemsSnapshot
import dev.summitflow.nightshift.model.PairingException
import dev.summitflow.nightshift.model.PairingParser
import dev.summitflow.nightshift.net.Act
import dev.summitflow.nightshift.net.ApiClient
import dev.summitflow.nightshift.model.Origins
import dev.summitflow.nightshift.net.ApiResult
import dev.summitflow.nightshift.net.LiveFeed
import dev.summitflow.nightshift.net.LiveState
import dev.summitflow.nightshift.push.OpenLinkActivity
import java.io.IOException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** [snapshot] is what we last heard (from disk until the first refresh lands); [error] is why the newest try failed. */
data class ItemsUi(
    val snapshot: ItemsSnapshot?,
    val refreshing: Boolean,
    val error: String?,
    val current: Boolean = false,
)

sealed interface PairUi {
    data object Idle : PairUi
    data object Working : PairUi
    data class Failed(val message: String) : PairUi
}

class MainViewModel(app: Application) : AndroidViewModel(app) {
    companion object {
        /** Events come in bursts (one per changed item): re-read once they settle. */
        private const val DEBOUNCE_MS = 400L
    }

    private val store = Store.get(app)

    val config = MutableStateFlow<Config?>(store.config())
    val items = MutableStateFlow(ItemsUi(null, false, null))
    val pairing = MutableStateFlow<PairUi>(PairUi.Idle)
    /** A pairing link that would replace the current pairing, waiting for the owner's yes. */
    val confirmPair = MutableStateFlow<String?>(null)
    /** Server answers to buttons, by row id. */
    val answers = MutableStateFlow<Map<String, String>>(emptyMap())
    val acting = MutableStateFlow<String?>(null)
    /** True right after a pairing went through: the screen moves to Status, then clears it. */
    val justPaired = MutableStateFlow(false)
    /** The live feed (/api/app/stream), held while the lists or an item view show. */
    val live = MutableStateFlow<LiveState>(LiveState.Off)

    @Volatile private var feed: LiveFeed? = null
    private var lastEventId: String? = null
    /** A refresh asked for while one was in flight: run once more after it (the event may be newer than its read). */
    private var again = false
    private var pendingRefresh: Job? = null

    init {
        val initial = config.value
        if (initial != null) viewModelScope.launch {
            val cached = withContext(Dispatchers.IO) { store.snapshot() }
            if (initial === config.value && items.value.snapshot == null) items.update { it.copy(snapshot = cached) }
        }
    }

    /** The lists or an item view came up: hold the live feed. Main thread. */
    fun startLive() {
        if (feed != null) return
        val cfg = config.value ?: return
        // The stream sends hello on connect. Read once on hello (or the first failure if
        // streaming is unavailable), not once each for creation, resume and hello.
        var first = true
        lateinit var f: LiveFeed
        f = LiveFeed(
            open = { ApiClient(cfg).openStream("/api/app/stream", it) },
            onEvent = { if (it.type in LiveFeed.REFRESH_ON) requestRefresh(f) },
            onState = { state ->
                if (feed === f) live.value = state
                if (first && state is LiveState.Down) requestRefresh(f)
                if (state !is LiveState.Connecting) first = false
            },
            lastEventId = lastEventId,
        )
        feed = f
        viewModelScope.launch(Dispatchers.IO) { f.run() }
    }

    /** They left the screen (or the app left the foreground): drop the feed. Main thread. */
    fun stopLive() {
        val f = feed ?: return
        feed = null
        items.update { it.copy(current = false) }
        pendingRefresh?.cancel()
        again = false
        lastEventId = f.lastEventId
        f.stop()
        live.value = LiveState.Off
    }

    override fun onCleared() = stopLive()

    /** From the feed (any thread): re-read the list once a burst of events settles. */
    private fun requestRefresh(source: LiveFeed) {
        viewModelScope.launch {
            if (feed !== source || pendingRefresh?.isActive == true) return@launch
            pendingRefresh = launch { delay(DEBOUNCE_MS); refresh() }
        }
    }

    fun refresh() {
        val cfg = config.value ?: return
        if (items.value.refreshing) { again = true; return }
        again = false
        items.update { it.copy(refreshing = true) }
        viewModelScope.launch {
            val result = withContext(Dispatchers.IO) {
                when (val r = ApiClient(cfg).get("/api/app/items")) {
                    is ApiResult.Err -> ItemsUi(null, false, r.message)
                    is ApiResult.Ok -> try {
                        val snap = ItemsSnapshot.parse(r.json, System.currentTimeMillis() / 1000)
                        try {
                            store.updateLocalAlerts(cfg.deviceId, r.json)
                            store.saveSnapshot(snap, cfg.deviceId)
                            ItemsUi(snap, false, null)
                        } catch (_: IOException) {
                            ItemsUi(snap, false, "Couldn’t save this list for offline use.")
                        }
                    } catch (_: IllegalArgumentException) {
                        ItemsUi(null, false, "Couldn’t read the list from home.")
                    }
                }
            }
            if (cfg !== config.value) return@launch
            items.update { result.copy(snapshot = result.snapshot ?: it.snapshot, current = result.snapshot != null) }
            if (again) refresh()
        }
    }

    suspend fun received(id: String): Item? = withContext(Dispatchers.IO) { store.findReceived(id) }

    fun act(item: Item, action: String) {
        if (acting.value != null) return
        val cfg = config.value ?: return
        acting.value = item.rowId
        viewModelScope.launch {
            val a = withContext(Dispatchers.IO) { Act.run(getApplication(), item, action) }
            if (cfg !== config.value) return@launch
            answers.value = mapOf(item.rowId to if (a.ok) a.text else "Couldn’t send that. ${a.text}")
            // A link in an older server’s answer still has to belong to the current pairing.
            a.openUrl?.takeIf { Origins.allowed(it, cfg.origins) }?.let {
                OpenLinkActivity.launchTab(getApplication(), it)
            }
            acting.value = null
            if (a.ok) refresh()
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

    private fun pair(p: String) {
        if (pairing.value == PairUi.Working) return
        pairing.value = PairUi.Working
        viewModelScope.launch {
            val err = withContext(Dispatchers.IO) { PairFlow.run(getApplication(), p) }
            pairing.value = if (err == null) PairUi.Idle else PairUi.Failed(err)
            if (err == null) {
                config.value = withContext(Dispatchers.IO) { store.config() }
                items.value = ItemsUi(null, false, null)
                answers.value = emptyMap()
                acting.value = null
                // a running feed belongs to the old pairing: start over with the new keys
                val wasLive = feed != null
                stopLive()
                lastEventId = null
                if (wasLive) startLive()
                justPaired.value = true
            }
        }
    }

    fun unpair() {
        stopLive()
        lastEventId = null
        PairFlow.unpair(getApplication())
        config.value = null
        items.value = ItemsUi(null, false, null)
        pairing.value = PairUi.Idle
    }
}
