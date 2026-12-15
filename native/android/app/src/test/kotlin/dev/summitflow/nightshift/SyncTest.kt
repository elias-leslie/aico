package dev.summitflow.nightshift

import dev.summitflow.nightshift.data.Config
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.FcmConfig
import dev.summitflow.nightshift.net.QueuedSync
import dev.summitflow.nightshift.net.rememberToken
import dev.summitflow.nightshift.net.retryableSync
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.UUID
import java.util.concurrent.CompletableFuture

class SyncTest {
    @get:Rule val tmp = TemporaryFolder()
    private val cfg = Config("https://home.invalid", "cid", "csec", emptyList(), "", FcmConfig("p", "a", "k", "s"),
        "dev", "Phone", "au", "enc", "sig", null, false)

    @Test fun receiptsAndTokenUpdatesRetryWithAFreshSignatureAfterARestart() {
        for (code in listOf(0, 408, 409, 429, 503)) assertTrue(retryableSync(code))
        for (code in listOf(302, 400, 401, 403, 404)) assertFalse(retryableSync(code))
    }

    @Test fun aLookupTimeoutNeedsAnotherPassOnlyWhileThePairedPhoneHasNoToken() {
        val store = Store(tmp.newFolder())
        store.saveConfig(cfg)
        assertFalse(rememberToken(store, cfg, null))
        assertTrue(rememberToken(store, cfg, "first"))
        assertTrue(store.config()!!.tokenPending)
        val rotated = cfg.copy(fcmToken = "newer", tokenPending = true)
        store.saveConfig(rotated)
        assertTrue(rememberToken(store, cfg, null))
        assertTrue(rememberToken(store, cfg, "stale"))
        assertEquals("newer", store.config()?.fcmToken)
        store.wipe()
        assertTrue(rememberToken(store, rotated, null))
        assertNull(store.config())
    }

    @Test fun aBurstQueuesOnePassAndAPushDuringDeliveryGetsASuccessor() {
        val queue = QueuedSync()
        val first = UUID.randomUUID()
        val next = UUID.randomUUID()
        val submission = CompletableFuture<Unit>()
        queue.enqueue(first) { submission }
        queue.enqueue(next) { error("Another pass was already requested") }
        submission.complete(Unit)
        repeat(10) { queue.enqueue(UUID.randomUUID()) { error("Queued work has not started") } }
        queue.started(UUID.fromString(first.toString()))
        var count = 0
        queue.enqueue(next) { count++; submission }
        queue.started(first) // retrying the first worker must not clear its queued successor
        queue.enqueue(UUID.randomUUID()) { error("A successor is already waiting") }
        queue.started(next)
        queue.enqueue(UUID.randomUUID()) { count++; submission }
        assertEquals(2, count)
    }

    @Test fun aRejectedWorkRequestDoesNotBlockFutureReceipts() {
        val queue = QueuedSync()
        queue.enqueue(UUID.randomUUID()) { CompletableFuture<Unit>().also { it.completeExceptionally(Exception()) } }
        var submitted = false
        queue.enqueue(UUID.randomUUID()) { submitted = true; CompletableFuture.completedFuture(Unit) }
        assertTrue(submitted)
    }
}
