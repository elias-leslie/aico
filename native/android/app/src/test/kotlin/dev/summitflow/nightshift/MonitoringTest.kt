package dev.summitflow.nightshift

import dev.summitflow.nightshift.model.ItemsSnapshot
import dev.summitflow.nightshift.model.bool
import dev.summitflow.nightshift.model.parseObject
import dev.summitflow.nightshift.model.str
import dev.summitflow.nightshift.net.ApiResult
import dev.summitflow.nightshift.net.MonitorAlerts
import org.junit.Assert.assertEquals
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
