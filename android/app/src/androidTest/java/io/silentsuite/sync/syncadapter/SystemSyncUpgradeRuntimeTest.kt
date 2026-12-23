/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import com.etebase.client.Client
import com.etebase.client.User
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Mode
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Result
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.AccountActivity
import io.silentsuite.sync.ui.ActiveAccountManager
import io.silentsuite.sync.ui.ChangeEncryptionPasswordActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.BaseConfigurationFinder.Configuration
import io.silentsuite.sync.ui.setup.CredentialReplacement
import io.silentsuite.sync.ui.webapp.WebAppActivity
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebCalendarProfileState
import io.silentsuite.sync.ui.webapp.WebHome
import io.silentsuite.sync.ui.webapp.WebHomeGateOverride
import io.silentsuite.sync.ui.webapp.offer
import io.silentsuite.sync.utils.NotificationUtils
import io.silentsuite.sync.widgets.WidgetSettings
import io.silentsuite.sync.wake.CalendarWake
import io.silentsuite.sync.wake.calendarWakeConnectorEnabled
import io.silentsuite.sync.wake.checkCalendarWakeAfterUpgrade
import okhttp3.OkHttpClient
import org.junit.Assert.*
import org.junit.Test

/** Separate process invocations in the registry process-boundary CI job. */
class SystemSyncUpgradeRuntimeTest {
    private val context = systemSyncFixtureContext()
    private val manager = AccountManager.get(context)
    private val account = systemSyncFixtureAccount()
    private val generation = SYSTEM_SYNC_FIXTURE_GENERATION
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val hosted = webHomeUpgradeFixtureAccount()
    private val hostedRow = ExactAccountIdentity(hosted.type, hosted.name, WEB_HOME_UPGRADE_GENERATION)
    private val policy = SystemSyncPolicy(context)
    private val prefs = context.getSharedPreferences("system_sync_upgrade_fixture", Context.MODE_PRIVATE)
    private val calendar get() = Uri.parse(requireNotNull(prefs.getString("calendar", null)))

    @Test fun upgradedRowPreservesExistingSwitchesAndCanPauseCalendar() {
        val diagnostics = CalendarUpgradeDiagnostics(account) { instrumentation.uiAutomation }
        val historySince = prefs.getLong(CALENDAR_UPGRADE_HISTORY_SINCE, 0)
        instrumentation.addResults(Bundle().apply {
            putString("calendarUpgradeCandidateEntry", diagnostics.summary(diagnostics.capture()))
        })
        assertTrue(account in manager.getAccountsByType(account.type))
        assertNull(manager.getUserData(account, SystemSyncPolicy.KEY))
        val before = requireNotNull(policy.read(account, generation))
        assertTrue(before.readable)
        assertTrue(before.types.values.all { it.mode == Mode.BOTH })
        assertTrue(before.types.getValue(Type.CALENDAR).manual)
        assertTrue(ContentResolver.getSyncAutomatically(account, CalendarContract.AUTHORITY))
        assertFalse(ContentResolver.getSyncAutomatically(account, App.addressBooksAuthority))
        assertEquals(3600L, before.interval)
        assertTrue(account in WidgetSettings.access(context).accounts)
        assertCalendarStillPresent()
        // Faster calendar updates stay off, with nothing saved and nothing exported, until someone opts in.
        assertNull(CalendarWake.store(context).get(generation))
        assertFalse(calendarWakeConnectorEnabled(context))

        // Exercise the new adapter against a real pre-upgrade account and provider.
        checkHostedCalendarUpgrade(context, account, generation)
        assertCalendarStillPresent()

        manager.setUserData(account, SystemSyncPolicy.KEY, "unreadable-fixture")
        assertFalse(requireNotNull(policy.read(account, generation)).readable)
        assertTrue(policy.begin(account, CalendarContract.AUTHORITY, Bundle()))
        SystemSyncPolicy.end()
        assertEquals(Result.UNAVAILABLE, policy.setMode(account, generation, Type.CALENDAR, Mode.WEB_ONLY))
        assertEquals("unreadable-fixture", manager.getUserData(account, SystemSyncPolicy.KEY))
        assertTrue(ContentResolver.getSyncAutomatically(account, CalendarContract.AUTHORITY))
        manager.setUserData(account, SystemSyncPolicy.KEY, null)

        val beforePause = diagnostics.capture()
        instrumentation.addResults(Bundle().apply {
            putString("calendarUpgradePrePause", diagnostics.summary(beforePause))
        })
        try {
            val pause = policy.setMode(account, generation, Type.CALENDAR, Mode.WEB_ONLY)
            assertTrue(pause in setOf(Result.APPLIED, Result.WAITING))
            awaitSystemSync("the upgraded calendar pause to settle") {
                val result = policy.reconcile(account, generation, Type.CALENDAR)
                assertTrue(result.toString(), result in setOf(Result.APPLIED, Result.WAITING))
                result == Result.APPLIED
            }
        } catch (failure: AssertionError) {
            val authority = CalendarContract.AUTHORITY
            val waiting = policy.read(account, generation)?.types?.mapValues { it.value.waiting }
            throw AssertionError(
                "Calendar pause failed: syncable=${ContentResolver.getIsSyncable(account, authority)}, " +
                    "automatic=${ContentResolver.getSyncAutomatically(account, authority)}, " +
                    "pending=${ContentResolver.isSyncPending(account, authority)}, " +
                    "active=${ContentResolver.isSyncActive(account, authority)}, " +
                    "periodic=${ContentResolver.getPeriodicSyncs(account, authority).size}, waiting=$waiting; " +
                    diagnostics.report(beforePause, diagnostics.capture(historySince)),
                failure,
            )
        }
        instrumentation.addResults(Bundle().apply {
            putString("calendarUpgradeDiagnostics", diagnostics.report(beforePause, diagnostics.capture(historySince)))
        })
        assertCalendarStillPresent()

        // This hosted row came from the predecessor just like the Calendar row.
        assertTrue(hosted in manager.getAccountsByType(hosted.type))
        assertEquals(WEB_HOME_UPGRADE_GENERATION, manager.getUserData(hosted, AccountSettings.KEY_CREATION_ID))
        assertNull(WebHome.choice(context, hostedRow))
        assertLaunchDestination(expectWeb = false)
        withWebHomeAssets {
            instrumentation.runOnMainSync {
                assertTrue(WebHome.eligible(hostedRow))
                assertTrue(WebHome.setChoice(context, hostedRow, enabled = true))
            }
            assertLaunchDestination(expectWeb = true)
            WebHomeGateOverride.forceOff = true
            assertLaunchDestination(expectWeb = false)
            assertEquals(true, WebHome.choice(context, hostedRow))
        }
    }

