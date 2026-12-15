package dev.summitflow.nightshift

import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.Item
import dev.summitflow.nightshift.model.PendingAck
import dev.summitflow.nightshift.model.parseObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class SiteReceiptTest {
    @get:Rule val tmp = TemporaryFolder()
    private val warning = Item("w", "Site check failed", "example.org", kind = "site", tag = "n-w", severity = "warning")
    private val recovery = Item("r", "Passed again", "example.org", kind = "site", tag = "n-r")
    private val active = parseObject("""{"ok":true,"active_site_ids":["w"]}""")
    private val resolved = parseObject("""{"ok":true,"active_site_ids":["r"],"site_recoveries":{"r":"w"}}""")
    private fun receipt(item: Item) = PendingAck(item.id, "m", 1, false, site = item)

    @Test fun missedIncidentDuringFlightIsQuietEvenWhenDeliveredOutOfOrder() {
        val store = Store(tmp.newFolder())
        store.addAck(receipt(recovery))
        store.addAck(receipt(warning))
        store.confirmAcks(store.pendingAcks(), resolved, 2) { error("already recovered") }
        assertTrue(store.pendingAcks().isEmpty())
        assertTrue(store.received().isEmpty())
    }

    @Test fun stillActiveAfterReconnectShowsOnceAndOnlyThenAllowsTheMatchingRecovery() {
        val dir = tmp.newFolder()
        val store = Store(dir)
        store.addAck(receipt(warning))
        val batch = Store(dir).pendingAcks()
        assertEquals(warning, batch.single().site)
        assertFalse(batch.single().toJson().containsKey("site"))
        val posted = mutableListOf<Item>()
        store.confirmAcks(batch, active, 2, posted::add)
        val shown = store.pendingAcks().single()
        assertTrue(shown.shown)
        assertNull(shown.site)
        store.confirmAcks(listOf(shown), parseObject("""{"ok":true}"""), 3, posted::add)
        store.addAck(receipt(warning))
        store.confirmAcks(store.pendingAcks(), active, 4, posted::add)
        store.addAck(receipt(recovery))
        store.confirmAcks(store.pendingAcks(), resolved, 5, posted::add)
        assertEquals(listOf(warning, recovery), posted)
    }

    @Test fun blockedNotificationCannotGenerateARecoveryAndClosedWarningsStayClosed() {
        val store = Store(tmp.newFolder())
        store.addAck(receipt(warning))
        store.confirmAcks(store.pendingAcks(), active, 2) { false }
        store.addAck(receipt(recovery))
        store.confirmAcks(store.pendingAcks(), resolved, 3) { error("never displayed") }
        store.addAck(receipt(warning))
        store.closeNotices(listOf("n-w"), 3, 9)
        store.confirmAcks(store.pendingAcks(), active, 4) { error("closed in flight") }
        assertTrue(store.pendingAcks().isEmpty())
    }
}
