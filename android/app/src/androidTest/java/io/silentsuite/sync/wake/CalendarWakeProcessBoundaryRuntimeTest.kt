/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.content.pm.PackageManager
import android.os.Bundle
import android.os.Process
import android.provider.CalendarContract
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.syncadapter.awaitSystemSync
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.net.URI

/**
 * The app process ends between consent and the first registration. android/scripts/run-registry-process-boundary.sh
 * runs the two methods in this order and stops the app in between, so this class is not in the focused ledger.
 */
class CalendarWakeProcessBoundaryRuntimeTest {
    @get:Rule val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
    )

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = AccountManager.get(context)
    private val state = context.getSharedPreferences("calendar_wake_process_fixture", Context.MODE_PRIVATE)
    private val account = Account("calendar-wake-process@example.invalid", App.accountType)
    private val generation = "calendar-wake-process-generation"
    private val calendars = listOf("calendar-aaaaaaaaaaaaaaaa")

    @Test fun savesConsentAndStopsBeforeThePushAppIsAsked() {
        check(manager.addAccountExplicitly(account, null, null))
        AccountSettings.setUserData(manager, account, URI("https://sync.example.invalid"), account.name)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
        // The first step of CalendarWake.turnOn, and nothing after it.
        val enrollment = checkNotNull(CalendarWake.store(context)
            .begin(ExactAccountIdentity(account.type, account.name, generation), WAKE_ORIGIN, calendars))
        assertFalse(calendarWakeConnectorEnabled(context))
        check(state.edit().putInt("pid", Process.myPid()).putString("id", enrollment.id)
            .putString("instance", enrollment.instance).commit())
    }

    @Test fun aNewProcessContinuesTheSavedEnrolment() {
        val master = ContentResolver.getMasterSyncAutomatically()
        try {
            assertNotEquals("this must be another process", state.getInt("pid", Process.myPid()), Process.myPid())
            val saved = requireNotNull(CalendarWake.store(context).get(generation)) { "consent was not on disk" }
            assertEquals(WakePhase.ENROLLING, saved.phase)
            assertEquals(state.getString("id", null), saved.enrollment?.id)
            assertEquals(state.getString("instance", null), saved.enrollment?.instance)
            assertEquals(calendars, saved.calendars)
            assertEquals(WAKE_ORIGIN, saved.origin)
            // Only the app's own start can have done this: the previous process left the connector off.
            awaitSystemSync("the app start to continue the registration") {
                calendarWakeConnectorStates(context).all { it == PackageManager.COMPONENT_ENABLED_STATE_ENABLED }
            }
            assertTrue(calendarWakeConnectorEnabled(context))

            ContentResolver.setIsSyncable(account, CalendarContract.AUTHORITY, 1)
            ContentResolver.setSyncAutomatically(account, CalendarContract.AUTHORITY, true)
            ContentResolver.setMasterSyncAutomatically(true)
            awaitSystemSync("the calendar's automatic sync") {
                ContentResolver.addPeriodicSync(account, CalendarContract.AUTHORITY, Bundle(), 3600)
                CalendarWake.allows(context, account, generation)
            }
            CalendarWakeFixture(context, account, generation).use { fixture ->
                // ntfy is not installed here, so the start's request went nowhere. Ask the stand-in the same way.
                CalendarWake.sweep(context)
                awaitSystemSync("the push address") { fixture.record?.enrollment?.endpoint != null }
                awaitSystemSync("the first registration") { fixture.reconcile(); fixture.id != null }
                assertEquals("the ID saved with the consent", saved.enrollment?.id, fixture.id)
                fixture.push("verify")
                awaitSystemSync("the confirmation") { fixture.reconcile(); fixture.record?.phase == WakePhase.ACTIVE }
            }
        } finally {
            CalendarWake.store(context).remove(generation)
            CalendarWake.applyComponentState(context)
            manager.removeAccountExplicitly(account)
            ContentResolver.setMasterSyncAutomatically(master)
            state.edit().clear().commit()
        }
    }
}
