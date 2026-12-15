package dev.summitflow.nightshift

import dev.summitflow.nightshift.model.Item
import dev.summitflow.nightshift.model.ItemsSnapshot
import dev.summitflow.nightshift.net.Act
import dev.summitflow.nightshift.net.ApiResult
import dev.summitflow.nightshift.ui.ItemsUi
import org.junit.Assert.*
import org.junit.Test

class RemoteInboxTest {
    private val origin = "https://aico.example.org"
    private val push = Item("receipt", "Question", "Open Aico", url = "$origin/?ask=abcdef012345")
    private val question = Item("q:abcdef012345", "Review the changes?", "Choose an option.")
    private val snapshot = ItemsSnapshot(1L, null, listOf(question), emptyList())

    @Test fun aPairedLinkFindsTheLiveQuestionWithoutReplacingTheReceipt() {
        assertEquals(question, snapshot.find(push.questionRow(listOf(origin))!!))
        assertEquals("receipt", push.openId)
        assertNull(push.questionRow(listOf("https://other.example.org")))
        assertNull(push.copy(url = "${push.url}&extra=1").questionRow(listOf(origin)))
        assertNull(push.copy(url = "$origin/other/?ask=abcdef012345").questionRow(listOf(origin)))
    }

    @Test fun onlyTheCurrentUnchangedQuestionCanBeAnswered() {
        val current = ItemsUi(snapshot, false, null, current = true)
        assertTrue(current.canAct(question))
        assertFalse(current.canAct(push))
        assertFalse(current.canAct(question.copy(body = "Changed")))
        assertFalse(current.copy(current = false).canAct(question))
        assertFalse(current.copy(refreshing = true).canAct(question))
        assertEquals(Act.UNCONFIRMED, Act.read(ApiResult.Err(0, "Timeout")).text)
        assertEquals("Unavailable", Act.read(ApiResult.Err(503, "Unavailable")).text)
    }
}
