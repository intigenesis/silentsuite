/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.ui.setup.ConnectivityPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.PostLoginSetupMigration
import io.silentsuite.sync.ui.setup.PostLoginSetupState

internal object WebHome {
    @Volatile
    internal var settingsChannelSupportedForTesting: Boolean? = null
        set(value) {
            check(BuildConfig.DEBUG)
            field = value
        }

    @Volatile
    internal var webViewMissingForTesting: Boolean? = null
        set(value) {
            check(BuildConfig.DEBUG)
            field = value
        }

    /** Why web home cannot run for a row that chose it. Shown by [WebRecoveryActivity]. */
    enum class RecoveryReason { BUNDLE, WEBVIEW_MISSING, WEBVIEW_OUTDATED, RENDERER_CRASHED, START_FAILED }

    fun choice(context: Context, row: ExactAccountIdentity): Boolean? =
        runCatching { AccountSettings.webHomeChoice(AccountManager.get(context), account(row), row.creationId) }.getOrNull()

    fun eligible(row: ExactAccountIdentity): Boolean = runCatching {
        WebCalendar.get().availability(row) == WebCalendar.Availability.AVAILABLE &&
            (settingsChannelSupportedForTesting ?: WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER))
    }.getOrDefault(false)

    fun setChoice(context: Context, row: ExactAccountIdentity, enabled: Boolean): Boolean = runCatching {
        val calendar = WebCalendar.get()
        if (!calendar.current(row)) return@runCatching false
        // Kept data must be reviewed through the existing explicit recovery action.
        if (enabled && (!eligible(row) || (calendar.enabledProfile(row) == null && !calendar.enable(row))))
            return@runCatching false
        AccountSettings.writeWebHomeChoice(AccountManager.get(context), account(row), row.creationId, enabled).also {
            if (it && !enabled) calendar.ownProfile(row)?.let { profile ->
                ReminderDelivery.disable(context, ReminderDelivery.Owner(row, profile.name))
            }
        }
    }.getOrDefault(false)

    fun canOpen(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
        val manager = AccountManager.get(context)
        App.postLoginBootstrapSucceeded &&
            AccountSettings.setupState(manager, account(row), PostLoginSetupMigration.isBootstrapped(context)) ==
                PostLoginSetupState.COMPLETE &&
            choice(context, row) == true && eligible(row) && WebCalendar.get().enabledProfile(row) != null
    }.getOrDefault(false)

    /**
     * The row chose web home and finished setup, independent of whether this device can run it.
     * Uses the stored consent only, so it never constructs a WebView. A row whose profile is kept
     * or waiting for a choice is not opted in here and keeps its existing routing.
     */
    fun optedIn(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
        val manager = AccountManager.get(context)
        App.postLoginBootstrapSucceeded &&
            AccountSettings.setupState(manager, account(row), PostLoginSetupMigration.isBootstrapped(context)) ==
                PostLoginSetupState.COMPLETE &&
            choice(context, row) == true && WebCalendar.get().current(row) &&
            WebCalendar.get().reminderProfile(row) != null
    }.getOrDefault(false)

    /**
     * A device problem that keeps an opted-in row out of web home, or null. Null also covers
     * every case that is not a device problem (choice off, setup, stale row, kept data, the
     * build switch, accounts on another server): those keep the routing they had before.
     */
    fun recoveryReason(context: Context, row: ExactAccountIdentity): RecoveryReason? =
        if (optedIn(context, row)) capabilityFailure(context, row) else null

    /** The device problem, if any, regardless of the row's choice. */
    fun capabilityFailure(context: Context, row: ExactAccountIdentity): RecoveryReason? =
        when (runCatching { WebCalendar.get().availability(row) }.getOrDefault(WebCalendar.Availability.UNAVAILABLE)) {
            WebCalendar.Availability.MISSING_BUNDLE -> RecoveryReason.BUNDLE
            WebCalendar.Availability.UNSUPPORTED_WEBVIEW -> webViewFailure(context)
            WebCalendar.Availability.AVAILABLE -> if (runCatching {
                    settingsChannelSupportedForTesting ?: WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
                }.getOrDefault(false)) null else webViewFailure(context)
            else -> null
        }

    private fun webViewFailure(context: Context): RecoveryReason {
        val missing = webViewMissingForTesting
            ?: runCatching { WebViewCompat.getCurrentWebViewPackage(context) == null }.getOrDefault(true)
        return if (missing) RecoveryReason.WEBVIEW_MISSING else RecoveryReason.WEBVIEW_OUTDATED
    }

    /**
     * A new row that chose web home and has not stored its sync modes yet. While this holds, setup
     * must not configure Android, whatever the WebView can do. Null when it cannot be read.
     */
    fun setupPending(context: Context, row: ExactAccountIdentity): Boolean? = runCatching {
        val manager = AccountManager.get(context)
        WebCalendar.get().current(row) &&
            AccountSettings.setupState(manager, account(row), PostLoginSetupMigration.isBootstrapped(context)) ==
                PostLoginSetupState.ACCOUNT_CREATED &&
            choice(context, row) == true && !SystemSyncPolicy(context).hasManagedModes(account(row))
    }.getOrNull()

    /** Whether the bundled setup page can run for this row now. */
    fun canOpenSetup(row: ExactAccountIdentity): Boolean = runCatching {
        App.postLoginBootstrapSucceeded && eligible(row) && WebCalendar.get().enabledProfile(row) != null
    }.getOrDefault(false)

    fun open(context: Context, row: ExactAccountIdentity, launcher: Boolean = false): Boolean {
        val calendar = WebCalendar.get()
        calendar.repairShared(row)
        if (canOpen(context, row)) return calendar.open(context, row, home = true)
        // Try only an already consented profile. Never enable a profile or copy a native session.
        return launcher && canUpgrade(context, row) &&
            runCatching { ConnectivityPolicy.isConnected(context) }.getOrDefault(false) &&
            calendar.open(context, row, upgrade = true)
    }

    fun canUpgrade(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
        val manager = AccountManager.get(context)
        App.postLoginBootstrapSucceeded && AccountSettings.hasNoHomeChoice(manager, account(row)) &&
            AccountSettings.setupState(manager, account(row), PostLoginSetupMigration.isBootstrapped(context)) ==
                PostLoginSetupState.COMPLETE &&
            WebCalendar.get().enabledProfile(row)?.state == WebCalendarProfileState.ACTIVE && eligible(row)
    }.getOrDefault(false)

    fun finishUpgrade(context: Context, row: ExactAccountIdentity): Boolean =
        synchronized(io.silentsuite.sync.ui.setup.AccountCreationRegistry.ROW_LOCK) {
            canUpgrade(context, row) && runCatching {
                AccountSettings.writeWebHomeChoice(AccountManager.get(context), account(row), row.creationId, true)
            }.getOrDefault(false)
        }

    private fun account(row: ExactAccountIdentity) = Account(row.name, row.type)
}
