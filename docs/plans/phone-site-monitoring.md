# Website and service monitoring

Let the owner check SeeYouSunday and SummitFlow from a paired phone, see what each check actually covers and decide which sites warrant an alert. Run regular checks at home, with selected public checks available from the phone. Use the signed app feed and actions so there is no separate phone polling loop, account, or public status dashboard.

Use existing checks and settings. Distinguish an observed outage from a stopped or out-of-date check. A successful login gate check can confirm the sign-in page, not the app behind it. Alert on changes, including recovery, and honor the owner's notification choices and quiet channels.

Verify the signed feed, switches, repeat results and offline handling, plus the layout on the Pixel. Exercise the phone approval route after updating the installed app. Leave the owner’s alert preferences unchanged during testing.

## How to use it

Open Monitoring on a paired phone. Each Alerts switch applies to all paired phones. The same choices appear under Settings → Notifications on the web. Refresh reads the latest results from Aico. Checks keep running when alerts are off.

SeeYouSunday uses its existing launch check. The SummitFlow job checks the public backups homepage and the Cloudflare sign-in pages every five minutes. A working homepage says nothing about the latest backup. Sign-in checks stop before login. A shared connection problem produces one warning across the affected sites. A paused or overdue check leaves the site's health uncertain.

Run `aico backups cloudflare sites` for a read-only check. The scheduled job reports to Status. To change coverage, use the existing Cloudflare host inventory and the labels in `packages/shared/data/site-checks.json`.

## Disconnected phones

Use the same home checks regardless of a phone’s connection. On Android, distinguish cached results from live ones. Skip the local outage alarm when internet access is unverified, the network changes mid-check or airplane mode is on. Break a partial failure streak on disconnect. Preserve a confirmed incident until verified recovery. Exercise reconnects, including delayed messages, without sending the owner test warnings.

## When both home systems are off

Tap **Check from phone** to test the SeeYouSunday and SummitFlow Backups public homepages directly. Response time measures how long this phone waited for the response headers. It varies with the phone's connection. The check reads the opening HTML and skips images, scripts, sign-in and form submissions.

For built-in checks, turn on Alerts for each public site you want the phone to check automatically while Aico is unreachable. The phone remembers those choices. It uses the existing home check, normally about every 15 minutes, subject to Android scheduling. It skips automatic requests in airplane mode and on unverified connections. Two consecutive explicit failures on one connection can trigger a quiet warning. An inconclusive connection or sign-in screen cannot. The phone hands monitoring back when Aico answers.

The private SummitFlow sign-in checks normally run on either home system. SeeYouSunday’s full launch check, including server logs, requires the workstation. The phone cannot check private services, logs or backups independently.

## Configurable monitors

On the web, open **Status → Monitoring**. On Android, open **Monitoring → My monitors**. Choose **Add monitor** for a website, TCP port or TLS certificate. Enter one URL, hostname or IP. For websites, use the final address after redirects. Checks use no credentials, fragments or query strings. For private network addresses, select **Private network**. These and plain HTTP are home-only.

**Home interval** defaults to five minutes. One home computer takes the scheduled round. **Phone fallback** defaults to 30 minutes for eligible addresses. Set it to Off to skip automatic checks from the phone. Each paired phone can check independently while it cannot reach home. Battery Saver doubles the interval. The schedule is approximate, subject to network and Android availability. Alert delivery is a separate choice, off by default. The phone does not page you just because its own connection is slow.

In **Advanced settings**, assign an optional project label, choose how many consecutive failures warrant a warning and whether to report recovery. Set a home response limit in milliseconds or a certificate warning in days. Zero disables either warning. An optional website text check looks for an exact match in the first 64 KiB. A confirmed outage can still alert during a certificate or performance warning.

History shows 24 hours or seven days of home results and incidents. Each bar shows peak response time and the worst observation in its time window. Uptime is the percentage of confirmed scheduled checks that passed or returned with a warning. A skipped or inconclusive round does not count. Manual home checks appear on the graph and leave the schedule and uptime alone. Phone-only observations stay on that device. Changing the address, check type, network or port starts a new history. Add a separate monitor to keep the old one.
