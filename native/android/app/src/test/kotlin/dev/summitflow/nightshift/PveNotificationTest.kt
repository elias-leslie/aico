package dev.summitflow.nightshift

import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.Item
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PveNotificationTest {
    @get:Rule val temp = TemporaryFolder()

    private val alarm = Item("failure", "No heartbeat", "", severity = "critical", tag = "pve-sender:outage", ts = 100)
    private val recovered = alarm.copy(id = "recovery", title = "Checking in again", severity = "ok", ts = 400)

    @Test fun reconnectKeepsTheLatestStateForEachWatchdogCheck() {
        val dir = temp.newFolder()
        val posted = mutableListOf<String>()
        fun deliver(item: Item) = Store(dir).addReceived(item, now = 2000) { posted.add(item.id) }

        assertFalse(deliver(recovered))
        assertFalse(deliver(alarm))
        assertFalse(deliver(recovered))
        assertTrue(deliver(alarm.copy(id = "other", tag = "pve-sender:floor:workstation")))
        assertTrue(deliver(alarm.copy(id = "new", ts = 700)))
        assertFalse(deliver(recovered))
        assertEquals(listOf("other", "new"), posted)
        assertEquals(posted.reversed(), Store(dir).received().map { it.id })
    }

    @Test fun remembersRecoveryAfterHistoryRollsOverWithoutFilteringOtherSenders() {
        val store = Store(temp.newFolder())
        assertFalse(store.addReceived(recovered, now = 1000))
        repeat(Store.MAX_RECEIVED) {
            assertTrue(store.addReceived(alarm.copy(id = "other-$it", tag = "other", ts = 900L - it), now = 1000))
        }
        assertFalse(store.addReceived(alarm, now = 1000))
        store.wipe()
        assertTrue(store.addReceived(alarm, now = 1000))
    }

    @Test fun aBlockedWarningOrAWarningForAnotherCheckCannotTriggerRecovery() {
        val dir = temp.newFolder()
        val store = Store(dir)
        assertTrue(store.addReceived(alarm.copy(id = "other", tag = "pve-sender:door"), now = 200))
        assertFalse(store.addReceived(alarm, now = 200) { false })
        assertFalse(Store(dir).addReceived(recovered, now = 500) { error("Unexpected recovery") })
        assertEquals(listOf("other"), Store(dir).received().map { it.id })
    }

    @Test fun aShownWarningGetsOneRecoveryEvenAfterRestartAndHistoryRollover() {
        val dir = temp.newFolder()
        val store = Store(dir)
        assertTrue(store.addReceived(alarm, now = 150))
        repeat(Store.MAX_RECEIVED) {
            store.addReceived(alarm.copy(id = "other-$it", tag = "other"), now = 200)
        }
        val posted = mutableListOf<String>()
        fun deliver(item: Item) = Store(dir).addReceived(item, now = 1000) { posted.add(item.id) }
        assertFalse(deliver(alarm.copy(ts = 350))) // delivery retry
        assertTrue(deliver(recovered))
        assertFalse(deliver(recovered.copy(id = "extra", ts = 500)))
        assertTrue(deliver(alarm.copy(id = "next", severity = "warning", ts = 600)))
        assertTrue(deliver(recovered.copy(id = "next-recovery", ts = 900)))
        assertEquals(listOf("recovery", "next", "next-recovery"), posted)
    }
}
