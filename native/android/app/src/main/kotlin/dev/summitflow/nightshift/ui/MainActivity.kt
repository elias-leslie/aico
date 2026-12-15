package dev.summitflow.nightshift.ui

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.runtime.mutableStateOf
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import dev.summitflow.nightshift.model.PairLink
import dev.summitflow.nightshift.net.Sync
import dev.summitflow.nightshift.push.Notifier
import dev.summitflow.nightshift.update.Updater
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.filterNotNull
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

internal val MonitorUi.canReveal get() = editor == null && detail == null && busy == null

/** A tap can arrive before the first cached inbox. A removed entry just opens the list. */
internal fun ItemsUi.monitorReady(id: String): Boolean? = when {
    snapshot?.monitors?.any { it.id == id } == true || snapshot?.builtins?.any { it.id == id } == true -> true
    current || error != null -> false
    else -> null
}

class MainActivity : ComponentActivity() {
    private val vm: MainViewModel by viewModels()

    /** A notification tap asks the screen to open this item; the screen clears it once shown. */
    private val openItem = mutableStateOf<String?>(null)
    private val shortcut = mutableStateOf<String?>(null)
    private val openScreen = mutableStateOf<String?>(null)
    private var monitorTap: Job? = null

    private val askNotifications =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val dark = SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
        enableEdgeToEdge(statusBarStyle = dark, navigationBarStyle = dark)
        if (savedInstanceState == null) {
            handle(intent)
            // Reconcile a missed token rotation when the owner opens the app.
            if (vm.config.value != null) Sync.enqueueAnnounce(this)
        }
        setContent {
            NsTheme {
                Screens(
                    vm = vm,
                    openItem = openItem.value,
                    onItemOpened = { openItem.value = null },
                    shortcut = shortcut.value,
                    consumeShortcut = { shortcut.value = null },
                    openScreen = openScreen.value,
                    onScreenShown = { openScreen.value = null },
                    onRequestNotifications = ::requestNotifications,
                )
            }
        }
    }

    /** At most once an hour; does nothing while unpaired. */
    override fun onResume() {
        super.onResume()
        Updater.checkOnOpen(this)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    override fun onStop() {
        // Never launch a delayed prompt when the owner next opens the app.
        shortcut.value = null
        monitorTap?.cancel()
        super.onStop()
    }

    /** Acts on a pairing link or a notification tap once, then leaves a plain intent behind so nothing replays it. */
    private fun handle(i: Intent?) {
        i ?: return
        monitorTap?.cancel()
        // Extras on this exported activity can never themselves initiate authentication.
        shortcut.value = i.getStringExtra(EXTRA_ITEM)?.takeIf {
            i.component?.className == APPROVAL_SHORTCUT && i.identifier == "approve:$it"
        }
        val data = i.data
        if (data != null && PairLink.isFresh(data.scheme, data.host, i.flags)) {
            openScreen.value = Notifier.SCREEN_STATUS
            vm.pairLink(data.getQueryParameter("p"))
        }
        i.getStringExtra(EXTRA_ITEM)?.let { openItem.value = it }
        when (val screen = i.getStringExtra(EXTRA_SCREEN)) {
            Notifier.SCREEN_STATUS -> openScreen.value = Notifier.SCREEN_STATUS
            Notifier.SCREEN_UPDATE, SCREEN_MONITORING -> if (openItem.value == null && data == null && vm.monitors.state.value.canReveal) {
                openScreen.value = screen
                if (screen == SCREEN_MONITORING) i.getStringExtra(EXTRA_SITE)?.let(::revealMonitor)
            }
        }
        setIntent(Intent(this, MainActivity::class.java))
    }

    private fun revealMonitor(id: String) {
        val pairing = vm.config.value ?: return
        monitorTap = lifecycleScope.launch {
            val found = vm.config.combine(vm.items) { cfg, ui ->
                if (cfg !== pairing) false else ui.monitorReady(id)
            }.filterNotNull().first()
            if (found) vm.monitors.state.update {
                if (it.canReveal) it.copy(revealId = id, activeId = null, error = null) else it
            }
        }
    }

    private fun requestNotifications() {
        if (Build.VERSION.SDK_INT < 33) return
        val permission = Manifest.permission.POST_NOTIFICATIONS
        if (ContextCompat.checkSelfPermission(this, permission) != PackageManager.PERMISSION_GRANTED) {
            askNotifications.launch(permission)
        }
    }

    companion object {
        const val APPROVAL_SHORTCUT = "dev.summitflow.nightshift.ui.ApprovalShortcut"
        const val EXTRA_ITEM = "item"
        const val EXTRA_SCREEN = "screen"
        const val EXTRA_SITE = "site_id"
        const val SCREEN_MONITORING = "monitoring"
    }
}
