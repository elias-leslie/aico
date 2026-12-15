package dev.summitflow.nightshift

import dev.summitflow.nightshift.data.Config
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.BuiltinSource
import dev.summitflow.nightshift.model.FcmConfig
import dev.summitflow.nightshift.model.ItemsSnapshot
import dev.summitflow.nightshift.model.Monitor
import dev.summitflow.nightshift.model.MonitorHistory
import dev.summitflow.nightshift.model.MonitorList
import dev.summitflow.nightshift.model.PhoneCheck
import dev.summitflow.nightshift.model.asRows
import dev.summitflow.nightshift.model.long
import dev.summitflow.nightshift.model.obj
import dev.summitflow.nightshift.model.parseObject
import dev.summitflow.nightshift.model.str
import dev.summitflow.nightshift.net.PhoneSites
import dev.summitflow.nightshift.ui.MonitorFilter
import dev.summitflow.nightshift.ui.MonitorFlow
import dev.summitflow.nightshift.ui.matches
import dev.summitflow.nightshift.ui.phoneSupported
import dev.summitflow.nightshift.ui.showPhoneResult
import dev.summitflow.nightshift.ui.statusText
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class BuiltinMonitorTest {
    @get:Rule val tmp = TemporaryFolder()

    private val custom = Monitor("site:custom-0123", "Public", "https://example.org/")
    private val launch = Monitor("site:seeyousunday", "Sunday", "seeyousunday.com", project = "Launch",
        alerts = true, slowMs = 0, certDays = 0,
        builtin = BuiltinSource("launch", "Signup and homepage", 5, true))
    private val group = Monitor("site:summitflow", "SummitFlow sites", "SummitFlow sites",
        phoneMin = 0, builtin = BuiltinSource("group", "Shared connection", 5, false))
    private val access = Monitor("site:aico", "Aico", "aico.summitflow.dev", phoneMin = 0,
        builtin = BuiltinSource("access", "Sign-in page", 5, false))
    private val result = PhoneCheck(launch.id, launch.title, 500, "ok", 152, "Public page")

    private fun response(active: List<Monitor>?, removed: List<Monitor> = emptyList()) = buildJsonObject {
        put("needs_you", JsonArray(emptyList()))
        put("recent", JsonArray(emptyList()))
        put("monitors", listOf(custom).asRows())
        if (active != null) {
            put("builtins", active.asRows())
            put("removedBuiltins", removed.asRows())
        }
        // Deliberately stale, to verify authoritative built-in controls win.
        put("site_alerts", JsonArray(listOf(JsonPrimitive(launch.id))))
    }

    @Test fun oldAndNewMonitorSectionsCanCoexistAndSurviveOfflineUse() {
        val list = listOf(launch.copy(latest = result, next = 800), group)
        val snapshot = ItemsSnapshot.parse(response(list, listOf(access)), 505)
        assertEquals(listOf(custom), snapshot.monitors)
        assertEquals(list, snapshot.builtins)
        assertEquals(listOf(access), snapshot.removedBuiltins)
        assertEquals(snapshot, ItemsSnapshot.fromCache(snapshot.toJson()))
        assertNull(ItemsSnapshot.parse(response(null), 505).builtins)
        assertEquals(emptyList<Monitor>(), ItemsSnapshot.parse(response(emptyList()), 505).builtins)
    }

    @Test fun malformedOrDuplicateIdentityDoesNotEnterTheFallbackCache() {
        assertNull(MonitorList.read(response(listOf(launch, launch))))
        assertNull(MonitorList.read(response(listOf(launch), listOf(launch))))
        assertNull(MonitorList.read(response(listOf(launch.copy(builtin = null)))))
        assertNull(MonitorList.read(response(listOf(custom.copy(builtin = launch.builtin)))))
    }

    @Test fun noProbeRunsTwiceAndAlertPreferencesDoNotChooseTheNewSchedule() {
        val saved = setOf(launch.id)
        fun rules(vararg list: Monitor) = PhoneSites.builtinRules(MonitorList(listOf(custom), list.toList()), saved)
        assertTrue(rules().isEmpty())
        assertTrue(rules(launch.copy(enabled = false)).isEmpty())
        assertTrue(rules(launch.copy(phoneMin = 0)).isEmpty())
        assertTrue(rules(access, group).isEmpty())
        val muted = launch.copy(alerts = false, phoneMin = 60)
        val tracking = rules(muted)
        assertEquals(listOf(muted), tracking.values.toList())
        assertTrue(PhoneSites.dueTargets(tracking.values, mapOf(launch.id to result.copy(scheduledAt = 120)), 1020, false).isEmpty())
        assertEquals(15, PhoneSites.builtinRules(MonitorList(emptyList()), saved)[launch.id]?.phoneMin)
    }

    @Test fun healthUsesOnlyActiveSettingsAndIgnoresLateRepliesAfterRemoval() {
        val path = tmp.newFolder()
        val store = Store(path)
        store.saveConfig(Config("https://example.invalid", "cid", "csec", emptyList(), "", FcmConfig("p", "a", "k", "s"),
            "dev", "phone", "au", "enc", "sig", null, false))
        val active = response(listOf(launch.copy(latest = result), group), listOf(access))
        store.updateLocalAlerts("dev", active)
        assertEquals(listOf(launch, group), Store(path).monitorList().builtins)
        assertTrue(store.allowsSite(launch.id))
        store.mergePhoneChecks("dev", listOf(result), startedAt = 490)
        val revision = store.beginSettingsRead()
        store.saveMonitors("dev", listOf(custom), builtins = emptyList())
        store.updateLocalAlerts("dev", active, revision)
        assertFalse(Store(path).allowsSite(launch.id))
        assertTrue(store.phoneChecks().isEmpty())
        assertTrue(PhoneSites.builtinRules(store.monitorList(), store.siteAlerts()).isEmpty())
        store.saveMonitors("dev", listOf(custom), builtins = listOf(launch.copy(enabled = false)))
        assertFalse(store.allowsSite(launch.id))
    }

    @Test fun builtinsAreEditedByIdentityOnlyAndCanBeRestored() {
        val request = MonitorFlow.request("save", launch.copy(homeMin = 60, phoneMin = 30))
        val payload = requireNotNull(request.obj("monitor"))
        assertEquals(launch.id, payload.str("id"))
        assertEquals(launch.target, payload.str("target"))
        assertEquals(60L, payload.long("homeMin"))
        assertEquals(30L, payload.long("phoneMin"))
        assertFalse("builtin" in payload)
        assertEquals(0L, MonitorFlow.request("save", access.copy(phoneMin = 30)).obj("monitor")?.long("phoneMin"))
        val restore = MonitorFlow.request("restore", launch)
        assertEquals("restore", restore.str("op"))
        assertEquals(launch.id, restore.str("id"))
        assertFalse("monitor" in restore)
    }

    @Test fun searchAndFilteringRespectConfiguredStateAndAddress() {
        assertTrue(launch.matches(MonitorFilter.ALL, "sUNday"))
        assertTrue(launch.matches(MonitorFilter.ALL, "launch"))
        assertTrue(launch.matches(MonitorFilter.ALL, "seeyousunday.com"))
        assertFalse(launch.matches(MonitorFilter.PAUSED, ""))
        val failed = launch.copy(latest = result.copy(state = "failed"))
        assertTrue(failed.matches(MonitorFilter.ATTENTION, ""))
        assertFalse(failed.copy(enabled = false).matches(MonitorFilter.ATTENTION, ""))
        assertFalse(launch.copy(latest = result).matches(MonitorFilter.ATTENTION, ""))
        assertTrue(launch.copy(enabled = false).matches(MonitorFilter.PAUSED, ""))
    }

    @Test fun aPausedSourceKeepsItsLastCheckAndDoesNotNeedAttention() {
        val paused = launch.copy(builtin = requireNotNull(launch.builtin).copy(paused = true),
            latest = result.copy(state = "failed"))
        val snapshot = ItemsSnapshot.parse(response(listOf(paused, access)), 505)
        val rows = requireNotNull(ItemsSnapshot.fromCache(snapshot.toJson()).builtins)
        assertEquals(listOf(paused, access), rows)
        assertTrue(paused.matches(MonitorFilter.PAUSED, ""))
        assertFalse(paused.matches(MonitorFilter.ATTENTION, ""))
        assertTrue(paused.statusText(true).startsWith("Source paused · Last check "))
        assertTrue(custom.copy(enabled = false, latest = result).statusText(false).startsWith("Paused · Last check "))
    }

    @Test fun unfamiliarPublicCheckKeepsTheServersSettingWithoutOfferingAnUnsupportedProbe() {
        val future = launch.copy(id = "site:future", phoneMin = 60)
        assertTrue(launch.phoneSupported)
        assertFalse(access.phoneSupported)
        assertFalse(future.phoneSupported)
        assertEquals(60L, MonitorFlow.request("save", future).obj("monitor")?.long("phoneMin"))
        val ok = launch.copy(latest = result)
        assertFalse(ok.showPhoneResult(result.copy(checkedAt = 499, state = "failed")))
        assertTrue(ok.showPhoneResult(result.copy(checkedAt = 501, state = "failed")))
    }

    @Test fun changingHistoryIntervalsPreservesThePhoneObservationAndNextCheck() {
        val store = Store(tmp.newFolder())
        store.saveConfig(Config("https://example.invalid", "cid", "csec", emptyList(), "", FcmConfig("p", "a", "k", "s"),
            "dev", "phone", "au", "enc", "sig", null, false))
        store.updateLocalAlerts("dev", response(listOf(launch)))
        store.mergePhoneChecks("dev", listOf(result), startedAt = 490)
        val hourly = launch.copy(homeMin = 60)
        store.updateLocalAlerts("dev", response(listOf(hourly)))
        assertEquals(hourly, store.monitorList().builtins?.single())
        assertEquals(result.copy(scheduledAt = 490), store.phoneChecks().single())
        assertTrue(hourly.samePhoneRule(launch))
        assertFalse(custom.samePhoneRule(custom.copy(target = "https://example.org/new")))
        assertFalse(launch.samePhoneRule(launch.copy(enabled = false)))
    }

    @Test fun chartBreaksOnlyAcrossMissingIntervalsAndHonorsTheExactOrigin() {
        val history = requireNotNull(MonitorHistory.read(parseObject(
            """{"start":1020,"columns":24,"points":[],"incidents":[],"count":0}""")))
        assertFalse(history.gap(1021, 8219, 86400, 60)) // first and second columns
        assertTrue(history.gap(4619, 8220, 86400, 60)) // missing second column
        assertFalse(history.gap(80300, 87420, 86400, 60)) // inclusive end
        val custom = history.copy(columns = 144)
        assertFalse(custom.gap(1020, 4620, 86400, 60))
        assertTrue(custom.gap(1020, 8220, 86400, 60))
        assertTrue(history.copy(start = null, columns = null).gap(100, 4000, 86400, 5))
    }
}
