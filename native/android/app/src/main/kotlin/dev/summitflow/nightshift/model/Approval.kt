package dev.summitflow.nightshift.model

import dev.summitflow.nightshift.crypto.B64
import kotlinx.serialization.json.JsonObject

fun approvalFingerprint(spki: ByteArray): String =
    B64.sha256(spki).take(8).joinToString("") { "%02X".format(it) }

fun ItemsSnapshot.closedApprovalTags(delivered: List<Item>): List<String> {
    if ("approvals" in unavailable || delivered.isEmpty()) return emptyList()
    val open = needsYou.mapNotNull { it.grantId }.toSet()
    return delivered.mapNotNull { if (it.approvalId != null && it.approvalId !in open) it.tag else null }
}

/** Only sign a fresh challenge for the exact request displayed on this phone, including who asked. */
fun Item.challengeBytes(reply: JsonObject, phone: String, publicKey: String, decision: String, now: Long): ByteArray {
    val request = requireNotNull(grantId)
    require(mobileApproval && !grant.isNullOrBlank() && !requester.isNullOrBlank())
    require(minutes != null && minutes > 0 && ends != null && ends > now)
    require(decision == "approve" || decision == "deny")
    val data = B64.decode(requireNotNull(reply.str("challenge")))
    val binding = parseObject(data.decodeToString(throwOnInvalidSequence = true))
    for (fields in listOf(reply, binding)) {
        require(fields.str("id") == request && fields.str("decision") == decision)
        require(fields.str("title") == title && fields.str("reason") == body && fields.str("agent") == requester)
        require(fields.long("expires") == ends)
    }
    require(binding.long("v") == 1L && binding.str("purpose") == "aico-phone-grant")
    require(binding.str("phone") == phone && binding.str("public_key") == publicKey)
    require(binding.str("grant") == grant && binding.long("minutes") == minutes)
    require(binding.str("nonce")?.matches(Regex("[a-f0-9]{64}")) == true)
    return data
}
