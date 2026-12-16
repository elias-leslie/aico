package dev.summitflow.nightshift.ui

import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.LineBreak
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.summitflow.nightshift.model.Item
import dev.summitflow.nightshift.net.Trust
import dev.summitflow.nightshift.model.usableActions
import dev.summitflow.nightshift.push.OpenLinkActivity
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

internal fun approvalTickMillis(left: Long): Long {
    val unit = if (left > 60_000) 60_000L else 1_000L
    return (left - 1) % unit + 1
}

@Composable
private fun remaining(item: Item): Long? {
    val end = item.ends ?: return null
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    val seconds by produceState(end - System.currentTimeMillis() / 1000, end, lifecycle) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                val left = end * 1000 - System.currentTimeMillis()
                value = (left.coerceAtLeast(0) + 999) / 1000
                if (left <= 0) break
                delay(approvalTickMillis(left))
            }
        }
    }
    return seconds
}

@Composable
internal fun ApprovalCard(
    vm: MainViewModel,
    item: Item,
    current: Boolean,
    onSetup: () -> Unit,
    shortcut: Boolean = false,
    consumeShortcut: () -> Unit = {},
) {
    val state by vm.approvals.state.collectAsState()
    val acting by vm.acting.collectAsState()
    val answers by vm.answers.collectAsState()
    val seconds = remaining(item)
    val expired = seconds != null && seconds <= 0
    val mobile = item.mobileApproval && item.grantId != null
    val ready = !expired && current && mobile && state.trust == Trust.REGISTERED
    val enabled = ready && !state.busy && acting == null
    val scope = rememberCoroutineScope()
    val activity = LocalActivity.current
    fun decide(decision: String) {
        if (enabled && activity != null) scope.launch { vm.approvals.decide(activity, item, decision) }
    }
    // Consume once, even when this key still needs setup. Enrollment never approves a waiting request.
    LaunchedEffect(shortcut, current, state, acting, expired, mobile, activity) {
        if (state != vm.approvals.state.value) return@LaunchedEffect
        if (shortcut && current && !state.busy && (state.trust != null || state.error != null)) {
            when {
                !ready || state.error != null -> consumeShortcut()
                enabled && activity != null -> scope.launch {
                    // If a simultaneous resume starts a fresh status check, wait for that result.
                    vm.approvals.decide(activity, item, "approve", onStarted = consumeShortcut)
                }
            }
        }
    }

    Surface(
        modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
        color = Color(0xFF211D16), border = BorderStroke(1.dp, Color(0xFF926E38)),
        shape = RoundedCornerShape(20.dp),
    ) {
        Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            val age = when {
                expired -> "Expired"
                seconds == null -> if (current) item.age else null
                seconds <= 60 -> "Expires in $seconds sec"
                else -> "Expires in ${(seconds + 59) / 60} min"
            }
            Text(listOfNotNull("Access request", age).joinToString("   ·   "),
                color = Ns.amber, fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
            Text(item.title, color = Ns.text, fontSize = 23.sp, lineHeight = 28.sp, fontWeight = FontWeight.SemiBold,
                style = LocalTextStyle.current.copy(lineBreak = LineBreak.Heading),
                modifier = Modifier.semantics { heading() })
            if (item.body.isNotBlank()) Text(item.body, color = Ns.text, fontSize = 16.sp, lineHeight = 22.sp)
            item.requester?.let { Text("Requested by $it", fontSize = 13.sp, color = Ns.dim) }
            val reply = answers[item.id]
            if (reply != null) Text(reply, color = Ns.amber)
            when {
                expired -> Text("This request is closed.", color = Ns.dim)
                !current -> Text("Waiting for a current request from home.", color = Ns.dim)
                !mobile -> {
                    val hardware = item.approvalTier == "hardware_key"
                    if (hardware) Text("Use your verified YubiKey with NFC or USB-C in your browser, or use the desktop tray.", color = Ns.text)
                    else if (item.requester != null) Text("Use your security key in the desktop tray.", color = Ns.text)
                    val ctx = LocalContext.current
                    item.usableActions(vm.config.value?.origins.orEmpty()).firstNotNullOfOrNull { it.url }?.let { url ->
                        TextButton(onClick = { OpenLinkActivity.launchTab(ctx, url) }) { Text(if (hardware) "Use YubiKey in browser" else "Review in Aico") }
                    }
                }
                acting == item.id -> Text("Waiting for confirmation…", color = Ns.amber)
                state.busy -> Text("Checking this phone…", color = Ns.dim)
                state.error != null -> {
                    Text(state.error.orEmpty(), color = Ns.amber)
                    TextButton(onClick = { vm.approvals.registration() }) { Text("Check again") }
                }
                ready -> Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    Button(onClick = { decide("approve") }, enabled = enabled, modifier = Modifier.weight(1.5f).heightIn(min = 50.dp)
                        .semantics { contentDescription = "Approve ${item.title}" }) {
                        Text("Approve", fontWeight = FontWeight.SemiBold)
                    }
                    OutlinedButton(onClick = { decide("deny") }, enabled = enabled,
                        modifier = Modifier.weight(1f).heightIn(min = 50.dp).semantics { contentDescription = "Deny ${item.title}" },
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = Ns.text, disabledContentColor = Ns.dim), contentPadding = PaddingValues(8.dp)) {
                        Text("Deny")
                    }
                }
                state.trust == Trust.PENDING ->
                    Button(onClick = onSetup) { Text("Finish phone setup") }
                state.trust == Trust.UNREGISTERED ->
                    Button(onClick = onSetup) { Text("Set up phone approvals") }
            }
            if (mobile && !expired && !state.busy && acting == null && (!ready || reply != null)) {
                val ctx = LocalContext.current
                item.usableActions(vm.config.value?.origins.orEmpty()).firstNotNullOfOrNull { it.url }?.let { url ->
                    TextButton(onClick = { OpenLinkActivity.launchTab(ctx, url) }) { Text("Review with security key") }
                }
            }
        }
    }
}

