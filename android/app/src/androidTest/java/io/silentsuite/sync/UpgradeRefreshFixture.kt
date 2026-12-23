/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import android.provider.CalendarContract.Calendars
import android.webkit.WebView
import androidx.test.core.app.ActivityScenario
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.setup.SharedSessionRows
import io.silentsuite.sync.ui.webapp.BackgroundRefresh
import io.silentsuite.sync.ui.webapp.EngineHost
import io.silentsuite.sync.ui.webapp.RefreshHost
import io.silentsuite.sync.ui.webapp.RefreshPolicy
import io.silentsuite.sync.ui.webapp.ReminderDelivery
import io.silentsuite.sync.ui.webapp.ReminderEntry
import io.silentsuite.sync.ui.webapp.ReminderStorage
import io.silentsuite.sync.ui.webapp.SyncProbeLog
import io.silentsuite.sync.ui.webapp.WebAppActivity
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebCalendarProfileState
import io.silentsuite.sync.ui.webapp.WebHome
import io.silentsuite.sync.ui.webapp.offer
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.json.JSONTokener
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * The Background refresh pair of [AppUpgradeProcessBoundaryRuntimeTest]: a web-home row with an
 * offline copy and a stored reminder schedule before the reinstall, both kept and a refresh run
 * that leaves them as they were after it. Kept apart from that class, which also runs against an
 * older APK, so its method signatures never name types that build lacks.
 */
