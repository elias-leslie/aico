package dev.summitflow.nightshift

import dev.summitflow.nightshift.crypto.B64
import dev.summitflow.nightshift.crypto.ApprovalKey
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.model.*
import dev.summitflow.nightshift.net.ApiResult
import dev.summitflow.nightshift.net.ApprovalError
import dev.summitflow.nightshift.net.Approvals
import dev.summitflow.nightshift.net.Signing
import dev.summitflow.nightshift.net.Trust
import dev.summitflow.nightshift.ui.ItemsUi
import dev.summitflow.nightshift.ui.approvalTickMillis
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ApprovalTest {
    @Test fun missingRouteDoesNotSuggestPairingAgain() {
        val client = Approvals("abc".toByteArray()) { _, _ -> ApiResult.Err(404, "Not found") }
        val error = assertThrows(ApprovalError::class.java) { client.registration("status") }
        assertTrue(error.reason.contains("Cloudflare"))
        assertTrue(error.reason.contains("Keep this phone paired"))
    }

    @get:Rule val temp = TemporaryFolder()
    private val request = "0123456789abcdef0123456789abcdef"
    private val phone = "device"
    private val key = "public-key"
    private val expires = 1750000000L
    private val row = Item.parse(parseObject("""{
      "id":"a:$request","title":"Chrome?","body":"Review a draft","requester":"owner",
      "grant":"owner-chrome","minutes":10,"ends":$expires,"mobile_approval":true
    }"""))!!
    private val signed = """{"v":1,"purpose":"aico-phone-grant","phone":"$phone","public_key":"$key",
      "id":"$request","grant":"owner-chrome","minutes":10,"title":"Chrome?","reason":"Review a draft",
      "agent":"owner","expires":$expires,"decision":"approve","nonce":"${"a".repeat(64)}"}"""
    private fun reply(data: String) = parseObject("""{
      "id":"$request","decision":"approve","title":"Chrome?","reason":"Review a draft",
      "agent":"owner","expires":$expires,"challenge":"${B64.encode(data.toByteArray())}"
    }""")

    @Test fun matchesLiveGrantAndSignsExactBytesOnly() {
        val fromCache = Item.parse(row.toJson())!!
        assertEquals(row, fromCache)
        assertArrayEquals(signed.toByteArray(), fromCache.challengeBytes(reply(signed), phone, key, "approve", expires - 1))
        for (field in listOf("phone", "public_key", "purpose", "v", "id", "decision", "reason", "agent", "title", "minutes", "grant", "expires", "nonce")) {
            val wrong = signed.replace("\"$field\":", "\"unexpected\":")
            assertThrows(field, IllegalArgumentException::class.java) {
                row.challengeBytes(reply(wrong), phone, key, "approve", expires - 1)
            }
        }
    }

    @Test fun refusesExpiredCrossedOrChangedRequestsBeforePrompt() {
        val body = reply(signed)
        val changed = listOf(row.copy(mobileApproval = false), row.copy(title = "Email?"),
            row.copy(requester = "wrong"), row.copy(minutes = 11), row.copy(body = "Changed"),
            row.copy(grant = "github-admin"), row.copy(id = "n:$request"))
        for (r in changed) assertThrows(IllegalArgumentException::class.java) {
            r.challengeBytes(body, phone, key, "approve", expires - 1)
        }
        assertThrows(IllegalArgumentException::class.java) { row.challengeBytes(body, phone, key, "deny", expires - 1) }
        assertThrows(IllegalArgumentException::class.java) { row.challengeBytes(body, phone, key, "approve", expires) }
        assertThrows(IllegalArgumentException::class.java) { row.challengeBytes(body, "old", key, "approve", expires - 1) }
    }

    @Test fun notificationTargetsExactGrantWithoutChangingReceiptId() {
        val push = Push.parse("m", """{"v":1,"id":"log-1","title":"Chrome?",
            "approval_id":"$request","mobile_approval":true}""".toByteArray()) as Push.ItemPush
        assertEquals("log-1", push.id)
        assertEquals(row.id, push.item.openId)
        assertEquals("log-1", push.item.copy(approvalId = null).openId)
        assertEquals("log-1", push.item.copy(approvalId = "../status").openId)
        assertNull(push.item.grantId)
    }

    @Test fun fingerprintMatchesDesktopFormat() {
        assertEquals("BA7816BF8F01CFEA", approvalFingerprint("abc".toByteArray()))
    }

    @Test fun closeBeforeDeliverySurvivesRestartAndOnlyClosesThatNotice() {
        val dir = temp.newFolder()
        Store(dir).closeNotices(listOf("n-one", "n-two", "legacy"), now = 50, until = 150)
        val store = Store(dir)
        val item = Item("one", "Open Chrome?", "Check settings", tag = "n-one", approvalId = request)
        assertFalse(store.addReceived(item, now = 60))
        assertFalse(store.addReceived(item.copy(id = "two", tag = "n-two"), now = 60))
        assertTrue(store.received().isEmpty())
        assertTrue(store.addReceived(item.copy(id = "new", tag = "n-new"), now = 60))
        assertTrue(store.addReceived(item.copy(id = "legacy", tag = "legacy"), now = 60))
        assertFalse(store.addReceived(item.copy(id = "expired", ends = 60), now = 60))
        assertFalse(store.addReceived(item.copy(id = "new", tag = "n-new"), now = 60))
        store.wipe()
        assertTrue(store.addReceived(item, now = 60))
    }

    @Test fun mismatchedServerSetupCodeNeverBecomesLocalApproval() {
        for (state in listOf("pending", "registered")) {
            val client = Approvals("abc".toByteArray()) { _, _ ->
                ApiResult.Ok(parseObject("""{"state":"$state","fingerprint":"AAAAAAAAAAAAAAAA"}"""))
            }
            assertThrows(ApprovalError::class.java) { client.registration("status") }
        }
    }

    @Test fun closingInTheAppDismissesExistingAndDelayedNotificationsForOnlyThatRequest() {
        val dir = temp.newFolder()
        val store = Store(dir)
        val first = Item("one", "Check Chrome", "Reason", tag = "n-one", approvalId = request)
        assertTrue(store.addReceived(first, now = 60))
        assertEquals(listOf("n-one"), store.closeApproval(row, now = 70))
        val delayed = first.copy(id = "late", tag = "n-late")
        assertFalse(Store(dir).addReceived(delayed, now = 80))
        assertTrue(store.addReceived(delayed.copy(approvalId = "f".repeat(32)), now = 80))
    }

    @Test fun sameSecondApprovalChecksHaveDistinctSignedInputs() {
        val seen = mutableSetOf<String>()
        val client = Approvals("abc".toByteArray()) { path, body ->
            val signed = Signing.canonical("POST", path, 100, body.toString().toByteArray())
            assertTrue(seen.add(signed))
            ApiResult.Ok(parseObject("""{"state":"registered","fingerprint":"BA7816BF8F01CFEA"}"""))
        }
        repeat(2) { assertEquals(Trust.REGISTERED, client.registration("status").state) }
    }

    @Test fun biometricResultSurvivesLostLiveFeedButNotChangedOrClosedRequest() {
        val snap = ItemsSnapshot(100, null, listOf(row), emptyList())
        val live = ItemsUi(snap, false, null, true)
        val paused = live.copy(current = false)
        assertTrue(live.accepts(row, 100))
        assertFalse(paused.accepts(row, 100))
        assertTrue(paused.accepts(row, 100, authenticated = true))
        assertTrue(paused.copy(error = "Offline").accepts(row, 100, authenticated = true))
        assertFalse(paused.accepts(row.copy(body = "Changed"), 100, authenticated = true))
        assertFalse(paused.accepts(row, expires, authenticated = true))
        val closed = live.copy(snapshot = snap.copy(needsYou = emptyList()))
        assertFalse(closed.accepts(row, 100, authenticated = true))
        assertTrue(closed.discardShortcut(row.id))
        assertFalse(closed.copy(refreshing = true).discardShortcut(row.id))
        assertTrue(paused.copy(error = "Offline").discardShortcut(row.id))
        assertFalse(live.discardShortcut(row.id))
    }

    @Test fun explicitReenrollmentUsesNewKeyEvenIfOldCertificateStillExists() {
        val old = byteArrayOf(1)
        val fresh = byteArrayOf(2)
        assertSame(fresh, ApprovalKey.registrationKey("enroll", phone, { old }, { fresh }))
        for (op in listOf("status", "revoke")) {
            assertSame(old, ApprovalKey.registrationKey(op, phone, { old }, { error("unexpected key creation") }))
        }
    }

    @Test fun countdownUsesMinuteBoundariesBeforeFinalMinute() {
        assertEquals(60_000L, approvalTickMillis(120_000))
        assertEquals(20_030L, approvalTickMillis(80_030))
        assertEquals(1_000L, approvalTickMillis(60_000))
        assertEquals(350L, approvalTickMillis(1_350))
    }

    @Test fun onlyCancelNotificationsMissingFromACompleteApprovalList() {
        val pending = Item("one", "Open Chrome?", "Why", tag = "n-one", approvalId = request)
        val receipts = listOf(pending, pending.copy(id = "two", tag = "n-two", approvalId = "f".repeat(32)),
            pending.copy(id = "other", tag = "n-other", approvalId = null))
        val snap = ItemsSnapshot(100, null, listOf(row), emptyList())
        assertEquals(listOf("n-two"), snap.closedApprovalTags(receipts))
        assertTrue(snap.copy(unavailable = listOf("approvals")).closedApprovalTags(receipts).isEmpty())
    }

    @Test fun enrollmentRequiresMatchingFingerprintAndNoExtraFields() {
        val client = Approvals("abc".toByteArray()) { path, body ->
            assertEquals(setOf("public_key", "nonce"), body.keys)
            assertEquals("YWJj", body.str("public_key"))
            val fingerprint = if (path.endsWith("/revoke")) "WRONG" else "BA7816BF8F01CFEA"
            val state = when (path) {
                "/api/app/approvals/enroll" -> "pending"
                "/api/app/approvals/status" -> "registered"
                else -> "unregistered"
            }
            ApiResult.Ok(parseObject("""{"state":"$state","fingerprint":"$fingerprint"}"""))
        }
        assertEquals(Trust.PENDING, client.registration("enroll").state)
        assertEquals(Trust.REGISTERED, client.registration("status").state)
        assertThrows(ApprovalError::class.java) { client.registration("revoke") }
    }

    @Test fun oneTimeApprovalsDoNotGrantTimedAccess() {
        val backup = row.copy(grant = "cloudflare-backups", minutes = 1)
        val proof = signed.replace("owner-chrome", "cloudflare-backups").replace("\"minutes\":10", "\"minutes\":1")
        assertArrayEquals(proof.toByteArray(), backup.challengeBytes(reply(proof), phone, key, "approve", expires - 1))
        val client = Approvals("abc".toByteArray()) { _, body ->
            val state = if (body.str("decision") == "approve") "approved" else "denied"
            ApiResult.Ok(parseObject("""{"state":"$state"}"""))
        }
        val signature = byteArrayOf(1, 2)
        val message = client.answer(backup, "approve", signature)
        assertTrue(message.contains("Return to Aico"))
        assertTrue(message.contains("until"))
        assertFalse(message.contains("min."))
        assertEquals("Access denied.", client.answer(backup, "deny", signature))
        val pair = row.copy(grant = "agent-coordination", minutes = 1)
        val pairProof = proof.replace("cloudflare-backups", "agent-coordination")
        assertArrayEquals(pairProof.toByteArray(), pair.challengeBytes(reply(pairProof), phone, key, "approve", expires - 1))
        assertThrows(IllegalArgumentException::class.java) {
            pair.challengeBytes(reply(proof), phone, key, "approve", expires - 1)
        }
        assertEquals("Messaging approved until stopped or either session ends.", client.answer(pair, "approve", signature))
        assertEquals("Access denied.", client.answer(pair, "deny", signature))
        assertEquals("Approved for 10 min.", client.answer(row, "approve", signature))
    }

    @Test fun sendsDecisionOnceAndRequiresConfirmation() {
        var calls = 0
        val client = Approvals("abc".toByteArray()) { path, body ->
            calls++
            assertEquals("/api/app/approvals/answer", path)
            assertEquals(setOf("public_key", "nonce", "id", "decision", "signature"), body.keys)
            assertEquals(request, body.str("id"))
            assertEquals("deny", body.str("decision"))
            assertEquals("YWJj", body.str("public_key"))
            assertEquals("AQI", body.str("signature"))
            ApiResult.Ok(parseObject("""{"state":"approved"}"""))
        }
        assertThrows(ApprovalError::class.java) { client.answer(row, "deny", byteArrayOf(1, 2)) }
        assertEquals(1, calls)
    }
}
