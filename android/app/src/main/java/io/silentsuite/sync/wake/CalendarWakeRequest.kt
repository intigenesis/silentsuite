/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import android.accounts.Account
import android.content.Context
import android.os.Bundle
import android.provider.CalendarContract
import io.silentsuite.sync.syncadapter.CollectionListRefresh
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.dispatchSync
import io.silentsuite.sync.syncadapter.putSyncMainIdentity
import io.silentsuite.sync.syncadapter.syncMainIdentity
import io.silentsuite.sync.ui.setup.AccountCreationRegistry

internal const val EXTRA_CALENDAR_WAKE = "io.silentsuite.sync.CALENDAR_WAKE"

/** Lock order everywhere: sync policy, account row, wake store. */
internal object CalendarWakeRequest {
    /**
     * Asks Android for one automatic calendar sync. No manual, expedited, override or refresh flag and no
     * request ID, so Android's own limits apply. Wakes before a sync starts are identical and Android merges
     * them; those during one differ from it by [WakeRecord.followUp] and merge into one more.
     */
    fun submit(context: Context, account: Account, creationId: String): Boolean {
        val policy = SystemSyncPolicy(context)
        return policy.whileScheduling {
            synchronized(AccountCreationRegistry.ROW_LOCK) {
                val record = admitted(context, account, creationId) ?: return@synchronized false
                val extras = Bundle().apply { putBoolean(EXTRA_CALENDAR_WAKE, record.followUp) }
                putSyncMainIdentity(extras, SyncStatusStore(context).identity(account, creationId))
                // A sync within seconds of another one reuses its list of collections, which may be older than
                // the change behind this wake. The calendar would then look unchanged and be skipped.
                CollectionListRefresh.forgetRecentListing(account.name, creationId)
                policy.dispatch(account, CalendarContract.AUTHORITY, extras, userInitiated = false) {
                    dispatchSync(account, CalendarContract.AUTHORITY, extras)
                }
            }
        }
    }

    /**
     * Checked again when Android starts the adapter, which can be much later. It covers accounts without
     * saved sync modes too, for which the policy has no setting to check. From here on a new wake asks for
     * another sync, because this one may already be past the change.
     */
    fun admits(context: Context, account: Account, creationId: String?, authority: String, extras: Bundle): Boolean {
        if (creationId == null || authority != CalendarContract.AUTHORITY ||
            syncMainIdentity(extras) != SyncStatusStore(context).identity(account, creationId) ||
            admitted(context, account, creationId) == null) return false
        CalendarWake.store(context).syncStarted(creationId, extras.getBoolean(EXTRA_CALENDAR_WAKE))
        return true
    }

    private fun admitted(context: Context, account: Account, creationId: String): WakeRecord? =
        CalendarWake.store(context).get(creationId)?.takeIf {
            it.phase == WakePhase.ACTIVE && it.account.name == account.name && it.account.type == account.type &&
                CalendarWake.allows(context, account, creationId)
        }
}
