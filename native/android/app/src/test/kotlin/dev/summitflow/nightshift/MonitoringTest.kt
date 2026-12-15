package dev.summitflow.nightshift

import dev.summitflow.nightshift.model.ItemsSnapshot
import dev.summitflow.nightshift.model.Item
import dev.summitflow.nightshift.model.Monitor
import dev.summitflow.nightshift.model.PhoneCheck
import dev.summitflow.nightshift.data.ProbeLog
import dev.summitflow.nightshift.model.bool
import dev.summitflow.nightshift.model.parseObject
import dev.summitflow.nightshift.model.str
import dev.summitflow.nightshift.net.ApiResult
import dev.summitflow.nightshift.net.LiveState
import dev.summitflow.nightshift.net.MonitorAlerts
import dev.summitflow.nightshift.push.Notifier
import dev.summitflow.nightshift.ui.ItemsUi
import dev.summitflow.nightshift.ui.MonitorAccess
import dev.summitflow.nightshift.ui.MonitorUi
import dev.summitflow.nightshift.ui.canReveal
import dev.summitflow.nightshift.ui.monitorReady
import dev.summitflow.nightshift.ui.monitorAccess
import dev.summitflow.nightshift.ui.needsMonitorRefresh
import dev.summitflow.nightshift.ui.PhoneChecksUi
import dev.summitflow.nightshift.ui.historyLine
import dev.summitflow.nightshift.ui.keepConfirmedAlerts
import dev.summitflow.nightshift.ui.resultLabel
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class MonitoringTest {
    private val site = """{"id":"demo","title":"example.org","detail":"Home page","state":"ok",
        "checked_at":123,"next_at":423,"alerts":false}"""
    private val active = site.replace("false", "true")
    private fun inbox(section: String) = ItemsSnapshot.parse(parseObject(
        """{"needs_you":[{"id":"q:1","title":"A question"}],"recent":[]$section}""",
    ), 456)

    @Test fun monitorTapWaitsForTheRightRowAndNeverReplacesAnEditor() {
        val custom = Monitor(id = "site:custom-123")
        val builtin = Monitor(id = "site:seeyousunday")
        val pending = ItemsUi(null, true, null)
        assertNull(pending.monitorReady(custom.id))
        val cached = pending.copy(snapshot = inbox("").copy(monitors = listOf(custom), builtins = listOf(builtin)))
        assertEquals(true, cached.monitorReady(custom.id))
        assertEquals(true, cached.monitorReady(builtin.id))
        assertNull(cached.monitorReady("site:missing"))
        assertEquals(false, cached.copy(current = true).monitorReady("site:missing"))
        assertEquals(false, pending.copy(error = "offline").monitorReady(custom.id))
        assertTrue(MonitorUi().canReveal)
        assertFalse(MonitorUi(editor = custom).canReveal)
        assertFalse(MonitorUi(detail = custom).canReveal)
        assertFalse(MonitorUi(busy = "save").canReveal)
    }

    @Test fun localTargetKeysAreDistinctAndStableAcrossNotificationUpdates() {
        fun key(site: String) = Notifier.openKey(null, "monitoring", site)
        assertFalse(key("site:one") == key("site:two"))
        assertEquals("monitor:site:one", key("site:one"))
        assertFalse(Notifier.openKey(null, Notifier.SCREEN_STATUS, null) == Notifier.openKey(null, Notifier.SCREEN_UPDATE, null))
        assertEquals("open:a:123", Notifier.openKey("a:123", null, null))
    }

    @Test fun signedMonitorListWorksWithoutLiveEventsOrBuiltInStatus() {
        val ready = ItemsUi(inbox(""","monitors":[],"unavailable":["Status"]"""), false, null, current = true)
        val down = LiveState.Down(300, "Lost connection")
        assertEquals(MonitorAccess.READY, ready.monitorAccess(true))
        assertTrue(ready.needsMonitorRefresh(true, down))
        assertFalse(ready.needsMonitorRefresh(true, LiveState.Live(300)))
        assertFalse(ready.copy(refreshing = true).needsMonitorRefresh(true, down))
        assertEquals(MonitorAccess.READY, ready.copy(refreshing = true).monitorAccess(true))
        assertEquals(MonitorAccess.OFFLINE, ready.monitorAccess(false))
        assertFalse(ready.needsMonitorRefresh(false, down))
    }

    @Test fun missingServerFeatureAndUnreachableServerHaveDifferentRecoveryStates() {
        val oldServer = ItemsUi(inbox(""","monitoring":[$site]"""), false, null, current = true)
        val cached = oldServer.copy(current = false)
        assertEquals(MonitorAccess.MISSING, oldServer.monitorAccess(true))
        assertTrue(oldServer.monitorAccess(true).offerRefresh)
        assertTrue(oldServer.needsMonitorRefresh(true, LiveState.Live(300)))
        assertEquals(MonitorAccess.UNAVAILABLE, cached.monitorAccess(true))
        assertTrue(cached.monitorAccess(true).offerRefresh)
        assertFalse(cached.monitorAccess(false).offerRefresh)
        val loading = cached.copy(refreshing = true)
        assertEquals(MonitorAccess.LOADING, loading.monitorAccess(true))
        assertFalse(loading.needsMonitorRefresh(true, LiveState.Connecting))
        assertFalse(loading.monitorAccess(true).offerRefresh)
    }

    @Test fun offlineSnapshotKeepsSiteChecksAndAlertChoices() {
        val snap = inbox(""","monitoring":[$active]""")
        val check = requireNotNull(snap.monitoring).single()
        assertEquals("example.org", check.title)
        assertEquals("ok", check.state)
        assertEquals(123L, check.checkedAt)
        assertEquals(423L, check.nextAt)
        assertTrue(check.alerts)
        assertEquals(snap.monitoring, ItemsSnapshot.fromCache(snap.toJson()).monitoring)
    }

    @Test fun aLateInboxReplyCannotUndoAConfirmedSwitchInEitherCache() {
        val original = inbox(""","monitoring":[$site]""")
        val confirmed = inbox(""","monitoring":[$active]""").monitoring
        val response = parseObject("""{"site_alerts":[],"phone_local_off":["updates"]}""")
        val incoming = original.copy(fetchedAt = 999)
        val (snapshot, settings) = incoming.keepConfirmedAlerts(original.monitoring, confirmed, response)
        assertEquals(confirmed, ItemsSnapshot.fromCache(snapshot.toJson()).monitoring)
        assertEquals(999L, snapshot.fetchedAt)
        assertFalse("site_alerts" in settings)
        assertEquals(response["phone_local_off"], settings["phone_local_off"])
        // An ordinary later read still syncs the complete preferences from home.
        assertEquals(incoming to response, incoming.keepConfirmedAlerts(confirmed, confirmed, response))
    }

    @Test fun manualPhoneChecksDoNotNeedAHomeFeedOrSavedRows() {
        val local = PhoneChecksUi()
        assertTrue(local.canCheck(online = true))
        assertFalse(local.canCheck(online = false))
        assertFalse(local.copy(checking = true).canCheck(online = true))
        val check = PhoneCheck("demo", "example.org", 123, "ok", 88, "HTTP 200")
        assertEquals("Passed · Response 88 ms", check.resultLabel())
        assertEquals("Check failed · Response 88 ms", check.copy(state = "failed").resultLabel())
        assertEquals("Couldn’t confirm", check.copy(state = "unknown", elapsedMs = null).resultLabel())
        assertEquals("Couldn’t confirm", check.copy(state = "new", elapsedMs = -1).resultLabel())
    }

    @Test fun onlyACurrentPendingApprovalTakesPriorityOverTheMonitoringLink() {
        val pending = Item("a:" + "f".repeat(32), "Practice", "", ends = 400)
        val snap = inbox("").copy(needsYou = listOf(pending.copy(ends = 100), pending))
        val current = ItemsUi(snap, false, null, current = true)
        assertEquals(pending.id, current.pendingApproval(200))
        assertNull(current.copy(current = false).pendingApproval(200))
        assertNull(current.pendingApproval(400))
        assertNull(current.copy(snapshot = inbox("")).pendingApproval(200))
    }

    @Test fun switchesRequireAFreshListAndAnOnlinePhoneWithLiveUpdates() {
        val snapshot = inbox(""","monitoring":[$active]""")
        val ui = ItemsUi(snapshot, false, null, current = true)
        val live = LiveState.Live(200)
        assertTrue(ui.monitoringCurrent(true, live))
        assertFalse(ui.monitoringCurrent(false, live))
        assertFalse(ui.monitoringCurrent(true, LiveState.Down(300, "Lost connection")))
        assertFalse(ui.monitoringCurrent(true, LiveState.Connecting))
        assertFalse(ui.monitoringCurrent(true, LiveState.Off))
        // The stream may reconnect before the first new list arrives.
        assertFalse(ui.copy(current = false).monitoringCurrent(true, live))
        assertFalse(ui.copy(snapshot = snapshot.copy(unavailable = listOf("Status"))).monitoringCurrent(true, live))
        assertTrue(ui.copy(snapshot = snapshot.copy(unavailable = listOf("questions"))).monitoringCurrent(true, live))
        assertFalse(ui.copy(snapshot = null).monitoringCurrent(true, live))
    }

    @Test fun offlineHistoryNeverCallsAnUnconfirmedCheckAnOutage() {
        val probe = ProbeLog(at = 55, homeOk = false, homeNote = "Timed out", publicOk = false)
        assertEquals("Check skipped · Phone connection unconfirmed" to false, probe.historyLine(null))
        assertEquals("Home OK" to false, probe.copy(homeOk = true).historyLine(null))
        assertEquals("Home off as planned" to false, probe.historyLine(54))
        assertEquals("Home unavailable (Timed out)" to true, probe.copy(publicOk = true).historyLine(null))
        assertTrue(probe.copy(publicOk = true).historyLine(56).second)
    }

    @Test fun oldOrMalformedMonitoringNeverBreaksTheInboxOrLooksLikeAnEmptyList() {
        for (section in listOf("", ""","monitoring":null""", ""","monitoring":[null]""",
            ""","monitoring":[$site,$active]""", ""","monitoring":[${site.replace("false", "\"false\"")}]""")) {
            val snap = inbox(section)
            assertEquals("A question", snap.needsYou.single().title)
            assertNull(snap.monitoring)
        }
        assertTrue(inbox(""","monitoring":[]""").monitoring!!.isEmpty())
    }

    @Test fun passingRequiresAnActualCheckAndLateOrPausedIsNotAnOutage() {
        for (time in listOf("null", "0", "-1", Long.MAX_VALUE.toString())) {
            val row = inbox(""","monitoring":[${site.replace("123", time)}]""").monitoring!!.single()
            assertEquals("unknown", row.state)
            assertNull(row.checkedAt)
        }
        for (state in listOf("failed", "warn", "late", "off", "unknown")) {
            assertEquals(state, inbox(""","monitoring":[${site.replace("ok", state)}]""").monitoring!!.single().state)
        }
    }

    @Test fun switchNamesTheDesiredSettingAndUsesFreshSignedRequestBodies() {
        val nonces = mutableSetOf<String>()
        for (enabled in listOf(true, false, true)) {
            val reply = MonitorAlerts.save("demo", enabled) { path, body ->
                assertEquals("/api/app/act/monitoring", path)
                assertEquals("demo", body.str("id"))
                assertEquals(enabled, body.bool("alerts"))
                assertTrue(nonces.add(requireNotNull(body.str("nonce"))))
                ApiResult.Ok(parseObject("""{"ok":true,"monitoring":[${if (enabled) active else site}]}"""))
            }
            assertNull(reply.error)
            assertEquals(enabled, reply.rows!!.single().alerts)
        }
    }

    @Test fun failedOrUnconfirmedChangesDoNotInventAPreference() {
        for (result in listOf(ApiResult.Err(0, "Lost reply"), ApiResult.Err(404, "Unavailable"),
            ApiResult.Err(403, "Refused"), ApiResult.Ok(parseObject("""{"ok":false,"monitoring":[$active]}""")),
            ApiResult.Ok(parseObject("""{"ok":true,"monitoring":[$site]}""")),
            ApiResult.Ok(parseObject("""{"ok":true,"monitoring":[]}""")))) {
            val reply = MonitorAlerts.save("demo", true) { _, _ -> result }
            assertNull(reply.rows)
            assertNotNull(reply.error)
        }
    }
}
