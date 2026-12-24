package dev.summitflow.nightshift.net

import dev.summitflow.nightshift.crypto.B64
import dev.summitflow.nightshift.model.Item
import dev.summitflow.nightshift.model.approvalFingerprint
import dev.summitflow.nightshift.model.challengeBytes
import dev.summitflow.nightshift.model.str
import java.util.UUID
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

enum class Trust { UNREGISTERED, PENDING, REGISTERED }

data class Registration(val state: Trust, val fingerprint: String)

class ApprovalError(val reason: String) : Exception(reason)

/** The background pairing authenticates every API call. The additional approval signature is single use. */
class Approvals(
    private val spki: ByteArray,
    private val post: (String, JsonObject) -> ApiResult,
) {
    private val publicKey = B64.encode(spki)

    private fun request(operation: String, item: Item? = null, decision: String? = null, signature: ByteArray? = null): JsonObject {
        val body = buildJsonObject {
            put("public_key", publicKey)
            // The signed timestamp has one-second precision. Distinct reads must not look like replays.
            put("nonce", UUID.randomUUID().toString())
            if (item != null) {
                put("id", requireNotNull(item.grantId))
                put("decision", requireNotNull(decision))
            }
            if (signature != null) put("signature", B64.encode(signature))
        }
        return when (val r = post("/api/app/approvals/$operation", body)) {
            is ApiResult.Ok -> r.json
            is ApiResult.Err -> throw ApprovalError(when {
                operation == "answer" && r.code == 0 -> "No confirmation. Check whether the request is still open."
                r.code == 404 -> "Aico couldn’t reach phone approvals. Keep this phone paired. Check the Cloudflare route and server version in Aico."
                else -> r.message
            })
        }
    }

    fun registration(action: String): Registration {
        require(action in listOf("status", "enroll", "revoke"))
        val reply = request(action)
        val local = approvalFingerprint(spki)
        if (reply.str("fingerprint") != local) {
            throw ApprovalError("The setup code doesn’t match this phone. Don’t approve setup on your computer.")
        }
        val state = when (reply.str("state")) {
            "registered" -> Trust.REGISTERED
            "pending" -> Trust.PENDING
            "unregistered" -> Trust.UNREGISTERED
            else -> throw ApprovalError("Couldn’t verify the approval settings.")
        }
        return Registration(state, local)
    }

    fun challenge(item: Item, phone: String, decision: String): ByteArray =
        item.challengeBytes(request("challenge", item, decision), phone, publicKey, decision, System.currentTimeMillis() / 1000)

    fun answer(item: Item, decision: String, signature: ByteArray): String {
        val expected = if (decision == "approve") "approved" else "denied"
        val state = request("answer", item, decision, signature).str("state")
        if (state != expected) throw ApprovalError("No confirmation. Check the request on desktop.")
        return when {
            state == "denied" -> "Access denied."
            // These minutes are the window for Aico to claim a single decision.
            item.isBackupChange -> "Return to Aico to finish. Enabled access lasts until turned off."
            item.isLoginAction -> "Delivery checks approved as requested. Stop access in Logins."
            item.isAgentCoordination -> "Messaging approved until stopped or either session ends."
            else -> "Approved for ${item.minutes} min."
        }
    }
}
