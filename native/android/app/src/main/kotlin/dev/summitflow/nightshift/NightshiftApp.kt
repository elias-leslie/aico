package dev.summitflow.nightshift

import android.app.Application
import dev.summitflow.nightshift.alarm.OutageAlarm
import dev.summitflow.nightshift.data.Store
import dev.summitflow.nightshift.net.Sync
import dev.summitflow.nightshift.push.Channels
import dev.summitflow.nightshift.push.Fcm
import dev.summitflow.nightshift.update.Updater

class NightshiftApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Channels.ensure(this)
        Updater.clearStaleNotice(this)
        val store = Store.get(this)
        val cfg = store.config() ?: return
        Fcm.init(this, cfg.fcm) // FirebaseInitProvider is removed; this is the only initialisation
        OutageAlarm.ensureScheduled(this)
        // A scheduled home check can cold-start the process. Only repair a missing
        // or unsent token here. Firebase also calls onNewToken when it rotates.
        if (cfg.fcmToken == null || cfg.tokenPending) Sync.enqueueAnnounce(this)
        else if (store.pendingAcks().isNotEmpty()) Sync.enqueue(this)
        Updater.schedule(this)
    }
}
