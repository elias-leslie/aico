package dev.summitflow.nightshift.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.provider.Settings

object PhoneConnection {
    fun online(ctx: Context): Boolean = validatedNetwork(ctx) != null

    fun usable(caps: NetworkCapabilities): Boolean =
        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) &&
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_SUSPENDED) &&
            !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_CAPTIVE_PORTAL)

    private fun validatedNetwork(ctx: Context): Long? {
        val manager = ctx.getSystemService(ConnectivityManager::class.java) ?: return null
        val network = manager.activeNetwork ?: return null
        val caps = manager.getNetworkCapabilities(network) ?: return null
        return if (usable(caps)) network.networkHandle else null
    }

    // The inbox can work on airplane Wi-Fi. Don't infer a home outage from it.
    fun alarmNetwork(ctx: Context): Long? {
        if (Settings.Global.getInt(ctx.contentResolver, Settings.Global.AIRPLANE_MODE_ON, 0) != 0) return null
        return validatedNetwork(ctx)
    }
}