@Composable
internal fun ApprovalSettings(vm: MainViewModel) {
    val state by vm.approvals.state.collectAsState()
    var removing by remember { mutableStateOf(false) }
    val trusted = state.trust == Trust.REGISTERED
    val waiting = state.trust == Trust.PENDING
    val fingerprint = state.fingerprint
    Text("Phone approvals", color = Ns.accent, fontWeight = FontWeight.SemiBold, modifier = Modifier.semantics { heading() })
    when {
        waiting && fingerprint != null -> {
            Text("Match this phone’s code with the Aico tray on your computer. Only use your security key if they match.", color = Ns.text)
            Text(fingerprint.chunked(4).joinToString(" "), color = Ns.text, fontSize = 20.sp, fontFamily = FontFamily.Monospace)
        }
        trusted -> Text("Ready. Each Chrome or email decision requires a fresh biometric check.", color = Ns.green)
        else -> Text("Use biometrics on this phone for routine approvals. GitHub admin needs a verified YubiKey. Setup requires your desktop security key once.", color = Ns.text)
    }
    state.error?.let { Text(it, color = Ns.amber) }
    if (state.busy || (state.trust == null && state.error == null)) Text("Checking approval settings…", color = Ns.dim)
    else {
        if (waiting || state.error != null) Button(onClick = { vm.approvals.registration() }) { Text("Check again") }
        else if (!trusted) Button(onClick = { vm.approvals.registration("enroll") }) { Text("Set up approvals") }
        if (trusted || waiting || state.canRemove) TextButton(onClick = { removing = true }) {
            Text(if (waiting) "Cancel setup" else "Remove phone approval")
        }
    }
    if (removing) AlertDialog(
        onDismissRequest = { removing = false },
        title = { Text(if (waiting) "Cancel setup?" else "Remove phone approval?") },
        text = { Text("You’ll still get notifications. You’ll need your desktop security key to enable approvals again.") },
        confirmButton = { TextButton(onClick = { removing = false; vm.approvals.registration("revoke") }) {
            Text(if (waiting) "Cancel setup" else "Remove")
        } },
        dismissButton = { TextButton(onClick = { removing = false }) { Text("Keep") } },
    )
}
