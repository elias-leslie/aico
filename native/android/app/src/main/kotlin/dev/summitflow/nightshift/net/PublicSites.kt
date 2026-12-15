package dev.summitflow.nightshift.net

import dev.summitflow.nightshift.alarm.OutageAlarm
import dev.summitflow.nightshift.model.PhoneCheck
import dev.summitflow.nightshift.net.PublicSiteConfig.Page
import java.util.concurrent.Callable
import java.util.concurrent.CancellationException
import java.util.concurrent.ExecutionException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import okhttp3.CacheControl
import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response

/** Independent of the paired API. Neither credentials nor a session cookie go to these sites. */
object PublicSites {
    internal val client = OkHttpClient.Builder()
        .followRedirects(false).followSslRedirects(false)
        .retryOnConnectionFailure(false)
        .callTimeout(OutageAlarm.PROBE_TIMEOUT_SEC, TimeUnit.SECONDS).build()
    // Manual refreshes can reuse connections. Nothing should hold a socket
    // between alarm rounds, or evict connections from a simultaneous manual check.
    private val background = client.newBuilder()
        .connectionPool(ConnectionPool(0, OutageAlarm.PROBE_TIMEOUT_SEC, TimeUnit.SECONDS)).build()
    private val fresh = CacheControl.Builder().noCache().noStore().build()
    private val titleTag = Regex("""<title\b[^>]*>([^<]*)</title\s*>""", RegexOption.IGNORE_CASE)
    private val bodyTag = Regex("""<body\b[^>]*>""", RegexOption.IGNORE_CASE)

    fun supports(id: String): Boolean = PublicSiteConfig.pages.any { it.id == id }

    fun check(): List<PhoneCheck> = check(client)
    fun check(enabled: Set<String>): List<PhoneCheck> = check(background, enabled)

    // Bound the whole round, including DNS and body reads, to one alarm probe budget.
    internal fun check(
        http: Call.Factory,
        enabled: Set<String>? = null,
        timeoutMs: Long = TimeUnit.SECONDS.toMillis(OutageAlarm.PROBE_TIMEOUT_SEC),
    ): List<PhoneCheck> {
        val pages = PublicSiteConfig.pages.filter { enabled == null || it.id in enabled }
        if (pages.isEmpty()) return emptyList()
        val calls = pages.map { page ->
            val request = Request.Builder().url("https://${page.host}/").cacheControl(fresh)
                .header("Accept", "text/html").build()
            http.newCall(request)
        }
        val pool = Executors.newFixedThreadPool(calls.size)
        return try {
            val tasks = calls.mapIndexed { index, call -> Callable { probe(pages[index], call) } }
            pool.invokeAll(tasks, timeoutMs, TimeUnit.MILLISECONDS).mapIndexed { index, result ->
                try {
                    result.get()
                } catch (_: CancellationException) {
                    // invokeAll interrupts the worker, but socket reads need explicit cancellation.
                    calls[index].cancel()
                    pages[index].unconfirmed()
                } catch (_: ExecutionException) {
                    pages[index].unconfirmed()
                }
            }
        } catch (_: InterruptedException) {
            calls.forEach { it.cancel() }
            Thread.currentThread().interrupt()
            pages.map { it.unconfirmed() }
        } finally {
            pool.shutdownNow()
        }
    }

    private fun Page.unconfirmed() = PhoneCheck(
        id, title, System.currentTimeMillis() / 1000, "unknown", null, "No confirmed response from this phone.",
    )

    private fun probe(page: Page, call: Call): PhoneCheck {
        val start = System.nanoTime()
        return call.execute().use { response ->
            // Response time ends at the headers. Never fetch images, scripts or styles.
            val elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
            val (state, detail) = classify(page, response)
            PhoneCheck(page.id, page.title, System.currentTimeMillis() / 1000, state, elapsedMs, detail)
        }
    }

    private fun classify(page: Page, response: Response): Pair<String, String> {
        val code = response.code
        val uncertain = "unknown" to "Couldn’t confirm the public homepage (HTTP $code)."
        if (code == 511 || response.header("cf-mitigated") == "challenge") return uncertain
        if (code in 500..599 || code == 404 || code == 410 || code == 204 || code == 205)
            return "failed" to "The homepage returned HTTP $code."
        if (code != 200) return uncertain

        // Check the site's identity rather than launch copy or a form that may change.
        val sample = response.peekBody(PublicSiteConfig.SAMPLE_BYTES + 1).bytes()
        val html = sample.toString(Charsets.UTF_8)
        val title = titleTag.find(html)?.groupValues?.get(1).orEmpty()
        val expected = title.filter(Char::isLetterOrDigit).contains(page.brand.filter(Char::isLetterOrDigit), ignoreCase = true)
        // The real homepage can contain a sign-in link. On an unrecognized
        // page also check the body for a login or captive portal prompt.
        val prompt = if (expected) title else html
        if (PublicSiteConfig.interstitials.any { prompt.contains(it, ignoreCase = true) })
            return "unknown" to "A sign-in or verification page may have interrupted the check."
        val body = bodyTag.find(html)?.let { html.substring(it.range.last + 1).trimStart() }.orEmpty()
        if (expected && body.isNotEmpty() && !body.startsWith("</body", ignoreCase = true))
            return "ok" to "The public homepage answered."
        if (sample.size > PublicSiteConfig.SAMPLE_BYTES && (title.isBlank() || expected)) return uncertain
        return "failed" to "The expected homepage was missing (HTTP 200)."
    }
}
