/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ContentResolver
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.provider.CalendarContract
import android.provider.ContactsContract
import android.webkit.WebView
import androidx.lifecycle.Lifecycle
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.setup.SharedSessionRows
import io.silentsuite.sync.utils.AndroidCompat
import kotlinx.coroutines.runBlocking
import org.json.JSONObject
import org.json.JSONTokener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

/**
 * The Background refresh host on the device's real WebView and JobScheduler. The fixture bundle
 * (`src/androidTest/webapp-fixture`) supplies a `/background-refresh/` page that plays the
 * document's side of the protocol, steered by the row session (see the companion). What the real
 * document reads, writes and reports is covered by its vitest suites; these tests cover the host's
 * admission, lease, lifecycle, scheduling and what it must leave untouched.
 *
 * Without storage profiles (the API 29 emulator image) the web home has no profile, so no row is
 * eligible and nothing may start; each test checks that instead.
 */
@RunWith(AndroidJUnit4::class)
class RefreshHostRuntimeTest {
    @get:Rule val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
        Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS,
    )

    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context: Context get() = instrumentation.targetContext
    private val manager: AccountManager get() = AccountManager.get(context)
    private val policy get() = SystemSyncPolicy(context)
    private val jobs get() = checkNotNull(context.getSystemService(JobScheduler::class.java))
    private val added = LinkedHashMap<Account, String>()
    private val done = AtomicInteger()

    @Before
    fun setUp() {
        WebAppActivity.assetsOverride = instrumentation.context.assets
        BackgroundRefresh.set(context, false)
        instrumentation.waitForIdleSync()
        assertNull("no refresh run may be left from an earlier test", onMain { RefreshHost.active })
        assertFalse(RefreshHost.logFile(context).exists())
    }

    @After
    fun tearDown() {
        var failure: Throwable? = null
        fun attempt(block: () -> Unit) {
            try { block() } catch (t: Throwable) { if (failure == null) failure = t }
        }
        attempt { BackgroundRefresh.set(context, false) }
        attempt { onMain { EngineHost.forget(context) } }
        attempt { instrumentation.waitForIdleSync() }
        attempt { deleteHomeProfiles() }
        WebAppActivity.assetsOverride = null
        for ((account, creationId) in added) attempt {
            if (account !in manager.getAccountsByType(account.type)) return@attempt
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, creationId))
            val removed = CountDownLatch(1)
            AndroidCompat.removeAccount(manager, account) { removed.countDown() }
            assertTrue("Timed out removing ${account.name}", removed.await(10, TimeUnit.SECONDS))
        }
        failure?.let { throw it }
    }

    @Test
    fun theJobExistsOnlyWhileTheSwitchIsOnAndFollowsTheAccountIntervalAndWifiOnly() {
        val account = addRefreshRow("job", REPORT)
        val row = identity(account)
        // Off by default: opening the home (or an upgrade) schedules nothing and nothing starts.
        assertFalse(BackgroundRefresh.enabled(context))
        BackgroundRefresh.schedule(context)
        assertNull(pendingJob())
        assertEquals(RefreshPolicy.Start.SWITCH_OFF, startRun())

        // The account's interval comes from its sync choices; Calendar is shown in SilentSuite,
        // so its provider sync is off and must not hide the interval.
        assertTrue(policy.setInterval(account, row.creationId, INTERVAL_SECONDS) in SETTLED)
        BackgroundRefresh.set(context, true)
        val job = checkNotNull(pendingJob()) { "switching on schedules one job" }
        assertTrue(job.isPeriodic)
        assertEquals(TimeUnit.SECONDS.toMillis(INTERVAL_SECONDS), job.intervalMillis)
        assertEquals(JobInfo.NETWORK_TYPE_ANY, networkType(job))
        AccountSettings(context, account).setSyncWiFiOnly(true)
        BackgroundRefresh.schedule(context)
        assertEquals(JobInfo.NETWORK_TYPE_UNMETERED, networkType(checkNotNull(pendingJob())))
        AccountSettings(context, account).setSyncWiFiOnly(false)
        BackgroundRefresh.schedule(context)

        if (supported(row)) {
            // A periodic job is due as soon as it is scheduled, so the system may deliver it on its own
            // after any schedule above, and the next reschedule stops that run ("cancelled"). Only the
            // delivery below is checked: it, or a system delivery it then finds running, ends "ok".
            assertNothingLeftOfTheRun()
            val before = log(row).runs.size
            deliverJob()
            assertEquals("ok", awaitRuns(row, before + 1).last().code)
            assertNothingLeftOfTheRun()
        }

        BackgroundRefresh.set(context, false)
        await("switching off to cancel the job and delete the log") {
            if (pendingJob() == null && !RefreshHost.logFile(context).exists()) true else null
        }
    }

    @Test
    fun anIntervalChosenInSettingsSchedulesOrCancelsTheJobAtOnce() {
        val account = addRefreshRow("settings-interval", REPORT)
        val row = identity(account)
        switchOn()
        launchWebHome(account).use { scenario ->
            val view = webView(scenario)
            if (view == null || !supported(row)) return@use assertNull(pendingJob())
            awaitTitle(view, "fixture start")
            onMain { view.loadUrl("$ORIGIN/settings/android/") }
            awaitTitle(view, "fixture settings")
            // The page can finish loading before Android verifies its document marker.
            // Probe with a read so each interval change is still sent exactly once.
            await("the verified Settings document to read device settings") {
                val reply = settingsCommand(view, "readDeviceSettings", "{}")
                if (reply.optString("error") == "unavailable") null else {
                    assertTrue("Settings read failed: ${reply.optString("error")}", reply.getBoolean("ok"))
                    reply.getJSONObject("result")
                }
            }
            fun setInterval(seconds: Long) {
                val reply = settingsCommand(view, "setSyncInterval", """{"seconds":$seconds}""")
                assertTrue("Interval $seconds failed: ${reply.optString("error")}", reply.getBoolean("ok"))
            }
            // Manual sync to automatic in the open Settings: the job exists before the home closes or resumes.
            setInterval(INTERVAL_SECONDS)
            assertEquals(INTERVAL_SECONDS, policy.read(account, row.creationId)?.interval)
            assertEquals(TimeUnit.SECONDS.toMillis(INTERVAL_SECONDS), checkNotNull(pendingJob()) { "no job after the interval change" }.intervalMillis)
            // Back to manual: no job is left to deliver.
            setInterval(AccountSettings.SYNC_INTERVAL_MANUALLY)
            assertNull(pendingJob())
        }
    }

    @Test
    fun aDeliveredJobFollowsTheRowsCurrentScheduleAndWifiRules() {
        val account = addRefreshRow("rules", REPORT)
        val row = identity(account)
        val settings = AccountSettings(context, account)
        // Wi-Fi only with a saved network name, which can never be matched, for the whole test:
        // no delivery, the system's own included, may run.
        settings.setSyncWiFiOnly(true)
        settings.syncWifiOnlySSID = "refresh-fixture"
        assertTrue(policy.setInterval(account, row.creationId, INTERVAL_SECONDS) in SETTLED)
        BackgroundRefresh.set(context, true)
        assertTrue("the job must survive a reboot", checkNotNull(pendingJob()).isPersisted)
        assertEquals(SyncProbePolicy.Delivery.SKIP, deliverJobAndAwaitDecision())
        assertNotNull("a skipped delivery keeps the job", pendingJob())

        // Another interval after scheduling (no settings screen rescheduled it): the delivery
        // replaces the job instead of running. Only a delivery reschedules, so the new job proves
        // it, whether this delivery or the system's own one made it.
        assertTrue(policy.setInterval(account, row.creationId, 2 * INTERVAL_SECONDS) in SETTLED)
        shell(runJobCommand())
        await("the job to follow the new interval") {
            if (pendingJob()?.intervalMillis == TimeUnit.SECONDS.toMillis(2 * INTERVAL_SECONDS)) true else null
        }
        assertNotNull(BackgroundRefresh.lastDeliveryForTesting)

        // Manual sync after scheduling: the delivery cancels the job.
        assertTrue(policy.setInterval(account, row.creationId, AccountSettings.SYNC_INTERVAL_MANUALLY) in SETTLED)
        shell(runJobCommand())
        await("the job to be cancelled") { if (pendingJob() == null) true else null }
        assertNull(onMain { RefreshHost.active })
        assertTrue(log(row).runs.isEmpty())
    }

    @Test
    fun aViewThatFailsAfterItIsBuiltIsDestroyedAndTheRunRecordsUnavailable() {
        val account = addRefreshRow("no-webview", REPORT)
        val row = identity(account)
        switchOn()
        if (!supported(row)) return assertNothingStarts(row)
        val destroyed = onMain { RefreshHost.viewsDestroyedForTesting }
        RefreshHost.webViewFailsForTesting = true
        try {
            assertEquals(RefreshPolicy.Start.RUN, startRun())
            assertEquals("unavailable", awaitRuns(row, 1).single().code)
        } finally {
            RefreshHost.webViewFailsForTesting = false
        }
        assertEquals("the view built before the failure is destroyed", destroyed + 1, onMain { RefreshHost.viewsDestroyedForTesting })
        assertEquals(1, done.get())
        // The web home's own profile is only left, never wiped: the next run works as before.
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        assertEquals("ok", awaitRuns(row, 2).last().code)
    }

    @Test
    fun onlyATypeShownInSilentSuiteMakesTheRowEligible() {
        val account = addRefreshRow("eligible", REPORT, webCalendar = false)
        val row = identity(account)
        switchOn()
        assertNotEquals(RefreshPolicy.Start.RUN, startRun())
        assertNull(onMain { RefreshHost.active })
        setCalendar(account, SystemSyncPolicy.Mode.WEB_ONLY)
        if (!supported(row)) return assertNothingStarts(row)
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        assertEquals("ok", awaitRuns(row, 1).single().code)
        assertNothingLeftOfTheRun()
    }

    @Test
    fun aRunRefusesAStaleLeaseAndAFirstReminderScheduleAndLeavesProviderRowsByteIdentical() {
        val account = addRefreshRow("untouched", REPORT)
        val row = identity(account)
        switchOn()
        if (!supported(row)) return assertNothingStarts(row)
        seedProviderRows(account)
        val before = providerRows(account)
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        // The fixture reports "ok" only when the host refused both reminder transfers.
        val run = awaitRuns(row, 1).single()
        assertEquals("ok", run.code)
        assertEquals(listOf(1, 0, 0), run.counts.map { it.items })
        assertNothingLeftOfTheRun()
        assertEquals(before, providerRows(account))
        assertEquals(1, done.get())
    }

    @Test
    fun aCompleteRunReplacesTheStoredScheduleThroughTheRefreshChannel() {
        val account = addRefreshRow("transfer", TRANSFER)
        val row = identity(account)
        switchOn()
        if (!supported(row)) return assertNothingStarts(row)
        val (owner, storage) = storeSchedule(account)
        val before = checkNotNull(storage.read())
        assertEquals(listOf("Stored"), before.entries.map { it.title })
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        // The fixture reports "ok" only when the host accepted begin, stage and commit on the live lease.
        assertEquals("ok", awaitRuns(row, 1).single().code)
        assertNothingLeftOfTheRun()
        val after = checkNotNull(storage.read())
        assertEquals(listOf("Refreshed"), after.entries.map { it.title })
        assertEquals("the host replaces, never changes the mode revision", before.modeRevision, after.modeRevision)
        writer { ReminderDelivery.revoke(context, owner.key) }
    }

    @Test
    fun aRunAfterProcessDeathStartsCleanAndTheHomeReopensOnItsProfileAndSchedule() {
        val account = addRefreshRow("process-death", REPORT)
        val row = identity(account)
        switchOn()
        if (!supported(row)) return assertNothingStarts(row)
        val (owner, storage) = storeSchedule(account)
        val schedule = storage.read()
        val profile = onMain { WebCalendar.get().enabledProfile(row)?.name }
        // A process that died mid-run leaves the log of earlier runs, the web home's profile and the
        // stored schedule on disk; the token, the lease and the host view lived in memory only. A test
        // cannot kill its own process, so it recreates that state and starts from it.
        SyncProbeLog(RefreshHost.logFile(context)).append(row, earlierRun(), emptyMap())
        assertNull(onMain { RefreshHost.active })
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        assertEquals(listOf("cancelled", "ok"), awaitRuns(row, 2).map { it.code })
        assertNothingLeftOfTheRun()
        // Reopened: the home loads in the same profile, and the run left the schedule as it was.
        launchWebHome(account).use { scenario ->
            awaitTitle(checkNotNull(webView(scenario)), "fixture start")
        }
        assertEquals(profile, onMain { WebCalendar.get().enabledProfile(row)?.name })
        assertEquals(schedule, storage.read())
        writer { ReminderDelivery.revoke(context, owner.key) }
    }

    @Test
    fun aSpentTokenOrAReloadedDocumentGetsNoLease() {
        val account = addRefreshRow("replay", REPLAY)
        val row = identity(account)
        switchOn()
        if (!supported(row)) return assertNothingStarts(row)
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        assertEquals("refused", awaitRuns(row, 1).single().code)
        assertNothingLeftOfTheRun()

        AccountSettings(context, account).etebaseSession = RELOAD
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        assertEquals(listOf("refused", "cancelled"), awaitRuns(row, 2).map { it.code })
        assertNothingLeftOfTheRun()
        assertEquals(2, done.get())
    }

    @Test
    fun aPausedWebActivityKeepsTheRefreshFromStartingAndOneStartingMidRunEndsIt() {
        val account = addRefreshRow("activity", HOLD)
        val row = identity(account)
        switchOn()
        launchWebHome(account).use { scenario ->
            for (state in listOf(Lifecycle.State.STARTED, Lifecycle.State.CREATED)) {
                scenario.moveToState(state)
                assertEquals(RefreshPolicy.Start.WEB_ACTIVITY_ALIVE, startRun())
                assertNull(onMain { RefreshHost.active })
            }
        }
        assertTrue(log(row).runs.isEmpty())
        if (!supported(row)) return assertNothingStarts(row)
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        awaitAdopted()
        launchWebHome(account).use {
            assertEquals("cancelled", awaitRuns(row, 1).single().code)
            assertNothingLeftOfTheRun()
            assertEquals(RefreshPolicy.Start.WEB_ACTIVITY_ALIVE, startRun())
        }
    }

    @Test
    fun aKilledRendererEndsTheRunOnceWithoutTakingTheAppDown() {
        val account = addRefreshRow("renderer-gone", HOLD)
        val row = identity(account)
        switchOn()
        if (!supported(row)) return assertNothingStarts(row)
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        val run = awaitAdopted()
        val destroyed = onMain { RefreshHost.viewsDestroyedForTesting }
        // The system kills a background renderer under memory pressure; terminate() is that death on demand.
        // Unhandled, it would end this process and the test with it.
        assertNotNull("the refresh view needs its own renderer process", onMain { run.view?.webViewRenderProcess })
        assertTrue(onMain { checkNotNull(run.view?.webViewRenderProcess).terminate() })
        assertEquals("renderer_gone", awaitRuns(row, 1).single().code)
        assertNothingLeftOfTheRun()
        assertEquals(1, done.get())
        assertEquals(destroyed + 1, onMain { RefreshHost.viewsDestroyedForTesting })
        assertNull(onMain { run.view })
    }

    @Test
    fun signOutSwitchOffOrAccountReplacementMidRunLeaveNoLogAndRefuseLateCallbacks() {
        val account = addRefreshRow("mid-run", HOLD)
        val row = identity(account)
        switchOn()
        if (!supported(row)) return assertNothingStarts(row)
        val log = SyncProbeLog(RefreshHost.logFile(context))

        // Sign-out ends the run from its own worker thread, before its cleanup.
        log.append(row, earlierRun(), emptyMap())
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        val run = awaitAdopted()
        thread { EngineHost.forget(context) }.join()
        assertNothingLeftOfTheRun()
        assertFalse(RefreshHost.logFile(context).exists())
        // A late report, timeout or job stop after sign-out changes nothing.
        onMain {
            run.finish("ok")
            RefreshHost.cancelRun()
        }
        instrumentation.waitForIdleSync()
        assertFalse(RefreshHost.logFile(context).exists())
        assertEquals(1, done.get())

        // Switching off mid-run.
        log.append(row, earlierRun(), emptyMap())
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        awaitAdopted()
        BackgroundRefresh.set(context, false)
        assertNothingLeftOfTheRun()
        assertFalse(RefreshHost.logFile(context).exists())
        assertEquals(2, done.get())

        // The account replaced mid-run (removed, then added again as another row) ends the held run
        // by itself, well before the host's timeout; the replaced row's log goes and gets no new line.
        switchOn()
        log.append(row, earlierRun(), emptyMap())
        assertEquals(RefreshPolicy.Start.RUN, startRun())
        awaitAdopted()
        readdRow(account, "replacement-row")
        assertNothingLeftOfTheRun()
        assertFalse(RefreshHost.logFile(context).exists())
        assertEquals(3, done.get())
    }

    @Test
    fun aForegroundPageHasNoRefreshChannelAndCannotLoadTheRefreshDocument() {
        val account = addRefreshRow("foreground", REPORT)
        val row = identity(account)
        switchOn()
        launchWebHome(account).use { scenario ->
            val view = webView(scenario)
            if (view == null) {
                // A WebView without profiles shows a message instead of a page: nothing to ask.
                assertFalse(supported(row))
                return@use
            }
            awaitTitle(view, "fixture start")
            assertEquals("undefined", evaluate(view, "typeof window.silentsuiteRefresh"))
            onMain { view.loadUrl("$ORIGIN${RefreshHost.PATH}#t=${"A".repeat(43)}") }
            awaitTitle(view, "fixture not found")
            assertEquals("undefined", evaluate(view, "typeof window.fixtureRefresh"))
            assertEquals("undefined", evaluate(view, "typeof window.silentsuiteRefresh"))
        }
        assertNull(onMain { RefreshHost.active })
        assertTrue(log(row).runs.isEmpty())
    }

    // --- the host ---

    /** Profiles and the web message listener exist, and the row's web home has its profile. */
    private fun supported(row: ExactAccountIdentity): Boolean = onMain {
        WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
            WebCalendar.get().enabledProfile(row)?.state == WebCalendarProfileState.ACTIVE
    }

    private fun assertNothingStarts(row: ExactAccountIdentity) {
        assertNotEquals(RefreshPolicy.Start.RUN, startRun())
        assertNull(onMain { RefreshHost.active })
        assertTrue(log(row).runs.isEmpty())
    }

    private fun startRun(): RefreshPolicy.Start = onMain { RefreshHost.start(context) { done.incrementAndGet() } }

    private fun awaitAdopted(): RefreshHost.Run = await("the refresh page to adopt the session") {
        onMain { RefreshHost.active }?.takeIf { onMain { it.adopted } }
    }

    private fun assertNothingLeftOfTheRun() =
        await("the run to end") { if (onMain { RefreshHost.active } == null) true else null }

    private fun log(row: ExactAccountIdentity) = SyncProbeLog(RefreshHost.logFile(context)).read(row)

    private fun awaitRuns(row: ExactAccountIdentity, count: Int): List<SyncProbeLog.Run> =
        await("$count refresh run(s) in the log", RUN_TIMEOUT_MS) {
            if (onMain { RefreshHost.active } == null) log(row).runs.takeIf { it.size >= count } else null
        }.also { assertEquals(count, it.size) }

    private fun earlierRun() = SyncProbeLog.Run(1L, "cancelled", 1L, 1L, SyncProbeLog.zeroCounts())

    /** On, without a job: the tests start runs themselves, so a delivered job cannot race them. */
    private fun switchOn() {
        BackgroundRefresh.set(context, true)
        assertNull("a row with manual sync has no job", pendingJob())
    }

    private fun pendingJob() = jobs.allPendingJobs.firstOrNull { it.id == BackgroundRefresh.JOB_ID }

    @Suppress("DEPRECATION")
    private fun networkType(job: JobInfo) = job.networkType

    /** Delivers the scheduled job now through JobScheduler, as the system would. */
    private fun deliverJob() {
        val output = shell(runJobCommand())
        assertTrue("the system must deliver the job: $output", output.contains("Running job", ignoreCase = true))
    }

    private fun runJobCommand() = "cmd jobscheduler run -f ${context.packageName} ${BackgroundRefresh.JOB_ID}"

    /** Delivers the job and returns the decision the delivery made (or one the system's own delivery made meanwhile). */
    private fun deliverJobAndAwaitDecision(): SyncProbePolicy.Delivery {
        BackgroundRefresh.lastDeliveryForTesting = null
        deliverJob()
        return await("the delivery to decide") { BackgroundRefresh.lastDeliveryForTesting }
    }

    private fun shell(command: String): String {
        val descriptor = instrumentation.uiAutomation.executeShellCommand(command)
        return ParcelFileDescriptor.AutoCloseInputStream(descriptor).use { it.readBytes().toString(Charsets.UTF_8) }
    }

    // --- reminders ---

    private fun <T> writer(block: () -> T) = runBlocking(ReminderDelivery.writer) { block() }

    /** A calendar schedule stored as the open app stores it, for the row's web home profile. */
    private fun storeSchedule(account: Account): Pair<ReminderDelivery.Owner, ReminderStorage> {
        val row = identity(account)
        val owner = ReminderDelivery.Owner(row, checkNotNull(onMain { WebCalendar.get().enabledProfile(row) }).name)
        return writer {
            ReminderDelivery.enable(context, owner)
            val id = checkNotNull(owner.installation(context))
            val type = SystemSyncPolicy.Type.CALENDAR
            val revision = checkNotNull(ReminderDelivery.revision(context, owner, type)) { "the row must own calendar reminders" }
            val at = System.currentTimeMillis() + TimeUnit.HOURS.toMillis(2)
            ReminderDelivery.replace(context, owner, id, type, revision, "",
                listOf(ReminderEntry("c".repeat(64), "d".repeat(64), at, "Stored")), false) { true }
            owner to ReminderStorage(context, id, type.name)
        }
    }

    // --- accounts ---

    /**
     * A committed shared row with the web home on, manual sync (so no job until a test sets an
     * interval) and, unless [webCalendar] is false, Calendar shown "In SilentSuite".
     */
    private fun addRefreshRow(prefix: String, session: String, webCalendar: Boolean = true): Account {
        val account = Account("webapp-refresh-$prefix-${System.nanoTime()}@example.invalid", App.accountType)
        val creationId = "$prefix-row"
        check(manager.addAccountExplicitly(account, null, null)) { "could not add ${account.name}" }
        added[account] = creationId
        quietAdapters(account)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_SETTINGS_VERSION, AccountSettings.CURRENT_VERSION.toString()))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_URI, HOSTED_SERVER))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, creationId))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_LIMITED_INTEGRATIONS, "true"))
        check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
        AccountSettings(context, account).etebaseSession = session
        val (key, value) = AccountSettings.webHomeChoiceField(creationId, enabled = true)
        check(AccountSettings.writeVerified(manager, account, key, value))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_SESSION_SHARED, SharedSessionRows.MARKER))
        val row = ExactAccountIdentity(account.type, account.name, creationId)
        onMain {
            val calendar = WebCalendar.get()
            if (calendar.availability(row) == WebCalendar.Availability.AVAILABLE) check(calendar.enable(row))
        }
        assertEquals("the fixture row must be the only eligible one", listOf(row), EngineHost.eligibleRows(context))
        assertTrue(policy.setInterval(account, creationId, AccountSettings.SYNC_INTERVAL_MANUALLY) in SETTLED)
        if (webCalendar) setCalendar(account, SystemSyncPolicy.Mode.WEB_ONLY)
        return account
    }

    private fun setCalendar(account: Account, mode: SystemSyncPolicy.Mode) {
        val result = policy.setMode(account, checkNotNull(added[account]), SystemSyncPolicy.Type.CALENDAR, mode)
        assertTrue("could not set Calendar to $mode: $result", result in SETTLED)
        assertEquals(mode, policy.read(account, checkNotNull(added[account]))?.types?.get(SystemSyncPolicy.Type.CALENDAR)?.mode)
    }

    private fun identity(account: Account) = ExactAccountIdentity(account.type, account.name, checkNotNull(added[account]))

    /** No sync adapter runs for a fixture account. */
    private fun quietAdapters(account: Account) = ContentResolver.getSyncAdapterTypes()
        .filter { it.accountType == account.type }
        .forEach { adapter ->
            ContentResolver.setSyncAutomatically(account, adapter.authority, false)
            ContentResolver.setIsSyncable(account, adapter.authority, 0)
            ContentResolver.removePeriodicSync(account, adapter.authority, Bundle())
        }

    /** A real row replacement: the account is removed, then added again as the row [creationId]. */
    private fun readdRow(account: Account, creationId: String) {
        val removed = CountDownLatch(1)
        AndroidCompat.removeAccount(manager, account) { removed.countDown() }
        assertTrue("Timed out removing ${account.name}", removed.await(10, TimeUnit.SECONDS))
        check(manager.addAccountExplicitly(account, null, null)) { "could not add ${account.name}" }
        quietAdapters(account)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, creationId))
    }

    private fun launchWebHome(account: Account): ActivityScenario<WebAppActivity> =
        ActivityScenario.launch(WebAppActivity.newIntent(context, account, added[account]))

    private fun deleteHomeProfiles() = onMain {
        val calendar = WebCalendar.get()
        calendar.reconcileRows()
        for (profile in calendar.records().orEmpty()) {
            val owner = profile.owner ?: continue
            if (Account(owner.name, owner.type) !in added) continue
            when (profile.state) {
                WebCalendarProfileState.KEPT -> check(calendar.deleteKept(profile.offer()))
                WebCalendarProfileState.ACTIVE -> {
                    val choice = checkNotNull(calendar.beginChoice(owner))
                    checkNotNull(calendar.settleChoice(choice, delete = true))
                }
                else -> Unit
            }
        }
    }

    // --- provider rows the host must not touch ---

    private fun seedProviderRows(account: Account) {
        val resolver = context.contentResolver
        fun asAdapter(uri: Uri) = uri.buildUpon()
            .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_NAME, account.name)
            .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_TYPE, account.type).build()
        val calendar = checkNotNull(resolver.insert(asAdapter(CalendarContract.Calendars.CONTENT_URI), ContentValues().apply {
            put(CalendarContract.Calendars.ACCOUNT_NAME, account.name)
            put(CalendarContract.Calendars.ACCOUNT_TYPE, account.type)
            put(CalendarContract.Calendars.NAME, "refresh-fixture")
            put(CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, "Refresh fixture")
            put(CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL, CalendarContract.Calendars.CAL_ACCESS_OWNER)
            put(CalendarContract.Calendars.OWNER_ACCOUNT, account.name)
            put(CalendarContract.Calendars.CALENDAR_TIME_ZONE, "UTC")
        }))
        checkNotNull(resolver.insert(asAdapter(CalendarContract.Events.CONTENT_URI), ContentValues().apply {
            put(CalendarContract.Events.CALENDAR_ID, calendar.lastPathSegment!!.toLong())
            put(CalendarContract.Events.TITLE, "Refresh fixture event")
            put(CalendarContract.Events.DTSTART, 1_800_000_000_000L)
            put(CalendarContract.Events.DTEND, 1_800_003_600_000L)
            put(CalendarContract.Events.EVENT_TIMEZONE, "UTC")
        }))
        checkNotNull(resolver.insert(ContactsContract.RawContacts.CONTENT_URI.buildUpon()
            .appendQueryParameter(ContactsContract.CALLER_IS_SYNCADAPTER, "true").build(), ContentValues().apply {
            put(ContactsContract.RawContacts.ACCOUNT_NAME, account.name)
            put(ContactsContract.RawContacts.ACCOUNT_TYPE, account.type)
            put(ContactsContract.RawContacts.SOURCE_ID, "refresh-fixture")
        }))
    }

    private fun providerRows(account: Account): Map<String, String> {
        val selection = "account_name=? AND account_type=?"
        val args = arrayOf(account.name, account.type)
        val resolver = context.contentResolver
        return mapOf(
            "calendars" to rows(resolver.query(CalendarContract.Calendars.CONTENT_URI, null, selection, args, "_id")),
            "events" to rows(resolver.query(CalendarContract.Events.CONTENT_URI, null, selection, args, "_id")),
            "raw_contacts" to rows(resolver.query(ContactsContract.RawContacts.CONTENT_URI, null, selection, args, "_id")),
        )
    }

    private fun rows(cursor: Cursor?): String = checkNotNull(cursor) { "provider query refused" }.use {
        val text = StringBuilder()
        while (it.moveToNext()) {
            for (column in 0 until it.columnCount) {
                val value = if (it.getType(column) == Cursor.FIELD_TYPE_BLOB) it.getBlob(column)?.let(::sha256) else it.getString(column)
                text.append(it.getColumnName(column)).append('=').append(value).append('\u0001')
            }
            text.append('\n')
        }
        sha256(text.toString().toByteArray())
    }

    private fun sha256(bytes: ByteArray) =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    // --- the visible page ---

    private fun webView(scenario: ActivityScenario<WebAppActivity>): WebView? {
        var view: WebView? = null
        scenario.onActivity { view = it.webViewForTesting }
        return view
    }

    private fun awaitTitle(view: WebView, title: String) {
        val script = "document.readyState === 'complete' ? document.title : null"
        await("the page titled \"$title\"") { if (evaluate(view, script) == title) true else null }
    }

    private fun evaluate(view: WebView, script: String): Any? {
        val answer = AtomicReference<String>()
        val latch = CountDownLatch(1)
        onMain { view.evaluateJavascript(script) { answer.set(it); latch.countDown() } }
        assertTrue("The page did not answer: $script", latch.await(15, TimeUnit.SECONDS))
        return JSONTokener(answer.get()).nextValue().takeIf { it != org.json.JSONObject.NULL }
    }

    /** One request on the Settings document's channel and its reply. */
    private fun settingsCommand(view: WebView, operation: String, args: String): JSONObject {
        // The channel admits only UUID request ids; any other id gets no reply at all.
        val id = UUID.randomUUID().toString()
        val raw = """{"version":1,"id":"$id","operation":"$operation","args":$args}"""
        assertEquals(true, evaluate(view, """
            (() => {
                const port = window.silentSuiteAndroidSettings
                if (!port) return false
                window.fixtureSettingsReplies ||= {}
                port.onmessage = event => { window.fixtureSettingsReplies[JSON.parse(event.data).id] = event.data }
                port.postMessage(${JSONObject.quote(raw)})
                return true
            })()
        """.trimIndent()))
        return JSONObject(await("the Settings channel reply") {
            evaluate(view, "window.fixtureSettingsReplies?.[${JSONObject.quote(id)}] ?? null") as? String
        })
    }

    // --- plumbing ---

    private fun <T> onMain(block: () -> T): T {
        val result = AtomicReference<Result<T>>()
        instrumentation.runOnMainSync { result.set(runCatching(block)) }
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

    private companion object {
        const val ORIGIN = "https://app.silentsuite.io"
        const val HOSTED_SERVER = "https://server.silentsuite.io/"
        /** Row sessions the fixture page reads as instructions (see background-refresh.js). */
        const val REPORT = "fixture-refresh-report"
        const val REPLAY = "fixture-refresh-replay"
        const val RELOAD = "fixture-refresh-reload"
        const val HOLD = "fixture-refresh-hold"
        const val TRANSFER = "fixture-refresh-transfer"
        const val INTERVAL_SECONDS = 3_600L
        val SETTLED = setOf(SystemSyncPolicy.Result.APPLIED, SystemSyncPolicy.Result.WAITING)
        /** Longer than the host's own timeout, so a hung run fails as "host_timeout", not here. */
        val RUN_TIMEOUT_MS = RefreshPolicy.HOST_TIMEOUT_MS + 15_000
    }
}
