package dev.summitflow.nightshift

import dev.summitflow.nightshift.alarm.OutageAlarm
import dev.summitflow.nightshift.net.PublicSiteConfig
import dev.summitflow.nightshift.net.PublicSites
import java.io.InterruptedIOException
import java.net.UnknownHostException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class PublicSitesTest {
    // Stop before OkHttp opens a socket. Fixtures use the actual phone requests.
    private fun check(reply: (Request) -> Response) = PublicSites.check(
        PublicSites.client.newBuilder().addInterceptor { reply(it.request()) }.build(),
    )

    private fun Request.answer(status: Int, html: String = ""): Response =
        Response.Builder().request(this).protocol(Protocol.HTTP_2).code(status).message("fixture")
            .body(html.toResponseBody("text/html".toMediaType())).build()

    private fun page(name: String) = "<html><head><title>$name</title></head><body>Welcome</body></html>"

    @Test fun backgroundOnlyRequestsEnabledKnownSites() {
        val requests = mutableListOf<String>()
        val http = PublicSites.client.newBuilder().addInterceptor {
            requests.add(it.request().url.host)
            it.request().answer(200, page("SeeYouSunday"))
        }.build()
        assertTrue(PublicSites.check(http, emptySet()).isEmpty())
        assertTrue(PublicSites.check(http, setOf("site:aico", "https://other.example/")).isEmpty())
        val rows = PublicSites.check(http, setOf("site:seeyousunday", "site:aico"))
        assertEquals(listOf("seeyousunday.com"), requests)
        assertEquals("site:seeyousunday", rows.single().id)
        assertEquals("ok", rows.single().state)
    }

    @Test fun onlyTheTwoPublicHomepagesRunTogetherAnonymouslyUnderOneBudget() {
        val client = PublicSites.client
        assertFalse(client.followRedirects)
        assertFalse(client.followSslRedirects)
        assertFalse(client.retryOnConnectionFailure)
        assertEquals(TimeUnit.SECONDS.toMillis(OutageAlarm.PROBE_TIMEOUT_SEC), client.callTimeoutMillis.toLong())
        val started = CountDownLatch(2)
        val results = check { request ->
            started.countDown()
            assertTrue(started.await(OutageAlarm.PROBE_TIMEOUT_SEC, TimeUnit.SECONDS))
            assertEquals("GET", request.method)
            assertTrue(request.cacheControl.noCache && request.cacheControl.noStore)
            assertTrue(request.headers.names().all { it == "Accept" || it == "Cache-Control" })
            when (request.url.toString()) {
                "https://seeyousunday.com/" -> request.answer(200, page("Browse churches | See You Sunday"))
                "https://93d7829b261395b2.summitflow.dev/" -> request.answer(200, page("SummitFlow Backups"))
                else -> error("unexpected destination")
            }
        }
        assertEquals(listOf("site:seeyousunday", "site:93d7829b261395b2"), results.map { it.id })
        assertEquals(listOf("seeyousunday.com", "SummitFlow Backups"), results.map { it.title })
        assertTrue(results.all { PublicSites.supports(it.id) && it.state == "ok" && it.checkedAt > 0 && (it.elapsedMs ?: -1) >= 0 })
        assertFalse(PublicSites.supports("site:aico"))
        assertFalse(PublicSites.supports("https://seeyousunday.com/"))
    }

    @Test fun anErrorOrAMissingHomepageIsAFailureEvenOnHttp200() {
        for (status in listOf(404, 410, 500, 503)) {
            val rows = check { it.answer(status) }
            assertTrue(rows.all { it.state == "failed" && "HTTP $status" in it.detail })
        }
        val rows = check { it.answer(200, page("Domain is parked") + "<script>SeeYouSunday</script>") }
        assertTrue(rows.all { it.state == "failed" && "HTTP 200" in it.detail })
        val blank = check { it.answer(200, page("SeeYouSunday & SummitFlow Backups").replace("Welcome", "")) }
        assertTrue(blank.all { it.state == "failed" })
    }

    @Test fun redirectsSignInChallengesAndCaptiveNetworksDoNotRaiseOutages() {
        for (status in listOf(302, 401, 403, 407, 429, 511)) {
            val rows = check { it.answer(status).newBuilder().header("Location", "https://login.example/").build() }
            assertTrue(rows.all { it.state == "unknown" })
        }
        for (name in listOf("Sign in · SeeYouSunday", "Captive portal", "Just a moment…")) {
            assertTrue(check { it.answer(200, page(name)) }.all { it.state == "unknown" })
        }
        val portal = check { it.answer(200, page("Hotel Wi-Fi").replace("Welcome", "Sign in to connect")) }
        assertTrue(portal.all { it.state == "unknown" })
        val challenge = check { it.answer(503).newBuilder().header("cf-mitigated", "challenge").build() }
        assertTrue(challenge.all { it.state == "unknown" })
    }

    @Test fun dnsFailureIsIsolatedAndPrivateDiagnosticsStayOutOfResults() {
        val rows = check {
            if (it.url.host == "seeyousunday.com") throw UnknownHostException("private diagnostics")
            it.answer(200, page("SummitFlow Backups"))
        }
        assertEquals(listOf("unknown", "ok"), rows.map { it.state })
        assertNull(rows.first().elapsedMs)
        assertFalse(rows.first().detail.contains("private"))
    }

    @Test fun aWorkerExceptionDoesNotDiscardOtherSites() {
        val rows = check {
            if (it.url.host != "seeyousunday.com") throw IllegalStateException("internal details")
            it.answer(200, page("SeeYouSunday"))
        }
        assertEquals(listOf("ok", "unknown"), rows.map { it.state })
        assertFalse(rows.last().detail.contains("internal details"))
    }

    private class Waiting : Call.Factory {
        val started = CountDownLatch(1)
        val cancelled = CountDownLatch(1)

        override fun newCall(request: Request): Call = object : Call by PublicSites.client.newCall(request) {
            override fun execute(): Response {
                started.countDown()
                cancelled.await(OutageAlarm.PROBE_TIMEOUT_SEC, TimeUnit.SECONDS)
                throw InterruptedIOException()
            }

            override fun cancel() { cancelled.countDown() }
        }
    }

    @Test fun anExpiredBudgetCancelsTheHttpCall() {
        val http = Waiting()
        val rows = PublicSites.check(http, setOf("site:seeyousunday"), timeoutMs = 50)
        assertEquals("unknown", rows.single().state)
        assertEquals(0L, http.cancelled.count)
    }

    @Test fun interruptingTheRoundCancelsTheHttpCallAndRestoresTheInterrupt() {
        val http = Waiting()
        val task = FutureTask {
            val row = PublicSites.check(http, setOf("site:seeyousunday")).single()
            row.state to Thread.currentThread().isInterrupted
        }
        val worker = Thread(task).apply { start() }
        assertTrue(http.started.await(OutageAlarm.PROBE_TIMEOUT_SEC, TimeUnit.SECONDS))
        worker.interrupt()
        assertEquals("unknown" to true, task.get(OutageAlarm.PROBE_TIMEOUT_SEC, TimeUnit.SECONDS))
        assertEquals(0L, http.cancelled.count)
    }

    @Test fun thePhoneDoesNotSearchBeyondTheBoundedPageSample() {
        val prefix = " ".repeat(PublicSiteConfig.SAMPLE_BYTES.toInt() * 2)
        val rows = check { it.answer(200, prefix + page("SeeYouSunday & SummitFlow Backups")) }
        assertTrue(rows.all { it.state == "unknown" })
    }
}
