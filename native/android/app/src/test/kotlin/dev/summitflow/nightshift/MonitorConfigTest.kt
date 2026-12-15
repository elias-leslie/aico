package dev.summitflow.nightshift

import dev.summitflow.nightshift.data.Config
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.FcmConfig
import dev.summitflow.nightshift.model.ItemsSnapshot
import dev.summitflow.nightshift.model.Monitor
import dev.summitflow.nightshift.model.MonitorHistory
import dev.summitflow.nightshift.model.PhoneCheck
import dev.summitflow.nightshift.model.asRows
import dev.summitflow.nightshift.model.long
import dev.summitflow.nightshift.model.obj
import dev.summitflow.nightshift.model.parseObject
import dev.summitflow.nightshift.model.str
import dev.summitflow.nightshift.net.MonitorProbe
import dev.summitflow.nightshift.net.PhoneSites
import dev.summitflow.nightshift.ui.MonitorFlow
import dev.summitflow.nightshift.ui.PhoneChecksUi
import dev.summitflow.nightshift.ui.intervalLabel
import dev.summitflow.nightshift.ui.timings
import java.net.InetAddress
import kotlinx.serialization.json.JsonObject
import okhttp3.Dns
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class MonitorConfigTest {
    @get:Rule val tmp = TemporaryFolder()
    private val monitor = Monitor(id = "site:custom-fed012", title = "Public", target = "https://example.org/health", alerts = true)
    private val check = PhoneCheck(monitor.id, monitor.title, 123, "ok", 23, "HTTP 200", 60)

    @Test fun readsTheSharedListAndKeepsHistoryOutOfEditRequests() {
        val m = monitor.copy(latest = check, next = 3456)
        val snapshot = ItemsSnapshot(222, null, emptyList(), emptyList(), monitors = listOf(m))
        assertEquals(snapshot, ItemsSnapshot.fromCache(snapshot.toJson()))
        val request = MonitorFlow.request("save", m)
        assertEquals("save", request.str("op"))
        assertFalse(request.obj("monitor")!!.containsKey("latest"))
        assertNotEquals(request.str("nonce"), MonitorFlow.request("save", m).str("nonce"))
        assertEquals(7L, MonitorFlow.request("history", m, 7).long("days"))
        assertEquals(m.id, MonitorFlow.request("check", m).str("id"))
        assertEquals(m.id, MonitorFlow.request("delete", m).str("id"))
        val edit = MonitorFlow.request("save", m.copy(title = "Revised"), previous = m)
        assertEquals(monitor.toJson(), edit.obj("previous"))
        assertEquals(monitor.toJson(), MonitorFlow.request("delete", m, previous = m).obj("previous"))
        assertNull(MonitorFlow.request("save", m.copy(id = ""), previous = m).obj("previous"))
        val malformed = JsonObject(mapOf("monitors" to listOf(m, m).asRows()))
        assertNull(Monitor.read(malformed))
        assertNull(Monitor.read(JsonObject(mapOf("monitors" to listOf(m.copy(phoneMin = 1)).asRows()))))
    }

    @Test fun observationDoesNotRequireRepeatedNameOrId() {
        val o = parseObject("""{"monitors":[{"id":"site:custom-fed012","title":"Public","target":"https://example.org/health",
          "kind":"web","homeMin":5,"phoneMin":30,"private":false,"enabled":true,"alerts":true,"recovery":true,
          "failures":2,"slowMs":2000,"certDays":14,"latest":{"at":123,"ms":23,"state":"ok","detail":"HTTP 200","days":60}}]}""")
        assertEquals(monitor.copy(latest = check), Monitor.read(o)?.single())
    }

    @Test fun historyReadsOpenIncidentsAndUnknownSamples() {
        val history = MonitorHistory.read(parseObject("""{"uptime":99.75,"count":38,
            "points":[{"at":20,"state":"unknown","ms":null}],
            "incidents":[{"start":21,"detail":"HTTP 503","end":null}]}"""))!!
        assertEquals(99.75, history.uptime!!, 0.01)
        assertNull(history.points.single().ms)
        assertNull(history.incidents.single().end)
        assertNull(history.diagnostics)
        assertNull(history.intervalLabel(0, 86400))
    }

    @Test fun intermittentIssuesAndScheduledTimingsAreIndependentOfGraphPeaksAndIncidents() {
        val data = requireNotNull(MonitorHistory.read(parseObject("""{
            "start":1000,"columns":24,"count":99,"uptime":98.99,"incidents":[],
            "points":[{"at":3400,"state":"failed","ms":4500},{"at":87400,"state":"unknown","ms":null}],
            "diagnostics":{"timed":98,"medianMs":91,"p95Ms":203,"peakMs":1287,"peakAt":1090,
            "failed":1,"warnings":1,"unknown":1,"recent":[
                {"at":87400,"state":"unknown","detail":"No response","ms":null},
                {"at":2398,"state":"failed","detail":"HTTP 503","ms":null},
                {"at":1090,"state":"warn","detail":"Slow homepage","ms":1287}]}}""")))
        val info = requireNotNull(data.diagnostics)
        assertTrue(data.incidents.isEmpty())
        assertEquals(1L, info.failed)
        assertEquals(1L, info.warnings)
        assertEquals(1L, info.unknown)
        assertEquals("HTTP 503", info.recent[1].detail)
        assertEquals(2398L, info.recent[1].at)
        assertEquals(1090L, info.peakAt)
        assertTrue(info.timings().startsWith("Median 91 ms · 95% within 203 ms\nPeak 1287 ms · "))
        assertTrue(data.intervalLabel(0, 86400)!!.endsWith("Failed · Peak 4500 ms"))
        assertTrue(data.intervalLabel(1, 86400)!!.endsWith("No checks"))
        assertTrue(data.intervalLabel(23, 86400)!!.endsWith("Unconfirmed"))
        assertNull(data.intervalLabel(24, 86400))
    }

    @Test fun untimedIssuesRemainVisibleAndIncompleteDiagnosticsDoNotDropHistory() {
        val data = parseObject("""{"count":1,"incidents":[],"points":[{"at":1010,"state":"failed","ms":null}],
            "diagnostics":{"timed":0,"medianMs":null,"p95Ms":null,"peakMs":null,"peakAt":null,
            "failed":1,"warnings":0,"unknown":0,"recent":[{"at":1010,"state":"failed","detail":"Refused","ms":null}]}}""")
        val info = requireNotNull(MonitorHistory.read(data)?.diagnostics)
        assertEquals("", info.timings())
        assertEquals("Refused", info.recent.single().detail)
        assertNull(info.recent.single().ms)
        val partial = requireNotNull(MonitorHistory.read(JsonObject(data + ("diagnostics" to parseObject("{}")))))
        assertNull(partial.diagnostics)
        assertEquals("failed", partial.points.single().state)
    }

    @Test fun scheduledIntervalsSkipOffAndBackOffInBatterySaver() {
        assertFalse(PhoneSites.due(null, 40, 0, false))
        assertTrue(PhoneSites.due(null, 40, 15, true))
        for (interval in listOf(15, 30, 60)) {
            assertFalse(PhoneSites.due(0, interval * 60L - 1, interval, false))
            assertTrue(PhoneSites.due(0, interval * 60L, interval, false))
            assertFalse(PhoneSites.due(0, interval * 60L, interval, true))
            assertTrue(PhoneSites.due(0, interval * 120L, interval, true))
        }
        assertFalse(monitor.copy(privateNetwork = true).fallback)
        assertFalse(monitor.copy(enabled = false).fallback)
        assertTrue(monitor.copy(alerts = false).fallback)
    }

    @Test fun manualResultsCannotMoveTheNextAutomaticCheckForAnyTarget() {
        val dir = tmp.newFolder()
        val store = Store(dir)
        store.saveConfig(Config("https://example.invalid", "cid", "csec", emptyList(), "", FcmConfig("p", "a", "k", "s"),
            "dev", "phone", "au", "enc", "sig", null, false))
        val targets = listOf(check.copy(id = "site:seeyousunday"), check)
        store.mergePhoneChecks("dev", targets)
        assertTrue(store.phoneChecks().all { it.scheduledAt == null })
        val start = check.checkedAt - 10 // previous minute, before network latency
        store.mergePhoneChecks("dev", targets, startedAt = start)
        store.mergePhoneChecks("dev", targets.map { it.copy(checkedAt = 1000) })
        val reloaded = Store(dir).phoneChecks()
        assertEquals(2, reloaded.size)
        for (row in reloaded) {
            assertEquals(1000L, row.checkedAt)
            assertEquals(start, row.scheduledAt)
            val interval = if (row.id == monitor.id) monitor.phoneMin else 15
            val expected = start + interval * 60L
            assertTrue(PhoneSites.due(row.scheduledAt, expected, interval, false))
            assertFalse(PhoneSites.due(row.checkedAt, expected, interval, false))
        }
    }

    @Test fun countFailuresAcrossIdleSlotsButNeverAcrossNetworkChanges() {
        val rows = mapOf(monitor.id to monitor.copy(failures = 3, recovery = false))
        var old = parseObject("{}")
        val notices = mutableListOf<String>()
        fun sample(state: String?, network: Long = 1) {
            val observations = state?.let { listOf(check.copy(state = it)) }.orEmpty()
            old = PhoneSites.incidents(old, network, true, observations, rows.keys, rows) {
                notices.add(it.state)
                true
            }
        }
        sample("warn", 2); sample("warn"); sample(null); sample("warn")
        assertTrue(notices.isEmpty())
        sample("warn"); sample("warn"); sample("ok")
        assertEquals(listOf("warn"), notices)
        assertTrue(old.isEmpty())
    }

    @Test fun aDelayedHealthResponseCannotResurrectADeletedMonitorOrItsSavedResult() {
        val dir = tmp.newFolder()
        val store = Store(dir)
        val config = Config("https://example.invalid", "cid", "csec", emptyList(), "", FcmConfig("p", "a", "k", "s"),
            "dev", "phone", "au", "enc", "sig", null, false)
        store.saveConfig(config)
        val reply = JsonObject(mapOf("monitors" to listOf(monitor).asRows()))
        store.updateLocalAlerts(config.deviceId, reply)
        assertTrue(Store(dir).allowsSite(monitor.id))
        store.mergePhoneChecks("dev", listOf(check))
        store.mergePhoneChecks("dev", listOf(check.copy(id = "site:public")))
        val initial = store.beginSettingsRead()
        store.saveMonitors("dev", emptyList())
        store.updateLocalAlerts("dev", reply, initial)
        assertTrue(store.monitorList().active.isEmpty())
        assertFalse(store.allowsSite(monitor.id))
        assertEquals("site:public", store.phoneChecks().single().id)
        store.updateLocalAlerts("other", reply)
        assertTrue(store.monitorList().active.isEmpty())
    }

    @Test fun signedReadsKeepTheMostRecentSuccessfulSettingsAcrossInboxAndAlarm() {
        val dir = tmp.newFolder()
        val store = Store(dir)
        store.saveConfig(Config("https://example.invalid", "cid", "csec", emptyList(), "", FcmConfig("p", "a", "k", "s"),
            "dev", "phone", "au", "enc", "sig", null, false))
        fun reply(row: Monitor) = JsonObject(mapOf("monitors" to listOf(row).asRows()))
        val oldHealth = store.beginSettingsRead()
        val inbox = store.beginSettingsRead()
        val paused = monitor.copy(enabled = false)
        assertTrue(store.updateLocalAlerts("dev", reply(paused), inbox))
        assertFalse(store.updateLocalAlerts("dev", reply(monitor), oldHealth))
        assertEquals(paused, Store(dir).monitorList().active.single())
        val oldInbox = store.beginSettingsRead()
        val health = store.beginSettingsRead()
        val moved = monitor.copy(target = "https://example.org/new", phoneMin = 60)
        store.beginSettingsRead() // A newer request that never succeeds must not block this reply.
        assertTrue(store.updateLocalAlerts("dev", reply(moved), health))
        assertFalse(store.updateLocalAlerts("dev", reply(paused), oldInbox))
        assertEquals(moved, Store(dir).monitorList().active.single())
    }

    @Test fun obsoleteManualResultCannotReplaceTheNewAddressOrItsPhoneResults() {
        val store = Store(tmp.newFolder())
        store.saveConfig(Config("https://example.invalid", "cid", "csec", emptyList(), "", FcmConfig("p", "a", "k", "s"),
            "dev", "phone", "au", "enc", "sig", null, false))
        store.saveMonitors("dev", listOf(monitor))
        val revision = store.monitorRevision
        val pending = PhoneChecksUi(listOf(check), checking = true, targetId = monitor.id, revision = revision)
        val observation = monitor.copy(latest = check)
        store.updateLocalAlerts("dev", JsonObject(mapOf("monitors" to listOf(observation).asRows())))
        assertSame(pending, pending.forRules(store.monitorRevision))
        assertEquals(listOf(check), store.mergePhoneChecks("dev", listOf(check), revision = revision))
        val moved = monitor.copy(target = "https://example.org/new")
        store.updateLocalAlerts("dev", JsonObject(mapOf("monitors" to listOf(moved).asRows())))
        assertEquals(PhoneChecksUi(revision = store.monitorRevision), pending.forRules(store.monitorRevision))
        assertTrue(store.phoneChecks().isEmpty())
        val fresh = check.copy(checkedAt = 555, elapsedMs = 88)
        store.mergePhoneChecks("dev", listOf(fresh), revision = store.monitorRevision)
        assertTrue(store.mergePhoneChecks("dev", listOf(check), revision = revision).isEmpty())
        assertEquals(listOf(fresh), store.phoneChecks())
    }

    @Test fun phoneUsesOnlySafePublicAddressesIncludingIpv6() {
        for (host in listOf("127.0.0.1", "169.254.169.254", "10.0.0.4", "172.16.1.1", "192.168.1.1",
            "0.0.0.0", "168.63.129.16", "100.64.0.1", "198.18.0.1", "239.255.1.2", "::1", "fc00::1",
            "fe80::1", "2002:0808:0808::", "2001:db8::", "3ffe::1", "::ffff:127.0.0.1"))
            assertFalse(host, MonitorProbe.publicAddress(InetAddress.getByName(host)))
        for (host in listOf("1.1.1.1", "2606:4700:4700::1111"))
            assertTrue(host, MonitorProbe.publicAddress(InetAddress.getByName(host)))
        val mixed = object : Dns {
            override fun lookup(hostname: String) = listOf("1.1.1.1", "127.0.0.1").map { InetAddress.getByName(it) }
        }
        assertEquals("unknown", MonitorProbe(monitor).measure(mixed).state)
    }

    @Test fun ambiguousTransportErrorsNeverCountAsAServiceFailure() {
        val probe = MonitorProbe(monitor)
        assertEquals("unknown", probe.connectionFailure(java.net.SocketTimeoutException()).state)
        assertEquals("unknown", probe.connectionFailure(java.net.ConnectException("Network unreachable")).state)
        assertEquals("failed", probe.connectionFailure(java.net.ConnectException("Connection refused")).state)
        assertEquals("failed", probe.connectionFailure(javax.net.ssl.SSLPeerUnverifiedException("wrong host")).state)
    }

    @Test fun refusesNonPublicSchemesAndProtectsCredentials() {
        for (url in listOf("http://example.org/", "https://example.org/?token=x", "https://user:pass@example.org/",
            "file:///etc/passwd", "https://example.org/#fragment", "localhost"))
            assertNull(url, MonitorProbe.address(monitor.copy(target = url)))
        assertNull(MonitorProbe.address(monitor.copy(privateNetwork = true)))
        assertEquals(8443, MonitorProbe.address(monitor.copy(kind = "tls", target = "example.org", port = 8443))?.port)
        assertEquals(22, MonitorProbe.address(monitor.copy(kind = "tcp", target = "2606:4700:4700::1111", port = 22))?.port)
        val slow = MonitorProbe(monitor).passed(2001, null, "HTTP 200")
        assertEquals(2001L, slow.elapsedMs)
        assertEquals("ok", slow.state)
        assertEquals("ok", MonitorProbe(monitor.copy(slowMs = 0)).passed(4000, null, "HTTP 200").state)
    }

    @Test fun aCertificateWarningCannotHideLaterDowntime() {
        var state = parseObject("{}")
        val sent = mutableListOf<String>()
        val rules = mapOf(monitor.id to monitor)
        fun sample(status: String) {
            state = PhoneSites.incidents(state, 9, true, listOf(check.copy(state = status)), rules.keys, rules) {
                sent.add(it.state); true
            }
        }
        sample("warn"); sample("warn"); sample("failed")
        assertEquals(listOf("warn"), sent)
        sample("unknown"); sample("failed")
        assertEquals(listOf("warn"), sent)
        sample("failed"); sample("failed"); sample("ok")
        assertEquals(listOf("warn", "failed", "ok"), sent)
        assertTrue(state.isEmpty())
    }

    @Test fun serviceChangesAndHomeHandoverActuallyCancelDisplayedWarnings() {
        val cancelled = mutableListOf<String>()
        val store = Store(tmp.newFolder()) { cancelled.addAll(it) }
        store.saveConfig(Config("https://example.invalid", "cid", "csec", emptyList(), "", FcmConfig("p", "a", "k", "s"),
            "dev", "phone", "au", "enc", "sig", null, false))
        val active = parseObject("""{"${monitor.id}":{"shown":true},"site:other":{"shown":false}}""")
        val cleared = parseObject("{}")
        val tag = "phone-${monitor.id}"
        assertEquals(listOf(tag), PhoneSites.retiredTags(active, cleared, emptySet()))
        assertTrue(PhoneSites.retiredTags(active, cleared, setOf(monitor.id)).isEmpty())
        store.saveMonitors("dev", listOf(monitor))
        store.savePhoneIncidents("dev", active)
        val pending = store.fallbackRevision
        store.saveMonitors("dev", listOf(monitor.copy(target = "https://www.example.org/")))
        store.finishFallback("dev", pending) { fail("An old result cannot resurrect a dismissed warning") }
        store.savePhoneIncidents("dev", active)
        store.saveMonitors("dev", emptyList())
        store.savePhoneIncidents("dev", active)
        store.updateLocalAlerts("dev", parseObject("""{"monitors":[]}"""))
        assertEquals(listOf(tag, tag, tag), cancelled)
        assertNull(store.phoneIncidents())
    }

    @Test fun waitingTargetsComeFirstAfterAStalledBatchEvenWithAlertsOff() {
        val targets = (0..5).map { monitor.copy(id = "site:custom-$it", alerts = false) }
        val last = targets.take(4).associate { it.id to check.copy(id = it.id, scheduledAt = 100) }
        val next = PhoneSites.dueTargets(targets, last, 1900, false)
        assertEquals(targets.takeLast(2), next.take(2))
        assertEquals(6, next.size)
        assertEquals(2, PhoneSites.dueTargets(targets, last, 1900, true).size)
    }

    @Test fun alternativeAddressesPreferTheOtherFamilyAndRedirectsAreInconclusive() {
        val v6 = InetAddress.getByName("2606:4700:4700::1111")
        val v4 = InetAddress.getByName("1.1.1.1")
        val next = InetAddress.getByName("1.0.0.1")
        assertEquals(listOf(v4, v6, next), MonitorProbe.routes(listOf(v4, v4, next, v6)))
        for (code in listOf(301, 302, 307, 308, 407, 511)) assertTrue(MonitorProbe.uncertainHttp(code))
        assertFalse(MonitorProbe.uncertainHttp(503))
        assertFalse(MonitorProbe.uncertainHttp(200))
    }
}
