/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui

import android.accounts.Account
import android.content.Context
import androidx.annotation.VisibleForTesting
import androidx.appcompat.app.AlertDialog
import androidx.lifecycle.lifecycleScope
import androidx.preference.PreferenceFragmentCompat
import androidx.preference.SwitchPreferenceCompat
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.R
import io.silentsuite.sync.wake.CalendarWake
import io.silentsuite.sync.wake.CalendarWakeHttp
import io.silentsuite.sync.wake.CalendarWakeJob
import io.silentsuite.sync.wake.WakeDiscovery
import io.silentsuite.sync.wake.WakePhase
import io.silentsuite.sync.wake.WakeStatus
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The "Faster calendar updates" switch for the selected account. The saved record decides what it shows. */
internal class CalendarWakeSetting(
    private val fragment: PreferenceFragmentCompat,
    private val preference: SwitchPreferenceCompat,
    private val selected: () -> Pair<Account, String>?,
) {
    private val app: Context = fragment.requireContext().applicationContext
    /** Why the last tap could not turn it on. Not saved. */
    private var refusal: WakeStatus? = null
    private var offline = false
    private var asking = false

    @VisibleForTesting internal var dialog: AlertDialog? = null

    init {
        // Until the record is read. Never blocks turning off for longer than that.
        preference.isEnabled = false
        preference.isVisible = false
        preference.setOnPreferenceChangeListener { _, value ->
            if (value == true) ask() else turnOff()
            false
        }
    }

    /** While the screen is shown: follows the record, and looks for an answer the phone may have missed. */
    suspend fun watch() {
        selected()?.let { (_, creationId) ->
            val phase = withContext(Dispatchers.IO) { CalendarWake.store(app).get(creationId)?.phase }
            if (phase == WakePhase.ENROLLING) CalendarWakeJob.schedule(app)
        }
        CalendarWake.store(app).changes.collectLatest {
            var wait = render()
            while (wait != null) {
                delay(wait)
                wait = render()
            }
        }
    }

    fun dismiss() {
        dialog?.dismiss()
        dialog = null
    }

    private suspend fun render(): Long? {
        val (account, creationId) = selected() ?: return null
        val view = withContext(Dispatchers.IO) { CalendarWake.view(app, account, creationId) }
        if (!fragment.isAdded) return null
        if (view.on) {
            refusal = null
            offline = false
        }
        preference.isVisible = view.visible
        preference.isChecked = view.on
        preference.isEnabled = view.enabled && !asking
        preference.summary = if (offline) text(R.string.calendar_wake_offline) else when (refusal ?: view.status) {
            WakeStatus.OFF -> text(R.string.calendar_wake_off)
            WakeStatus.NOT_SAVED -> text(R.string.calendar_wake_not_saved)
            WakeStatus.SETTING_UP -> text(R.string.calendar_wake_setting_up)
            WakeStatus.ON -> text(R.string.calendar_wake_on)
            WakeStatus.PAUSED -> text(R.string.calendar_wake_paused)
            WakeStatus.INSTALL_PUSH_APP -> text(R.string.calendar_wake_install_ntfy)
            WakeStatus.WRONG_PUSH_SERVER -> fragment.getString(R.string.calendar_wake_wrong_server, host(view.origin))
            WakeStatus.NO_ANSWER -> text(R.string.calendar_wake_no_answer)
            WakeStatus.UNREACHABLE -> text(R.string.calendar_wake_unreachable)
            WakeStatus.NOT_AVAILABLE -> text(R.string.calendar_wake_not_available)
        }
        return view.recheckIn
    }

    private fun text(id: Int) = fragment.getString(id)
    private fun host(origin: String) = origin.removePrefix("https://")

    private fun turnOff() {
        val (_, creationId) = selected() ?: return
        // One small local write, on this thread so that leaving the screen cannot lose it. If it fails, the
        // switch stays on and says so.
        CalendarWake.turnOff(app, creationId)
        fragment.lifecycleScope.launch { render() }
    }

    private fun ask() {
        if (asking || dialog != null) return
        val (account, creationId) = selected() ?: return
        refusal = null
        offline = false
        asking = true
        preference.isEnabled = false
        fragment.lifecycleScope.launch {
            val found = withContext(Dispatchers.IO) {
                if (!CalendarWake.pushAppInstalled(app)) null
                else runCatching { CalendarWakeHttp.open(app, account, creationId) { it.discover() } }.getOrNull()
                    ?: WakeDiscovery.Failed
            }
            asking = false
            when (found) {
                null -> refusal = WakeStatus.INSTALL_PUSH_APP
                WakeDiscovery.Unavailable -> refusal = WakeStatus.NOT_AVAILABLE
                WakeDiscovery.Failed -> offline = true
                is WakeDiscovery.Supported -> if (fragment.view != null) consent(account, creationId, found.origin)
            }
            render()
        }
    }

    private fun consent(account: Account, creationId: String, origin: String) {
        dialog = MaterialAlertDialogBuilder(fragment.requireContext())
            .setTitle(R.string.settings_calendar_wake)
            .setMessage(fragment.getString(R.string.calendar_wake_consent, host(origin)))
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.calendar_wake_turn_on) { _, _ ->
                if (selected() == account to creationId) fragment.lifecycleScope.launch {
                    if (!withContext(Dispatchers.IO) { CalendarWake.turnOn(app, account, creationId, origin) })
                        refusal = WakeStatus.NOT_SAVED
                    render()
                }
            }
            .setOnDismissListener { dialog = null }
            .show()
    }
}
