package dev.summitflow.nightshift.net

/** Public homepages only. The phone never uses a URL from a feed, a notification or a redirect. */
internal object PublicSiteConfig {
    data class Page(val host: String, val title: String, val brand: String) {
        // Matches the monitor IDs from Aico's Status feed.
        val id = "site:${host.substringBefore('.')}"
    }

    val pages = listOf(
        Page("seeyousunday.com", "seeyousunday.com", "SeeYouSunday"),
        Page("93d7829b261395b2.summitflow.dev", "SummitFlow Backups", "SummitFlow Backups"),
    )

    const val SAMPLE_BYTES = 8192L
    val interstitials = listOf(
        "sign in", "log in", "login", "captive portal", "network access", "connect to wi-fi",
        "just a moment", "cloudflare access", "verify you are human", "attention required",
    )
}
