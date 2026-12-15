package dev.summitflow.nightshift.net

import dev.summitflow.nightshift.alarm.OutageAlarm
import dev.summitflow.nightshift.model.Monitor
import dev.summitflow.nightshift.model.PhoneCheck
import java.net.ConnectException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.UnknownHostException
import java.security.cert.CertificateException
import java.security.cert.CertPathValidatorException
import java.security.cert.X509Certificate
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory
import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request

/** The paired API client never touches user targets. Pin the connection to the checked resolution. */
internal class MonitorProbe(private val target: Monitor) {
    @Volatile private var call: Call? = null
    @Volatile private var socket: Socket? = null
    @Volatile private var cancelled = false
    @Volatile private var started = false
    private var start = 0L
    private fun elapsed() = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start)
    private fun result(state: String, detail: String, ms: Long? = null, days: Long? = null) =
        PhoneCheck(target.id, target.title, System.currentTimeMillis() / 1000, state, ms, detail, days)
    private fun unknown() = result("unknown", "No confirmed response from this phone.")

    private fun cancel() {
        cancelled = true
        call?.cancel()
        runCatching { socket?.close() }
    }

    internal fun measure(resolve: Dns = Dns.SYSTEM): PhoneCheck {
        started = true
        val url = address(target) ?: return unknown()
        start = System.nanoTime()
        val addresses = resolve.lookup(url.host)
        if (cancelled || addresses.isEmpty() || !addresses.all(::publicAddress)) return unknown()
        val routes = routes(addresses)
        var failure = unknown()
        for ((i, address) in routes.withIndex()) {
            val budget = (timeoutMs - elapsed()).toInt() / (routes.size - i)
            if (budget <= 0 || cancelled) return unknown()
            try {
                return if (target.kind == "web") web(url, address, budget) else service(url, address, budget)
            } catch (e: java.io.IOException) {
                failure = connectionFailure(e)
            }
        }
        return failure
    }

    /** A phone losing service, being blocked by a hotspot, or timing out is inconclusive. */
    internal fun connectionFailure(error: java.io.IOException): PhoneCheck {
        val chain = generateSequence<Throwable>(error) { it.cause }
        return when {
            chain.any { it is CertificateException || it is CertPathValidatorException || it is SSLPeerUnverifiedException } ->
                result("failed", "TLS certificate verification failed.")
            chain.any { it is ConnectException && it.message.orEmpty().contains("refused", true) } ->
                result("failed", "The service refused the connection.")
            else -> unknown()
        }
    }

    private fun service(url: HttpUrl, address: InetAddress, budget: Int): PhoneCheck {
        Socket(Proxy.NO_PROXY).use { s ->
            socket = s
            if (cancelled) return unknown()
            s.soTimeout = budget
            s.connect(InetSocketAddress(address, url.port), budget)
            if (target.kind == "tcp") return passed(elapsed(), null, "Port accepted a connection.")
            val tls = (SSLSocketFactory.getDefault() as SSLSocketFactory)
                .createSocket(s, url.host, url.port, true) as SSLSocket
            tls.use {
                tls.sslParameters = tls.sslParameters.apply { endpointIdentificationAlgorithm = "HTTPS" }
                tls.startHandshake()
                return passed(elapsed(), tls.session.peerCertificates.firstOrNull() as? X509Certificate, "TLS certificate verified.")
            }
        }
    }

    private fun web(url: HttpUrl, address: InetAddress, budget: Int): PhoneCheck {
        val pinned = http.newBuilder().callTimeout(budget.toLong(), TimeUnit.MILLISECONDS).dns(object : Dns {
            override fun lookup(hostname: String): List<InetAddress> =
                if (hostname == url.host) listOf(address) else throw UnknownHostException()
        }).build()
        val request = Request.Builder().url(url).header("Accept-Encoding", "identity").build()
        val task = pinned.newCall(request)
        call = task
        if (cancelled) return unknown()
        return task.execute().use { response ->
            val ms = elapsed()
            val code = response.code
            if (uncertainHttp(code) || response.header("cf-mitigated") == "challenge")
                return unknown()
            if (!response.isSuccessful) return result("failed", "HTTP $code", ms)
            if (target.contains.isNotEmpty()) {
                if (response.header("Content-Encoding")?.equals("identity", ignoreCase = true) == false) return unknown()
                val body = response.peekBody(PublicSiteConfig.CONTENT_BYTES).bytes().toString(Charsets.UTF_8)
                if (target.contains !in body) {
                    if (PublicSiteConfig.interstitials.any { body.contains(it, ignoreCase = true) }) return unknown()
                    return result("failed", "Expected text missing from the first 64 KiB.", ms)
                }
            }
            passed(ms, response.handshake?.peerCertificates?.firstOrNull() as? X509Certificate, "HTTP $code")
        }
    }

    internal fun passed(ms: Long, cert: X509Certificate?, detail: String): PhoneCheck {
        val days = cert?.let { TimeUnit.MILLISECONDS.toDays(it.notAfter.time - System.currentTimeMillis()) }
        return when {
            days != null && target.certDays > 0 && days <= target.certDays ->
                result("warn", "Certificate expires in $days days.", ms, days)
            // Radio wake and mobile network delays affect this reading. Only home alerts on slowness.
            else -> result("ok", detail, ms, days)
        }
    }

    companion object {
        private val timeoutMs = TimeUnit.SECONDS.toMillis(OutageAlarm.PROBE_TIMEOUT_SEC).toInt()
        private val http = PublicSites.client.newBuilder()
            .proxy(Proxy.NO_PROXY).connectionPool(ConnectionPool(0, 1, TimeUnit.SECONDS)).build()

        internal fun uncertainHttp(code: Int) = code in 300..399 || code == 511 || code == 407

        /** Try both address families under one deadline, using only the validated resolution. */
        internal fun routes(addresses: List<InetAddress>): List<InetAddress> {
            val first = addresses.first()
            val other = addresses.firstOrNull { it.address.size != first.address.size }
            return (listOfNotNull(first, other) + addresses).distinct().take(PublicSiteConfig.ADDRESS_LIMIT)
        }

        /** In particular never contact the local network, metadata services or IPv4 transition addresses. */
        internal fun publicAddress(ip: InetAddress): Boolean {
            if (ip.isAnyLocalAddress || ip.isLoopbackAddress || ip.isLinkLocalAddress ||
                ip.isSiteLocalAddress || ip.isMulticastAddress) return false
            val (a, b, c, d) = ip.address.map { it.toInt() and 255 }
            if (ip.address.size == 16) return a in 0x20..0x3f &&
                !(a == 0x20 && (b == 2 || b == 1 && (c <= 1 || c == 0x0d && d == 0xb8))) &&
                !(a == 0x3f && (b == 0xfe || b == 0xff && c < 16))
            return a in 1..223 && !(a == 168 && b == 63 && c == 129 && d == 16) && !(a == 100 && b in 64..127) &&
                !(a == 192 && (b == 0 && c in listOf(0, 2) || b == 88 && c == 99)) &&
                !(a == 198 && (b in 18..19 || b == 51 && c == 100)) && !(a == 203 && b == 0 && c == 113)
        }

        internal fun address(m: Monitor): HttpUrl? {
            if (m.homeOnly || m.target.any { it.isWhitespace() || it in "@?#\\%" && m.kind != "web" }) return null
            val raw = if (m.kind == "web") {
                if ("://" !in m.target) "https://${m.target}" else m.target
            } else {
                val host = m.target.removeSurrounding("[", "]")
                if (host.contains('/') || m.port == null || m.port !in 1..65535 || m.kind !in Monitor.kinds) return null
                "https://${if (':' in host) "[$host]" else host}:${m.port}/"
            }
            val url = raw.toHttpUrlOrNull() ?: return null
            if (!url.isHttps || url.username.isNotEmpty() || url.password.isNotEmpty() ||
                url.query != null || url.fragment != null || '\\' in raw) return null
            return url.takeIf { '.' in it.host || ':' in it.host }
        }

        /** Bound concurrency, response reads, and the whole batch. A stalled network is inconclusive. */
        fun check(targets: List<Monitor>): List<PhoneCheck> {
            if (targets.isEmpty()) return emptyList()
            val probes = targets.map(::MonitorProbe)
            val pool = Executors.newFixedThreadPool(minOf(probes.size, PublicSiteConfig.PARALLEL_TARGETS))
            return try {
                val futures = pool.invokeAll(probes.map { Callable { it.measure() } }, timeoutMs.toLong(), TimeUnit.MILLISECONDS)
                futures.mapIndexedNotNull { i, future ->
                    if (future.isCancelled) probes[i].cancel()
                    // Unattempted work stays due and moves to the front of the next round.
                    if (!probes[i].started) null else runCatching { future.get() }.getOrElse { probes[i].unknown() }
                }
            } catch (_: InterruptedException) {
                probes.forEach { it.cancel() }
                Thread.currentThread().interrupt()
                emptyList()
            } finally {
                pool.shutdownNow()
            }
        }
    }
}
