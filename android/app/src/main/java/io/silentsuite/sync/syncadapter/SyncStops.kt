package io.silentsuite.sync.syncadapter

import android.content.Context

/**
 * Counts syncs that were stopped before they finished, by Android (network lost, time used up) or by
 * pausing sync in the app. A stopped sync shows no error, so without this a phone that keeps stopping
 * them looks healthy in the debug info. Holds a count and a time per type, nothing about the account.
 */
internal object SyncStops {
    data class Stops(val count: Int, val lastAt: Long)

    private fun preferences(context: Context) =
        context.applicationContext.getSharedPreferences("sync_stops", Context.MODE_PRIVATE)

    @Synchronized
    fun record(context: Context, service: SyncStatusStore.Service) {
        val preferences = preferences(context)
        preferences.edit()
            .putInt("${service.name}.count", preferences.getInt("${service.name}.count", 0) + 1)
            .putLong("${service.name}.last", System.currentTimeMillis())
            .apply()
    }

    fun read(context: Context, service: SyncStatusStore.Service): Stops? {
        val preferences = preferences(context)
        val count = preferences.getInt("${service.name}.count", 0)
        return if (count > 0) Stops(count, preferences.getLong("${service.name}.last", 0)) else null
    }
}