    @Test fun signingInAgainKeepsTheUpgradedRowAndPendingEdit() {
        assertFalse(ContentResolver.getMasterSyncAutomatically())
        val resolver = context.contentResolver
        val event = requireNotNull(resolver.insert(Events.CONTENT_URI, ContentValues().apply {
            put(Events.CALENDAR_ID, ContentUris.parseId(calendar))
            put(Events.TITLE, "Pending local change")
            put(Events.DTSTART, 1_900_000_000_000L)
            put(Events.DTEND, 1_900_003_600_000L)
            put(Events.EVENT_TIMEZONE, "UTC")
        }))
        fun assertPending() {
            resolver.query(event, arrayOf(Events.TITLE, Events.DIRTY, Events.CALENDAR_ID), null, null, null)!!.use {
                assertTrue(it.moveToFirst())
                assertEquals("Pending local change", it.getString(0))
                assertEquals(1, it.getInt(1))
                assertEquals(ContentUris.parseId(calendar), it.getLong(2))
            }
        }
        assertPending()
        val settings = AccountSettings(context, account)
        val server = requireNotNull(settings.uri)
        fun signup(name: String): com.etebase.client.Account {
            val fake = FakeEtebaseServer(server.toString())
            val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
            return com.etebase.client.Account.signup(client, User(name, "fixture@example.invalid"), "fixture-only")
        }
        val original = signup("original")
        val old = original.save(null)
        settings.etebaseSession = old
        val target = CredentialReplacement(context, account, generation)
        val wrong = signup("other").save(null)
        assertTrue(runCatching { target.Verified(Configuration(server, account.name, wrong, null)) }.isFailure)
        assertTrue(runCatching { CredentialReplacement(context, account, "stale") }.isFailure)
        val next = original.save(null)
        val verified = target.Verified(Configuration(server, "Renamed", next, null))
        assertFalse(verified.save(active = { false }))
        settings.etebaseSession = wrong
        assertFalse(verified.save(active = { true }))
        assertTrue(settings.etebaseSession == wrong)
        settings.etebaseSession = old
        assertFalse(verified.save(active = { true }) { key, value ->
            key != AccountSettings.KEY_ETEBASE_SESSION && AccountSettings.writeVerified(manager, account, key, value)
        })
        assertEquals(account.name, settings.username())
        assertTrue(settings.etebaseSession == old)
        assertTrue(verified.save(active = { true }))
        assertEquals("Renamed", settings.username())
        assertEquals("Renamed", ChangeEncryptionPasswordActivity.loginForPasswordChange(settings) { it })
        assertTrue(settings.etebaseSession == next)
        assertTrue(account in manager.getAccountsByType(account.type))
        assertEquals(generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
        assertEquals("COMPLETE", manager.getUserData(account, AccountSettings.KEY_POST_LOGIN_SETUP_STATE))
        assertEquals(server, settings.uri)
        assertEquals(Mode.WEB_ONLY, requireNotNull(policy.read(account, generation)).types.getValue(Type.CALENDAR).mode)
        assertCalendarStillPresent()
        assertPending()
    }

    @Test fun freshProcessRetainsThePauseUntilExplicitReenable() {
        try {
            val after = requireNotNull(policy.read(account, generation))
            assertEquals(Mode.WEB_ONLY, after.types.getValue(Type.CALENDAR).mode)
            assertFalse(after.types.getValue(Type.CALENDAR).webFromSetup)
            assertEquals(Mode.BOTH, after.types.getValue(Type.CONTACTS).mode)
            assertEquals(Mode.BOTH, after.types.getValue(Type.TASKS).mode)
            assertFalse(after.types.getValue(Type.CALENDAR).manual)
            assertEquals(3600L, after.interval)
            assertFalse(account in WidgetSettings.access(context).accounts)
            assertFalse(ContentResolver.getSyncAutomatically(account, CalendarContract.AUTHORITY))
            assertFalse(ContentResolver.getSyncAutomatically(account, App.addressBooksAuthority))
            assertCalendarStillPresent()
            assertEquals(Result.APPLIED, policy.setMode(account, generation, Type.CALENDAR, Mode.BOTH))
            assertTrue(ContentResolver.getSyncAutomatically(account, CalendarContract.AUTHORITY))
            assertFalse(ContentResolver.getMasterSyncAutomatically())
            val restored = requireNotNull(policy.read(account, generation))
            assertTrue(restored.readable)
            assertTrue(restored.types.getValue(Type.CALENDAR).manual)
            assertTrue(restored.types.values.all { it.mode == Mode.BOTH })
            // The product's system sync observer restores the retained interval.
            ContentResolver.setMasterSyncAutomatically(true)
            awaitSystemSync("Android to restore the calendar's one-hour schedule") {
                ContentResolver.getPeriodicSyncs(account, CalendarContract.AUTHORITY).any { it.period == 3600L }
            }
            assertTrue(account in WidgetSettings.access(context).accounts)
            assertCalendarStillPresent()
            checkCalendarWakeAfterUpgrade(context, account, generation)
            assertCalendarStillPresent()
            // The marker is durable, but a fresh process without a bundled home
            // can still open the exact native dashboard.
            assertEquals(true, WebHome.choice(context, hostedRow))
            assertLaunchDestination(expectWeb = false)
        } finally {
            context.contentResolver.delete(systemSyncFixtureCalendars(calendar), null, null)
            SyncStatusStore(context).clear(account)
            instrumentation.runOnMainSync {
                val web = WebCalendar.get()
                val profile = web.ownProfile(hostedRow)
                if (profile?.state == WebCalendarProfileState.KEPT)
                    assertTrue(web.deleteKept(profile.offer()))
            }
            ActiveAccountManager.clearIfActive(context, hostedRow.name, hostedRow.creationId)
            if (hosted in manager.getAccountsByType(hosted.type)) manager.removeAccountExplicitly(hosted)
            if (account in manager.getAccountsByType(account.type)) manager.removeAccountExplicitly(account)
            ContentResolver.setMasterSyncAutomatically(prefs.getBoolean("master", false))
            prefs.edit().clear().commit()
        }
    }

    private fun withWebHomeAssets(block: () -> Unit) {
        WebAppActivity.assetsOverride = instrumentation.context.assets
        try {
            block()
        } finally {
            WebAppActivity.assetsOverride = null
            WebHomeGateOverride.forceOff = false
        }
    }

    private fun assertLaunchDestination(expectWeb: Boolean) {
        NotificationUtils.markPermissionRequested(context)
        val getBilling = AccountActivity.billingStatusOverride
        AccountActivity.billingStatusOverride = { _, _, _ ->
            BillingManager.SubscriptionStatus("active", null, null, null, null)
        }
        try {
            assertTrue(ActiveAccountManager.setActiveAccount(context, hostedRow))
            val launcher = checkNotNull(context.packageManager.getLaunchIntentForPackage(context.packageName))
            instrumentation.runOnMainSync { context.startActivity(launcher.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
            awaitSystemSync(if (expectWeb) "the upgraded web home" else "the exact Android dashboard") {
                var matched = false
                instrumentation.runOnMainSync {
                    val current = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED)
                    val destination = if (expectWeb)
                        current.filterIsInstance<WebAppActivity>().singleOrNull { it.matchesBoundRow(hostedRow) }
                    else current.filterIsInstance<AccountActivity>().singleOrNull { it.title == hosted.name }
                    if (destination != null) {
                        matched = true
                        destination.finish()
                    }
                }
                matched
            }
            instrumentation.waitForIdleSync()
        } finally {
            AccountActivity.billingStatusOverride = getBilling
        }
    }

    private fun assertCalendarStillPresent() {
        assertTrue(context.contentResolver.query(calendar, arrayOf(Calendars._ID), null, null, null)
            ?.use { it.moveToFirst() } == true)
    }
}
