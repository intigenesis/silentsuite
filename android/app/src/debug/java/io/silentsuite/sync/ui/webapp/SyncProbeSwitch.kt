/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.os.PersistableBundle
import android.provider.CalendarContract
import androidx.annotation.VisibleForTesting
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.syncadapter.syncConditionsAllow
import io.silentsuite.sync.ui.ExactAccountIdentity
import java.util.concurrent.TimeUnit

/**
 * Debug builds only: the background sync probe switch, off by default. QA turns it on with
 * `adb shell am broadcast -a io.silentsuite.sync.debug.SYNC_PROBE --ez enabled true -p <package>`.
 */
internal object SyncProbeSwitch {
    private const val PREFS = "sync_probe"
    private const val KEY_ENABLED = "enabled"
    private const val EXTRA_PERIOD = "period"
    const val JOB_ID = 0x5359_4e50 // "SYNP"

    /** The last delivery decision, read by tests only. */
    @VisibleForTesting @Volatile internal var lastDeliveryForTesting: SyncProbePolicy.Delivery? = null

    fun enabled(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false)

    fun set(context: Context, on: Boolean) {
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_ENABLED, on).apply()
        schedule(context)
        if (!on) EngineHost.forget(context)
    }

    /**
     * On: one periodic job on the account's calendar sync interval (at least the 15 minutes JobScheduler allows),
     * network required, like the existing sync schedule. Off, manual sync or no eligible account: no job.
     */
    fun schedule(context: Context) {
        val jobs = context.getSystemService(JobScheduler::class.java) ?: return
        val period = wantedPeriod(context, eligibleRow(context)) ?: return jobs.cancel(JOB_ID)
        jobs.schedule(JobInfo.Builder(JOB_ID, ComponentName(context, SyncProbeJobService::class.java))
            .setPeriodic(period)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            // Kept across a reboot, as the sync adapters' periodic syncs are.
            .setPersisted(true)
            .setExtras(PersistableBundle().apply { putLong(EXTRA_PERIOD, period) })
            .build())
    }

    /**
     * Rereads the row's schedule and network rules for a delivered job (see [SyncProbePolicy.delivery]).
     * A job that no longer matches is replaced or cancelled here; replacing it stops this delivery,
     * which then does not run anyway.
     */
    fun delivery(context: Context, params: JobParameters): SyncProbePolicy.Delivery {
        val row = eligibleRow(context)
        val decision = SyncProbePolicy.delivery(wantedPeriod(context, row), params.extras.getLong(EXTRA_PERIOD)) {
            row != null && runCatching { syncConditionsAllow(context, AccountSettings(context, Account(row.name, row.type))) }.getOrDefault(false)
        }
        if (decision == SyncProbePolicy.Delivery.RESCHEDULE) schedule(context)
        lastDeliveryForTesting = decision
        return decision
    }

    private fun eligibleRow(context: Context) = if (enabled(context)) EngineHost.eligibleRows(context).singleOrNull() else null

    private fun wantedPeriod(context: Context, row: ExactAccountIdentity?): Long? {
        val seconds = row?.let {
            runCatching { AccountSettings(context, Account(it.name, it.type)).getSyncInterval(CalendarContract.AUTHORITY) }.getOrNull()
        }
        if (seconds == null || seconds <= 0) return null
        return maxOf(TimeUnit.SECONDS.toMillis(seconds), JobInfo.getMinPeriodMillis())
    }
}
