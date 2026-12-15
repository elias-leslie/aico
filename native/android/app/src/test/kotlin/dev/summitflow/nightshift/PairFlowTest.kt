package dev.summitflow.nightshift

import dev.summitflow.nightshift.data.Config
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.FcmConfig
import dev.summitflow.nightshift.model.parseObject
import dev.summitflow.nightshift.net.ApiResult
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PairFlowTest {
    @get:Rule val tmp = TemporaryFolder()

    private val old = Config("https://home.invalid", "cid", "csec", emptyList(), "", FcmConfig("p", "a", "k", "s"),
        "old", "Phone", "au", "enc", "sig", null, false)
    private val next = old.copy(deviceId = "new", keySlot = 1)
    private val healthy = ApiResult.Ok(parseObject("""{"ok":true,"now":12345}"""))

    private fun staged() = Store(tmp.newFolder()).also {
        it.saveConfig(old)
        it.stagePairing(next)
    }

    @Test fun onlyAMatchingRegistrationConfirmsWithoutAHealthCheck() {
        val store = staged()
        val reply = ApiResult.Ok(parseObject("""{"device_id":"new","name":"Test phone"}"""))
        assertNull(PairFlow.reconcile(store, next, reply) { error("Unexpected health check") })
        assertEquals("Test phone", store.config()?.name)
        assertEquals(1, store.config()?.keySlot)
        assertNull(store.pendingPairing())
    }

    @Test fun aRefusalOnlyRemovesTheUnusedKeys() {
        val store = staged()
        val dropped = mutableListOf<Int>()
        val error = PairFlow.reconcile(store, next, ApiResult.Err(401, "Expired link"), { dropped.add(it) }) {
            error("Unexpected health check")
        }
        assertEquals("Expired link", error)
        assertEquals(listOf(1), dropped)
        assertEquals("old", store.config()?.deviceId)
        assertNull(store.pendingPairing())
    }

    @Test fun aLostReplyConfirmsUsingTheNewKeysOrKeepsBothSlotsForLater() {
        val lost = ApiResult.Err(0, "Connection closed")
        val connected = staged()
        assertNull(PairFlow.reconcile(connected, next, lost) { healthy })
        assertEquals("new", connected.config()?.deviceId)
        for (reply in listOf(lost, ApiResult.Err(503, "Unavailable"),
            ApiResult.Err(408, "Timeout"), ApiResult.Ok(parseObject("""{"device_id":"other"}""")))) {
            val dir = tmp.newFolder()
            val store = Store(dir)
            store.saveConfig(old)
            store.stagePairing(next)
            assertNotNull(PairFlow.reconcile(store, next, reply) { lost })
            val reopened = Store(dir)
            assertEquals("old", reopened.config()?.deviceId)
            val pending = requireNotNull(reopened.pendingPairing())
            assertEquals("new", pending.deviceId)
            assertNull(PairFlow.reconcile(reopened, pending, null) { healthy })
            assertEquals("new", Store(dir).config()?.deviceId)
            assertNull(Store(dir).pendingPairing())
        }
    }

    @Test fun anUnconfirmedCheckCannotSilentlySwitchOrResurrectAnUnpairedPhone() {
        val store = staged()
        val unknown = ApiResult.Err(401, "Unknown", parseObject("""{"error":"unknown device; pair the app again"}"""))
        assertTrue(PairFlow.reconcile(store, next, null) { unknown }!!.contains("fresh link"))
        assertNotNull(PairFlow.reconcile(store, next, null) { ApiResult.Ok(parseObject("""{"ok":true}""")) })
        assertEquals("old", store.config()?.deviceId)
        assertNotNull(PairFlow.reconcile(store, next, null) { store.wipe(); healthy })
        assertNull(store.config())
        assertNull(store.pendingPairing())
    }
}
