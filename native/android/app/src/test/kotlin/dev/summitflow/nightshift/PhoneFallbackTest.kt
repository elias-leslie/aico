package dev.summitflow.nightshift

import dev.summitflow.nightshift.model.PhoneCheck
import dev.summitflow.nightshift.model.parseObject
import dev.summitflow.nightshift.net.PhoneSites
import org.junit.Assert.*
import org.junit.Test

class PhoneFallbackTest {
    private val sample = PhoneCheck("site:example", "example.org", 123, "failed", 431, "HTTP 503")
    private var stored = parseObject("{}")
    private val posted = mutableListOf<String>()
    private fun check(
        state: String, network: Long? = 1, homeAway: Boolean = true, enabled: Boolean = true, allowed: Boolean = true,
    ) {
        stored = PhoneSites.incidents(stored, network, homeAway, listOf(sample.copy(state = state)),
            if (enabled) setOf(sample.id) else emptySet()) {
            if (allowed) posted.add(it.state)
            allowed
        }
    }

    @Test fun ambiguousResponsesOfflineAndAirplaneModeNeverCountAsFailures() {
        repeat(2) {
            check("failed")
            check("failed", network = null)
            check("failed")
            check("unknown")
            check("failed")
            check("failed", network = 2)
            check("ok")
        }
        assertTrue(stored.isEmpty())
        assertTrue(posted.isEmpty())
    }

    @Test fun confirmedSiteFailuresWarnOnceAndOnlyRecoverAfterARealSuccess() {
        repeat(3) { check("failed") }
        check("unknown")
        check("ok", network = null)
        assertEquals(listOf("failed"), posted)
        check("ok")
        check("ok")
        assertEquals(listOf("failed", "ok"), posted)
        assertTrue(stored.isEmpty())
    }

    @Test fun homeTakingOverRetiresAPhoneWarningWithoutInventingARecovery() {
        repeat(2) { check("failed") }
        check("unknown", homeAway = false)
        assertTrue(stored.isEmpty())
        assertEquals(listOf("failed"), posted)
    }

    @Test fun disabledSitesAndBlockedWarningsDoNotSendRecovery() {
        repeat(2) { check("failed", enabled = false) }
        repeat(2) { check("failed", allowed = false) }
        check("ok")
        repeat(2) { check("failed", homeAway = false) }
        assertTrue(posted.isEmpty())
        assertTrue(stored.isEmpty())
    }

    @Test fun cachesResponseTimingWithoutTurningItIntoASharedHomeCheck() {
        assertEquals(sample, PhoneCheck.parse(sample.toJson()))
    }
}
