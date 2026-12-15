# Website monitoring on the phone

Let the owner check SeeYouSunday and SummitFlow from a paired phone, see what each check actually covers and decide which sites warrant an alert. Keep the checks at home. Use the signed app feed and actions so there is no separate phone polling loop, account, or public status dashboard.

Use existing checks and settings. Distinguish an observed outage from a stopped or out-of-date check. A successful login gate check can confirm the sign-in page, not the app behind it. Alert on changes, including recovery, and honor the owner's notification choices and quiet channels.

Verify the signed feed, switches, repeat results and offline handling, plus the layout on the Pixel. Exercise the phone approval route after updating the installed app. Leave the owner’s alert preferences unchanged during testing.

## How to use it

Open Monitoring on a paired phone. Each Alerts switch applies to all paired phones. The same choices appear under Settings → Notifications on the web. Refresh reads the latest results from Aico. Checks keep running when alerts are off.

SeeYouSunday uses its existing launch check. The SummitFlow job checks the public backups homepage and the Cloudflare sign-in pages every five minutes. A working homepage says nothing about the latest backup. Sign-in checks stop before login. A shared connection problem produces one warning across the affected sites. A paused or overdue check leaves the site's health uncertain.

Run `aico backups cloudflare sites` for a read-only check. The scheduled job reports to Status. To change coverage, use the existing Cloudflare host inventory and the labels in `packages/shared/data/site-checks.json`.

## Disconnected phones

Use the same home checks regardless of a phone’s connection. On Android, distinguish cached results from live ones. Skip the local outage alarm when internet access is unverified, the network changes mid-check or airplane mode is on. Break a partial failure streak on disconnect. Preserve a confirmed incident until verified recovery. Exercise reconnects, including delayed messages, without sending the owner test warnings.

## When both home systems are off

Let the owner check the two public websites from a paired phone. Keep phone results separate from checks done at home. Use the existing outage alarm for automatic checks while home is unreachable, with no new recurring wakeup. Use the last synced per-site choices. Never send account credentials, sign into a site, or submit a form. Review network cost, wakeups and performance with Gemini.