internal object UpgradeRefreshFixture {
    fun seed(context: Context, seedRow: (Account, String) -> Unit) {
        val manager = AccountManager.get(context)
        val account = Account(REFRESH_ACCOUNT, App.accountType)
        val row = ExactAccountIdentity(account.type, account.name, REFRESH_ROW)
        assertNotNull("fixture: the runner supplies the bundle at start", WebCalendar.get().bundle())
        seedRow(account, REFRESH_ROW)
        // A web sign-in row: shared session, web home chosen, every type "In SilentSuite" from setup
        // (so the schedule keeps its owner while the upgrade runs without the calendar permission),
        // and manual sync, so no job can start the app between the steps.
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_LIMITED_INTEGRATIONS, "true"))
        val (choiceKey, choice) = AccountSettings.webHomeChoiceField(REFRESH_ROW, enabled = true)
        assertTrue(AccountSettings.writeVerified(manager, account, choiceKey, choice))
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_SESSION_SHARED, SharedSessionRows.MARKER))
        assertTrue(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.ACCOUNT_CREATED))
        val policy = SystemSyncPolicy(context)
        assertEquals(SystemSyncPolicy.Result.APPLIED, policy.saveSetupModes(account, REFRESH_ROW,
            SystemSyncPolicy.Type.entries.associateWith { SystemSyncPolicy.Mode.WEB_ONLY }))
        assertTrue(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
        AccountSettings(context, account).etebaseSession = REFRESH_SESSION
        assertTrue(policy.setInterval(account, REFRESH_ROW, AccountSettings.SYNC_INTERVAL_MANUALLY) in SETTLED)
        assertTrue(BackgroundRefresh.set(context, true))
        if (!refreshSupported(row)) return
        val profile = onMain {
            assertTrue(WebCalendar.get().enable(row))
            checkNotNull(WebCalendar.get().enabledProfile(row))
        }
        val copy = "offline-copy-${UUID.randomUUID()}"
        ActivityScenario.launch<WebAppActivity>(WebAppActivity.newIntent(context, account, REFRESH_ROW)).use {
            assertEquals(copy, offlineCopy(it, copy))
        }
        refreshListing(context, account, interrupt = true)
        val owner = ReminderDelivery.Owner(row, profile.name)
        val schedule = writer {
            ReminderDelivery.enable(context, owner)
            val id = checkNotNull(owner.installation(context))
            val type = SystemSyncPolicy.Type.CALENDAR
            val revision = checkNotNull(ReminderDelivery.revision(context, owner, type)) { "the row must own calendar reminders" }
            val at = System.currentTimeMillis() + TimeUnit.DAYS.toMillis(1)
            ReminderDelivery.replace(context, owner, id, type, revision, "",
                listOf(ReminderEntry("c".repeat(64), "d".repeat(64), at, "Stored")), false) { true }
            checkNotNull(ReminderStorage(context, id, type.name).read()).toString()
        }
        assertTrue(refreshFixture(context).edit().putString(PROFILE, profile.name).putString(COPY, copy)
            .putString(SCHEDULE, schedule).commit())
    }

    fun check(context: Context) {
        val manager = AccountManager.get(context)
        val account = Account(REFRESH_ACCOUNT, App.accountType)
        val row = ExactAccountIdentity(account.type, account.name, REFRESH_ROW)
        val calendar = WebCalendar.get()
        val fixture = refreshFixture(context)
        val profileName = fixture.getString(PROFILE, null)
        try {
            assertNotNull("fixture: the runner supplies the bundle at start", calendar.bundle())
            assertTrue("fixture: the refresh row exists", calendar.current(row))
            assertAppOnly(context, account)
            assertTrue("FEATURE: Background refresh stays on", BackgroundRefresh.enabled(context))
            if (!refreshSupported(row)) {
                assertNull(profileName)
                assertNotEquals(RefreshPolicy.Start.RUN, onMain { RefreshHost.start(context) {} })
                return
            }
            val owner = ReminderDelivery.Owner(row, checkNotNull(profileName))
            // A "kept" state here means an app start without the bundle ran between the steps.
            assertEquals("FEATURE: the web home keeps its profile (now ${onMain { calendar.ownProfile(row)?.state }})",
                profileName, onMain { calendar.enabledProfile(row)?.name })
            val schedule = checkNotNull(fixture.getString(SCHEDULE, null))
            assertEquals("FEATURE: the stored reminder schedule survives the upgrade", schedule, rebuiltSchedule(context, owner))

            refreshListing(context, account, interrupt = false)
            assertEquals("the run starts (eligible ${EngineHost.eligibleRows(context)}, bootstrap " +
                "${App.postLoginBootstrapSucceeded}, home ${onMain { WebHome.canOpen(context, row) }})",
                RefreshPolicy.Start.RUN, onMain { RefreshHost.start(context) {} })
            val log = SyncProbeLog(RefreshHost.logFile(context))
            val runs = await("the refresh run to end", RefreshPolicy.HOST_TIMEOUT_MS + 15_000) {
                if (onMain { RefreshHost.active } == null) log.read(row).runs.takeIf { it.isNotEmpty() } else null
            }
            assertEquals(listOf("ok"), runs.map { it.code })
            assertEquals("FEATURE: the run keeps the stored schedule", schedule, rebuiltSchedule(context, owner))
            assertEquals(profileName, onMain { calendar.enabledProfile(row)?.name })
            ActivityScenario.launch<WebAppActivity>(WebAppActivity.newIntent(context, account, REFRESH_ROW)).use {
                assertEquals("FEATURE: the offline copy survives the upgrade and the run",
                    fixture.getString(COPY, null), offlineCopy(it, null))
            }
            assertAppOnly(context, account)
        } finally {
            BackgroundRefresh.set(context, false)
            if (profileName != null) writer {
                ReminderDelivery.revoke(context, ReminderDelivery.Owner(row, profileName).key)
            }
            onMain {
                val profile = calendar.ownProfile(row)
                when (profile?.state) {
                    WebCalendarProfileState.KEPT -> assertTrue(calendar.deleteKept(profile.offer()))
                    WebCalendarProfileState.ACTIVE ->
                        assertNotNull(calendar.settleChoice(checkNotNull(calendar.beginChoice(row)), delete = true))
                    else -> Unit
                }
            }
            if (account in manager.getAccountsByType(App.accountType))
                assertTrue("the refresh account was removed", manager.removeAccountExplicitly(account))
            assertTrue(fixture.edit().clear().commit())
        }
    }

    private fun assertAppOnly(context: Context, account: Account) {
        val snapshot = checkNotNull(SystemSyncPolicy(context).read(account, REFRESH_ROW))
        assertTrue(snapshot.readable)
        for (type in SystemSyncPolicy.Type.entries) {
            val setting = snapshot.types.getValue(type)
            assertEquals(type.name, SystemSyncPolicy.Mode.WEB_ONLY, setting.mode)
            assertTrue("$type remains app-only since setup", setting.webFromSetup)
        }
        // Permissions are back by this step. Check the actual provider containers too.
        checkNotNull(context.contentResolver.query(
            Calendars.CONTENT_URI, arrayOf(Calendars._ID),
            "${Calendars.ACCOUNT_TYPE}=? AND ${Calendars.ACCOUNT_NAME}=?",
            arrayOf(account.type, account.name), null,
        )).use { assertEquals("No Android calendar for the app-only row", 0, it.count) }
        val books = AccountManager.get(context).getAccountsByType(App.addressBookAccountType)
        assertTrue("No Android address book for the app-only row", books.none {
            LocalAddressBook(context, it, null).mainAccountOrNull == account
        })
    }

    // The registry runner force-stops the app between seed and check. Use the same profile
    // and real refresh engine on either side, leaving the separate channel test unchanged.
    private fun refreshListing(context: Context, account: Account, interrupt: Boolean) {
        val settings = AccountSettings(context, account)
        assertEquals(REFRESH_SESSION, settings.etebaseSession)
        val script = InstrumentationRegistry.getInstrumentation().context.assets.open("refresh-fixture.js")
            .bufferedReader().use { it.readText() }
        settings.etebaseSession = "fixture-refresh-hold"
        try {
            assertEquals(RefreshPolicy.Start.RUN, onMain { RefreshHost.start(context) {} })
            val page = await("refresh adoption") {
                onMain { RefreshHost.active?.takeIf { it.adopted }?.view }
            }
            // Start on the page's next turn so feature probes see its real CSP during initialization.
            evaluate(page, """
                setTimeout(async () => {
                    try {
                        $script
                        ;await RefreshFixture.run($interrupt)
                    } catch (error) { window.refreshState = String(error) }
                }, 0)
                void 0
            """.trimIndent())
            val state = await("the item listing", 60_000) { evaluate(page, "window.refreshState") as String? }
            assertEquals(if (interrupt) "between pages" else "complete", state)
        } finally {
            // Destroy the first document while its second request is outstanding. Neither
            // fixture run sends a channel report, so only the reporting run owns the log.
            onMain { RefreshHost.active?.finish(RefreshPolicy.HostCode.CANCELLED.code, keepLog = false) }
            settings.etebaseSession = REFRESH_SESSION
        }
    }

    private fun refreshFixture(context: Context) = context.getSharedPreferences(REFRESH_FIXTURE, Context.MODE_PRIVATE)

    private fun refreshSupported(row: ExactAccountIdentity) = onMain {
        WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
            WebCalendar.get().availability(row) == WebCalendar.Availability.AVAILABLE
    }

    private fun <T> writer(block: () -> T) = runBlocking(ReminderDelivery.writer) { block() }

    /** The stored calendar schedule once a rebuild queued behind the start-up one has decided. */
    private fun rebuiltSchedule(context: Context, owner: ReminderDelivery.Owner): String? {
        val rebuilt = CountDownLatch(1)
        ReminderDelivery.rebuild(context) { rebuilt.countDown() }
        assertTrue("the reminder rebuild finished", rebuilt.await(30, TimeUnit.SECONDS))
        return writer {
            owner.installation(context)?.let { ReminderStorage(context, it, SystemSyncPolicy.Type.CALENDAR.name).read()?.toString() }
        }
    }

    /**
     * Writes [value] into, or with null reads, the web home's IndexedDB in the row's profile, where the
     * real offline copy lives. A strict-durability transaction is on disk when it completes, so a
     * stopped process cannot lose it.
     */
    private fun offlineCopy(scenario: ActivityScenario<WebAppActivity>, value: String?): String? {
        var view: WebView? = null
        scenario.onActivity { view = it.webViewForTesting }
        val page = checkNotNull(view)
        await("the web home page") {
            if (evaluate(page, "document.readyState === 'complete' ? document.title : null") == "fixture start") true else null
        }
        evaluate(page, """
            (function (value) {
              window.upgradeCopy = null
              var open = indexedDB.open('upgrade-offline-copy', 1)
              open.onupgradeneeded = function () { open.result.createObjectStore('copy') }
              open.onerror = function () { window.upgradeCopy = 'error' }
              open.onsuccess = function () {
                var db = open.result
                var tx = db.transaction('copy', value ? 'readwrite' : 'readonly', { durability: 'strict' })
                var request = value ? tx.objectStore('copy').put(value, 'copy') : tx.objectStore('copy').get('copy')
                tx.oncomplete = function () { db.close(); window.upgradeCopy = value || request.result || 'missing' }
                tx.onabort = function () { window.upgradeCopy = 'error' }
              }
            })(${if (value == null) "null" else JSONObject.quote(value)})
        """.trimIndent())
        return await("the offline copy transaction") { evaluate(page, "window.upgradeCopy") as String? }
    }

    private fun evaluate(view: WebView, script: String): Any? {
        val answer = AtomicReference<String>()
        val latch = CountDownLatch(1)
        onMain { view.evaluateJavascript(script) { answer.set(it); latch.countDown() } }
        assertTrue("The page did not answer: ${script.take(80)}", latch.await(15, TimeUnit.SECONDS))
        return JSONTokener(answer.get()).nextValue().takeIf { it != JSONObject.NULL }
    }

    private fun <T> onMain(block: () -> T): T {
        val result = AtomicReference<Result<T>>()
        InstrumentationRegistry.getInstrumentation().runOnMainSync { result.set(runCatching(block)) }
        return result.get().getOrThrow()
    }

    private fun <T : Any> await(description: String, timeoutMs: Long = 15_000, poll: () -> T?): T {
        val deadline = System.currentTimeMillis() + timeoutMs
        while (true) {
            poll()?.let { return it }
            if (System.currentTimeMillis() > deadline) throw AssertionError("Timed out waiting for $description")
            Thread.sleep(100)
        }
    }

    private const val REFRESH_ACCOUNT = "background-refresh-upgrade@example.invalid"
    private const val REFRESH_ROW = "refresh-upgrade"
    /** The fixture page reports "ok" and leaves the stored schedule alone (see background-refresh.js). */
    private const val REFRESH_SESSION = "fixture-refresh-report"
    private const val REFRESH_FIXTURE = "upgrade-refresh-fixture"
    private const val PROFILE = "profile"
    private const val COPY = "copy"
    private const val SCHEDULE = "schedule"
    private val SETTLED = setOf(SystemSyncPolicy.Result.APPLIED, SystemSyncPolicy.Result.WAITING)
}
