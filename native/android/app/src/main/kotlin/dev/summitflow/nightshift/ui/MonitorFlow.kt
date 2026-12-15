package dev.summitflow.nightshift.ui

import androidx.lifecycle.viewModelScope
import dev.summitflow.nightshift.model.Monitor
import dev.summitflow.nightshift.model.MonitorHistory
import dev.summitflow.nightshift.model.MonitorList
import dev.summitflow.nightshift.model.str
import dev.summitflow.nightshift.net.ApiClient
import dev.summitflow.nightshift.net.ApiResult
import dev.summitflow.nightshift.net.LiveState
import java.util.UUID
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A signed current list is enough to edit. Live events and built-in status rows are independent. */
internal enum class MonitorAccess(val hint: String?, val offerRefresh: Boolean = false) {
    READY(null),
    OFFLINE("This phone is offline. Connect to cellular or Wi-Fi to edit monitors."),
    LOADING("Loading monitors from Aico…"),
    UNAVAILABLE("This phone is online but couldn’t reach Aico. Cellular or Wi-Fi works.", true),
    MISSING("Aico replied without a monitor list. If the server is updating, refresh when it finishes.", true),
}

internal fun ItemsUi.monitorAccess(online: Boolean): MonitorAccess = when {
    !online -> MonitorAccess.OFFLINE
    current && snapshot?.monitors != null -> MonitorAccess.READY
    refreshing -> MonitorAccess.LOADING
    current -> MonitorAccess.MISSING
    else -> MonitorAccess.UNAVAILABLE
}

internal fun ItemsUi.needsMonitorRefresh(online: Boolean, live: LiveState) =
    online && !refreshing && (!current || snapshot?.monitors == null || live is LiveState.Down)

internal data class MonitorUi(
    val editor: Monitor? = null,
    val detail: Monitor? = null,
    val history: MonitorHistory? = null,
    val days: Int = 1,
    val busy: String? = null,
    val activeId: String? = null,
    val error: String? = null,
    val revealId: String? = null,
)

internal class MonitorFlow(private val vm: MainViewModel) {
    val state = MutableStateFlow(MonitorUi())
    fun reset() { state.value = MonitorUi() }
    fun edit(monitor: Monitor) { state.value = MonitorUi(editor = monitor) }
    fun history(row: Monitor, days: Int = 1) {
        if (state.value.busy != null) return
        state.value = MonitorUi(detail = row, days = days)
        run("history", row)
    }

    fun run(op: String, row: Monitor, previous: Monitor? = state.value.editor) {
        val cfg = vm.config.value ?: return
        if (state.value.busy != null) return
        val access = vm.items.value.monitorAccess(vm.phoneOnline.value)
        if (access != MonitorAccess.READY) {
            state.update { it.copy(error = access.hint) }
            return
        }
        val job = state.value.copy(busy = op, activeId = row.id, error = null)
        val before = vm.items.value.snapshot?.monitors.orEmpty()
        state.value = job
        vm.viewModelScope.launch {
            val reply = withContext(Dispatchers.IO) {
                ApiClient(cfg).post("/api/app/act/monitoring", request(op, row, job.days, previous))
            }
            if (cfg !== vm.config.value || job !== state.value) return@launch
            fun error(text: String) { state.value = job.copy(busy = null, error = text) }
            when (reply) {
                is ApiResult.Err -> {
                    error(reply.json?.str("error") ?: reply.message)
                    if ((reply.code == 0 || reply.code == 409) && op != "history") vm.refresh()
                }
                is ApiResult.Ok -> if (op == "history") {
                    val data = withContext(Dispatchers.IO) { MonitorHistory.read(reply.json) }
                    if (state.value !== job) return@launch
                    if (data == null) error("Couldn’t read the history.")
                    else state.value = job.copy(busy = null, history = data)
                } else {
                    val list = MonitorList.read(reply.json)
                    if (list == null) {
                        error("Refresh to confirm the change.")
                        vm.refresh()
                        return@launch
                    }
                    val saved = vm.installMonitors(cfg, list)
                    if (state.value !== job) return@launch
                    val reveal = when {
                        op == "restore" -> row.id
                        op != "save" || job.editor == null -> null
                        row.id.isNotBlank() -> row.id
                        else -> list.monitors.singleOrNull { added -> before.none { it.id == added.id } }?.id.orEmpty()
                    }
                    state.value = MonitorUi(
                        error = if (saved) null else "Saved at home. Refresh to update the offline copy.",
                        revealId = reveal,
                    )
                    vm.loadPhoneChecks()
                }
            }
        }
    }

    companion object {
        fun request(op: String, row: Monitor, days: Int = 1, previous: Monitor? = null) = buildJsonObject {
            put("op", op)
            put("nonce", UUID.randomUUID().toString())
            if (op == "save") put("monitor", row.toJson()) else put("id", row.id)
            if (previous != null && row.id.isNotEmpty() && (op == "save" || op == "delete"))
                put("previous", previous.toJson())
            if (op == "history") put("days", days)
        }
    }
}
