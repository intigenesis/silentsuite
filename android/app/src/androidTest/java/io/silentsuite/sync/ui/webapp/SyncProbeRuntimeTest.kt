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
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.setup.SharedSessionRows
import io.silentsuite.sync.utils.AndroidCompat
import org.json.JSONTokener
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

/**
 * The background sync probe's host on the device's real WebView and JobScheduler. The fixture
 * bundle (`src/androidTest/webapp-fixture`) supplies a `/sync-probe/` page that plays the probe
 * document's side of the protocol: with the row session [REPORT] it reports fixed counts, with
 * [HOLD] it keeps the run open until the host ends it. What the real document reads and parses
 * is covered by its own vitest suite; these tests cover the host's admission, lifecycle and
 * what it must leave untouched.
 *
 * A WebView without storage profiles (the API 29 emulator image) or without a provider cannot
 * run the probe; there the host must record "unavailable", which each test checks instead.
 */
@RunWith(AndroidJUnit4::class)
class SyncProbeRuntimeTest {
    @get:Rule val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
        Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS,
    )

    private val instrumentation get() = InstrumentationRegistry.getInstrumentation()
    private val context: Context get() = instrumentation.targetContext
    private val manager: AccountManager get() = AccountManager.get(context)
    private val added = LinkedHashMap<Account, String>()
    private val done = AtomicInteger()

    @Before
    fun setUp() {
        WebAppActivity.assetsOverride = instrumentation.context.assets
        onMain { EngineHost.forget(context) }
        assertNull("no probe run may be left from an earlier test", onMain { EngineHost.active })
    }

    @After
    fun tearDown() {
        var failure: Throwable? = null
        fun attempt(block: () -> Unit) {
            try { block() } catch (t: Throwable) { if (failure == null) failure = t }
        }
        EngineHost.webViewFailsForTesting = false
        WebCalendar.webViewProviderOverride = null
        attempt { SyncProbeSwitch.set(context, false) }
        attempt { onMain { EngineHost.forget(context) } }
        attempt { instrumentation.waitForIdleSync() }
        attempt { deleteHomeProfiles() }
        WebAppActivity.assetsOverride = null
        for ((account, creationId) in added) attempt {
            if (account !in manager.getAccountsByType(account.type)) return@attempt
            // A test may have replaced the row; remove it as the row it added.
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, creationId))
            val removed = CountDownLatch(1)
            AndroidCompat.removeAccount(manager, account) { removed.countDown() }
            assertTrue("Timed out removing ${account.name}", removed.await(10, TimeUnit.SECONDS))
        }
        failure?.let { throw it }
    }

    @Test
    fun aDeliveredJobRunsOnceAndTheNextRunContinuesFromTheProbesOwnCursor() {
        val account = addSharedRow("delivered", REPORT)
        val row = identity(account)
        val jobs = checkNotNull(context.getSystemService(JobScheduler::class.java))
        withSchedulableRow(account) {
            assertNull("the switch is off by default", pendingJob(jobs))
            SyncProbeSwitch.set(context, true)
            val job = checkNotNull(pendingJob(jobs)) { "switching on schedules one job" }
            assertTrue(job.isPeriodic)
            assertEquals(TimeUnit.SECONDS.toMillis(SYNC_INTERVAL_SECONDS), job.intervalMillis)

            // The system may also deliver the new job on its own, so a delivery adds at least one
            // run. The fixture page counts the cursor it is handed back: with each run logged once
            // and starting from the one before, the cursor equals the number of runs.
            deliverJob()
            val first = awaitDeliveredRuns(row, 1)
            if (!probeSupported()) {
                assertEquals(setOf("unavailable"), first.runs.mapTo(HashSet()) { it.code })
                return@withSchedulableRow
            }
            assertEquals(setOf("ok"), first.runs.mapTo(HashSet()) { it.code })
            assertEquals(FIXTURE_COUNTS, first.runs.last().counts)
            assertEquals(mapOf(CURSOR_UID to "run-${first.runs.size}"), first.cursors)
            assertNothingLeftOfTheRun(row)

            deliverJob()
            val next = awaitDeliveredRuns(row, first.runs.size + 1)
            assertEquals(setOf("ok"), next.runs.mapTo(HashSet()) { it.code })
            assertEquals(mapOf(CURSOR_UID to "run-${next.runs.size}"), next.cursors)
            assertNothingLeftOfTheRun(row)

            SyncProbeSwitch.set(context, false)
            await("switching off to cancel the job and delete the log") {
                if (pendingJob(jobs) == null && !logFile().exists()) true else null
            }
            Unit
        }
    }

    @Test
    fun aDeliveredJobFollowsTheRowsCurrentScheduleAndWifiRules() {
        val account = addSharedRow("rules", REPORT)
        val row = identity(account)
        val jobs = checkNotNull(context.getSystemService(JobScheduler::class.java))
        val settings = AccountSettings(context, account)
        withSchedulableRow(account) {
            // Wi-Fi only with a saved network name, which can never be matched, for the whole test:
            // no delivery, the system's own included, may run.
            settings.setSyncWiFiOnly(true)
            settings.syncWifiOnlySSID = "probe-fixture"
            SyncProbeSwitch.set(context, true)
            assertTrue("the job must survive a reboot", checkNotNull(pendingJob(jobs)).isPersisted)
            assertEquals(SyncProbePolicy.Delivery.SKIP, deliverJobAndAwaitDecision())
            assertNotNull("a skipped delivery keeps the job", pendingJob(jobs))

            // Another interval after scheduling: the delivery replaces the job instead of running.
            // Only a delivery reschedules, so the new job proves it, whether this delivery or the
            // system's own one made it (after which this one may find nothing left to change).
            storePeriodicSync(account, 2 * SYNC_INTERVAL_SECONDS)
            shell(runJobCommand())
            await("the job to follow the new interval") {
                if (pendingJob(jobs)?.intervalMillis == TimeUnit.SECONDS.toMillis(2 * SYNC_INTERVAL_SECONDS)) true else null
            }

            // Manual sync after scheduling: the delivery cancels the job.
            ContentResolver.setSyncAutomatically(account, CalendarContract.AUTHORITY, false)
            shell(runJobCommand())
            await("the job to be cancelled") { if (pendingJob(jobs) == null) true else null }
            assertNull(onMain { EngineHost.active })
            assertTrue(log(row).runs.isEmpty())
        }
    }

    @Test
    fun aPausedOrStoppedWebActivityKeepsTheProbeFromStartingUntilItIsDestroyed() {
        val account = addSharedRow("paused", REPORT)
        val row = identity(account)
        launchWebHome(account).use { scenario ->
            for (state in listOf(Lifecycle.State.STARTED, Lifecycle.State.CREATED)) {
                scenario.moveToState(state)
                assertEquals(SyncProbePolicy.Start.WEB_ACTIVITY_ALIVE, startRun())
                assertNull(onMain { EngineHost.active })
            }
        }
        assertTrue(log(row).runs.isEmpty())
        assertFalse(probeProfileExists(row))
        assertEquals(SyncProbePolicy.Start.RUN, startRun())
        val run = awaitRuns(row, 1).single()
        assertEquals(if (probeSupported()) "ok" else "unavailable", run.code)
        assertNothingLeftOfTheRun(row)
    }

    @Test
    fun aWebActivityStartingMidRunCancelsTheRunAndLeavesNothingBehind() {
        val account = addSharedRow("mid-run", HOLD)
        val row = identity(account)
        if (!probeSupported()) return assertUnavailableRun(row)
        assertEquals(SyncProbePolicy.Start.RUN, startRun())
        awaitAdopted()
        launchWebHome(account).use {
            assertEquals("cancelled", awaitRuns(row, 1).single().code)
            assertNothingLeftOfTheRun(row)
            assertEquals(SyncProbePolicy.Start.WEB_ACTIVITY_ALIVE, startRun())
        }
    }

    @Test
    fun aKilledRendererEndsTheRunOnceWithoutTakingTheAppDown() {
        val account = addSharedRow("renderer-gone", HOLD)
        val row = identity(account)
        if (!probeSupported()) return assertUnavailableRun(row)
        assertEquals(SyncProbePolicy.Start.RUN, startRun())
        val run = awaitAdopted()
        val destroyed = onMain { EngineHost.viewsDestroyedForTesting }
        // The system kills a background renderer under memory pressure; terminate() is that death on demand.
        // Unhandled, it would end this process and the test with it.
        assertNotNull("the probe view needs its own renderer process", onMain { run.view?.webViewRenderProcess })
        assertTrue(onMain { checkNotNull(run.view?.webViewRenderProcess).terminate() })
        assertEquals("renderer_gone", awaitRuns(row, 1).single().code)
        assertNothingLeftOfTheRun(row)
        assertEquals(1, done.get())
        assertEquals(destroyed + 1, onMain { EngineHost.viewsDestroyedForTesting })
        assertNull(onMain { run.view })
        // The next run starts as usual.
        assertEquals(SyncProbePolicy.Start.RUN, startRun())
        awaitAdopted()
        onMain { EngineHost.cancelRun() }
        assertEquals("cancelled", awaitRuns(row, 2).last().code)
    }

    @Test
    fun aLateCallbackAfterSignOutIsIgnoredAndLeavesNoLogTokenOrProfile() {
        val account = addSharedRow("signed-out", HOLD)
        val row = identity(account)
        if (!probeSupported()) return assertUnavailableRun(row)
        SyncProbeLog(logFile()).append(row, earlierRun(), mapOf(CURSOR_UID to "run-7"))
        assertEquals(SyncProbePolicy.Start.RUN, startRun())
        val run = awaitAdopted()
        // Sign-out ends the probe from its own worker thread.
        thread { EngineHost.forget(context) }.join()
        await("sign-out to end the run") { if (onMain { EngineHost.active } == null) true else null }
        assertFalse(logFile().exists())
        assertEquals(1, done.get())

        // A timeout, a page report or the system stopping the job after sign-out changes nothing.
        onMain {
            run.finish("ok", cursors = mapOf(CURSOR_UID to "run-8"))
            EngineHost.cancelRun()
        }
        instrumentation.waitForIdleSync()
        assertFalse(logFile().exists())
        assertEquals(1, done.get())
        assertNothingLeftOfTheRun(row)
    }

    @Test
    fun anAccountReplacedBeforeOrDuringARunKeepsNoSessionOrLog() {
        val account = addSharedRow("replaced", HOLD)
        val row = identity(account)
        if (!probeSupported()) return assertUnavailableRun(row)

        // During the run: replacing the row (removed, then added again as another row) ends the
        // held run by itself, well before the host's timeout, and the replaced row's log goes with it.
        SyncProbeLog(logFile()).append(row, earlierRun(), null)
        assertEquals(SyncProbePolicy.Start.RUN, startRun())
        awaitAdopted()
        readdRow(account, "replacement-row", HOLD)
        await("the replacement to end the run") { if (onMain { EngineHost.active } == null) true else null }
        assertFalse(logFile().exists())
        assertEquals(1, done.get())
        assertNothingLeftOfTheRun(row)
        readdRow(account, row.creationId, HOLD)

        // Before adoption: the page asks after the replacement and receives no session.
        SyncProbeLog(logFile()).append(row, earlierRun(), null)
        val decision = onMain {
            EngineHost.start(context, switchOn = true) { done.incrementAndGet() }.also { replaceRow(account) }
        }
        assertEquals(SyncProbePolicy.Start.RUN, decision)
        await("the refused run to end") { if (onMain { EngineHost.active } == null) true else null }
        assertFalse(logFile().exists())
        assertNothingLeftOfTheRun(row)
        assertEquals(2, done.get())
    }

    @Test
    fun aRunAfterProcessDeathStartsCleanAndContinuesFromTheKeptCursor() {
        val account = addSharedRow("process-death", REPORT)
        val row = identity(account)
        if (!probeSupported()) return assertUnavailableRun(row)
        // A process that died mid-run leaves its profile and the log of earlier runs on disk;
        // the token and the run lived in memory only. A test cannot kill its own process, so it
        // recreates that state and lets a new run start from it.
        onMain {
            ProfileStore.getInstance().getOrCreateProfile(probeProfile(row)).cookieManager
                .setCookie(ORIGIN, "leftover=1; Secure; Max-Age=3600")
        }
        await("the leftover cookie to be stored") { if (probeProfileHasCookies(row)) true else null }
        SyncProbeLog(logFile()).append(row, earlierRun(), mapOf(CURSOR_UID to "run-4"))
        assertEquals(SyncProbePolicy.Start.RUN, startRun())
        assertEquals(listOf("cancelled", "ok"), awaitRuns(row, 2).map { it.code })
        assertEquals(mapOf(CURSOR_UID to "run-5"), log(row).cursors)
        assertNothingLeftOfTheRun(row)
    }

    @Test
    fun aMissingOrFailingWebViewRecordsUnavailableWithoutACrash() {
        val account = addSharedRow("no-webview", REPORT)
        val row = identity(account)
        val destroyed = onMain { EngineHost.viewsDestroyedForTesting }
        val cases = listOf<() -> Unit>(
            { WebCalendar.webViewProviderOverride = false },
            // The view is built, then fails before its profile is set.
            { EngineHost.webViewFailsForTesting = true },
        )
        for ((index, case) in cases.withIndex()) {
            try {
                case()
                assertEquals(SyncProbePolicy.Start.RUN, startRun())
                assertEquals("unavailable", awaitRuns(row, index + 1).last().code)
                assertNothingLeftOfTheRun(row)
            } finally {
                WebCalendar.webViewProviderOverride = null
                EngineHost.webViewFailsForTesting = false
            }
        }
        assertEquals(2, done.get())
        // Without a provider no view is built; the view that failed after it was built is destroyed.
        // A WebView without profiles is refused before any view, so there neither builds one.
        assertEquals(destroyed + if (probeSupported()) 1 else 0, onMain { EngineHost.viewsDestroyedForTesting })
    }

    @Test
    fun aForegroundPageHasNoProbeChannelAndCannotLoadTheProbeDocument() {
        val account = addSharedRow("foreground", REPORT)
        val row = identity(account)
        launchWebHome(account).use { scenario ->
            val view = webView(scenario)
            if (view == null) {
                // A WebView without profiles shows a message instead of a page: nothing to ask.
                assertFalse(probeSupported())
                return@use
            }
            awaitTitle(view, "fixture start")
            assertEquals("undefined", evaluate(view, "typeof window.silentsuiteProbe"))
            onMain { view.loadUrl("$ORIGIN${EngineHost.PROBE_PATH}#t=${"A".repeat(43)}") }
            awaitTitle(view, "fixture not found")
            assertEquals("undefined", evaluate(view, "typeof window.fixtureSyncProbe"))
            assertEquals("undefined", evaluate(view, "typeof window.silentsuiteProbe"))
        }
        assertNull(onMain { EngineHost.active })
        assertTrue(log(row).runs.isEmpty())
        assertFalse(logFile().exists())
    }

    @Test
    fun aRunLeavesTheOfflineCopyQueueReminderScheduleAndProviderRowsByteIdentical() {
        val account = addSharedRow("untouched", REPORT)
        val row = identity(account)
        if (!probeSupported()) return assertUnavailableRun(row)
        // The offline copy and the edit queue live in the page storage of the row's web-home profile.
        launchWebHome(account).use { scenario ->
            val view = checkNotNull(webView(scenario))
            awaitTitle(view, "fixture start")
            evaluate(view, "window.fixture.store('offline-copy-and-queue')")
        }
        val reminders = ReminderStorage(context, "sync-probe-fixture-${System.nanoTime()}", "TASKS")
        try {
            reminders.createKey()
            reminders.save(ReminderSchedule(modeRevision = 1L))
            seedProviderRows(account)
            // The run's own profile is new: wiped by the run, deleted by a later process.
            val existing = profileDirs()
            val before = stableSnapshot(account, existing)
            assertTrue("the web-home profile storage must be on disk", before.keys.any { it.startsWith("webview/") })
            assertTrue("the reminder schedule must be on disk", before.keys.any { it.startsWith("noBackup/") })

            assertEquals(SyncProbePolicy.Start.RUN, startRun())
            assertEquals("ok", awaitRuns(row, 1).single().code)
            assertNothingLeftOfTheRun(row)
            val after = snapshot(account, existing)
            assertEquals("changed or added: " + (after.keys + before.keys).filter { before[it] != after[it] }, before, after)
        } finally {
            reminders.clear()
            reminders.destroyKey()
        }
    }

    // --- the probe ---

    private fun probeSupported(): Boolean = onMain {
        WebCalendar.webViewProviderPresent(context) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) &&
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
    }

    private fun startRun(): SyncProbePolicy.Start = onMain {
        EngineHost.start(context, switchOn = true) { done.incrementAndGet() }
    }

    private fun awaitAdopted(): EngineHost.Run = await("the probe page to adopt the session") {
        onMain { EngineHost.active }?.takeIf { onMain { it.adopted } }
    }

    private fun assertUnavailableRun(row: ExactAccountIdentity) {
        assertEquals(SyncProbePolicy.Start.RUN, startRun())
        assertEquals("unavailable", awaitRuns(row, 1).single().code)
        assertNothingLeftOfTheRun(row)
    }

    /**
     * After every run: no run object and its disposable profile wiped. WebView refuses to delete
     * a profile this process has loaded, so the host deletes it at the first run of a later
     * process; a test cannot end its own process, so it checks the wipe.
     */
    private fun assertNothingLeftOfTheRun(row: ExactAccountIdentity) {
        await("the run to end") { if (onMain { EngineHost.active } == null) true else null }
        await("the probe profile to be wiped") { if (!probeProfileHasCookies(row) && probeProfileOrigins(row).isEmpty()) true else null }
    }

    private fun logFile(): File = EngineHost.logFile(context)

    private fun log(row: ExactAccountIdentity) = SyncProbeLog(logFile()).read(row)

    private fun awaitRuns(row: ExactAccountIdentity, count: Int): List<SyncProbeLog.Run> =
        await("$count probe run(s) in the log", RUN_TIMEOUT_MS) {
            if (onMain { EngineHost.active } == null) log(row).runs.takeIf { it.size >= count } else null
        }.also { assertEquals(count, it.size) }

    /** The log once no run is active and it holds at least [count] runs, read in one piece. */
    private fun awaitDeliveredRuns(row: ExactAccountIdentity, count: Int): SyncProbeLog.State =
        await("at least $count probe run(s) in the log", RUN_TIMEOUT_MS) {
            if (onMain { EngineHost.active } == null) log(row).takeIf { it.runs.size >= count } else null
        }

    private fun earlierRun() = SyncProbeLog.Run(1L, "cancelled", 1L, 1L, SyncProbeLog.zeroCounts())

    /** The host's profile name for [row]: the prefix of EngineHost plus the log's row key. */
    private fun probeProfile(row: ExactAccountIdentity) = "webapp-probe-" + SyncProbeLog.rowKey(row)

    private fun probeProfileExists(row: ExactAccountIdentity): Boolean = onMain {
        WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) &&
            probeProfile(row) in ProfileStore.getInstance().allProfileNames
    }

    private fun probeProfileHasCookies(row: ExactAccountIdentity): Boolean = probeProfileExists(row) && onMain {
        ProfileStore.getInstance().getProfile(probeProfile(row))?.cookieManager?.hasCookies() == true
    }

    /** The origins with page storage in the probe profile (none when it does not exist). */
    private fun probeProfileOrigins(row: ExactAccountIdentity): Map<*, *> {
        if (!probeProfileExists(row)) return emptyMap<Any, Any>()
        val origins = AtomicReference<Map<*, *>>()
        val latch = CountDownLatch(1)
        onMain {
            val storage = ProfileStore.getInstance().getProfile(probeProfile(row))?.webStorage
            if (storage == null) { origins.set(emptyMap<Any, Any>()); latch.countDown() }
            else storage.getOrigins { origins.set(it.orEmpty()); latch.countDown() }
        }
        assertTrue("WebView did not list the probe profile's storage", latch.await(15, TimeUnit.SECONDS))
        return origins.get()
    }

    private fun pendingJob(jobs: JobScheduler) = jobs.allPendingJobs.firstOrNull { it.id == SyncProbeSwitch.JOB_ID }

    private fun dataDir() = File(context.applicationInfo.dataDir)

    /** Delivers the scheduled job now through JobScheduler, as the system would. */
    private fun deliverJob() {
        val output = shell(runJobCommand())
        assertTrue("the system must deliver the job: $output", output.contains("Running job", ignoreCase = true))
    }

    private fun runJobCommand() = "cmd jobscheduler run -f ${context.packageName} ${SyncProbeSwitch.JOB_ID}"

    /** Delivers the job and returns the decision the delivery made (or one the system's own delivery made meanwhile). */
    private fun deliverJobAndAwaitDecision(): SyncProbePolicy.Delivery {
        SyncProbeSwitch.lastDeliveryForTesting = null
        deliverJob()
        return await("the delivery to decide") { SyncProbeSwitch.lastDeliveryForTesting }
    }

    private fun shell(command: String): String {
        val descriptor = instrumentation.uiAutomation.executeShellCommand(command)
        return ParcelFileDescriptor.AutoCloseInputStream(descriptor).use { it.readBytes().toString(Charsets.UTF_8) }
    }

    /**
     * The job follows the account's calendar sync interval. Android keeps a periodic sync only
     * while global sync is on, so it is on just while the schedule registers (repeated until it
     * shows, as the account may still be new to the sync manager) and off for the test itself,
     * so the inherited adapters do not run for the fixture row. The stored schedule stays.
     */
    private fun withSchedulableRow(account: Account, test: () -> Unit) {
        val master = ContentResolver.getMasterSyncAutomatically()
        val authority = CalendarContract.AUTHORITY
        try {
            ContentResolver.setMasterSyncAutomatically(false)
            ContentResolver.setIsSyncable(account, authority, 1)
            ContentResolver.setSyncAutomatically(account, authority, true)
            storePeriodicSync(account, SYNC_INTERVAL_SECONDS)
            test()
        } finally {
            SyncProbeSwitch.set(context, false)
            ContentResolver.removePeriodicSync(account, authority, Bundle())
            ContentResolver.setSyncAutomatically(account, authority, false)
            ContentResolver.setIsSyncable(account, authority, 0)
            ContentResolver.setMasterSyncAutomatically(master)
        }
    }

    /** Stores the row's calendar sync interval, with global sync on just while it registers (see [withSchedulableRow]). */
    private fun storePeriodicSync(account: Account, seconds: Long) {
        val authority = CalendarContract.AUTHORITY
        ContentResolver.setMasterSyncAutomatically(true)
        try {
            await("the periodic sync to be stored") {
                ContentResolver.addPeriodicSync(account, authority, Bundle(), seconds)
                if (ContentResolver.getPeriodicSyncs(account, authority).singleOrNull()?.period == seconds) true else null
            }
        } finally {
            ContentResolver.setMasterSyncAutomatically(false)
        }
    }

    // --- accounts ---

    /** A committed shared row with a web-home choice: the only kind the probe runs for. */
    private fun addSharedRow(prefix: String, session: String): Account {
        val account = Account("webapp-probe-$prefix-${System.nanoTime()}@example.invalid", App.accountType)
        val row = addRow(account, "$prefix-row", session)
        onMain {
            val calendar = WebCalendar.get()
            if (calendar.availability(row) == WebCalendar.Availability.AVAILABLE) check(calendar.enable(row))
        }
        return account
    }

    /** Adds [account] as a committed shared row with [creationId]; [added] keeps the first one for tearDown. */
    private fun addRow(account: Account, creationId: String, session: String): ExactAccountIdentity {
        check(manager.addAccountExplicitly(account, null, null)) { "could not add ${account.name}" }
        added.putIfAbsent(account, creationId)
        ContentResolver.getSyncAdapterTypes()
            .filter { it.accountType == account.type }
            .forEach { adapter ->
                ContentResolver.setSyncAutomatically(account, adapter.authority, false)
                ContentResolver.setIsSyncable(account, adapter.authority, 0)
                ContentResolver.removePeriodicSync(account, adapter.authority, Bundle())
            }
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
        assertEquals("the fixture row must be the only eligible one", listOf(row), EngineHost.eligibleRows(context))
        return row
    }

    /** A real row replacement: the account is removed, then added again as the row [creationId]. */
    private fun readdRow(account: Account, creationId: String, session: String) {
        val removed = CountDownLatch(1)
        AndroidCompat.removeAccount(manager, account) { removed.countDown() }
        assertTrue("Timed out removing ${account.name}", removed.await(10, TimeUnit.SECONDS))
        addRow(account, creationId, session)
    }

    private fun identity(account: Account) = ExactAccountIdentity(account.type, account.name, checkNotNull(added[account]))

    private fun replaceRow(account: Account) =
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "replacement-row"))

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

    // --- what the probe must not touch ---

    private fun seedProviderRows(account: Account) {
        val resolver = context.contentResolver
        fun asAdapter(uri: Uri) = uri.buildUpon()
            .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_NAME, account.name)
            .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_TYPE, account.type).build()
        val calendar = checkNotNull(resolver.insert(asAdapter(CalendarContract.Calendars.CONTENT_URI), ContentValues().apply {
            put(CalendarContract.Calendars.ACCOUNT_NAME, account.name)
            put(CalendarContract.Calendars.ACCOUNT_TYPE, account.type)
            put(CalendarContract.Calendars.NAME, "probe-fixture")
            put(CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, "Probe fixture")
            put(CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL, CalendarContract.Calendars.CAL_ACCESS_OWNER)
            put(CalendarContract.Calendars.OWNER_ACCOUNT, account.name)
            put(CalendarContract.Calendars.CALENDAR_TIME_ZONE, "UTC")
        }))
        checkNotNull(resolver.insert(asAdapter(CalendarContract.Events.CONTENT_URI), ContentValues().apply {
            put(CalendarContract.Events.CALENDAR_ID, calendar.lastPathSegment!!.toLong())
            put(CalendarContract.Events.TITLE, "Probe fixture event")
            put(CalendarContract.Events.DTSTART, 1_800_000_000_000L)
            put(CalendarContract.Events.DTEND, 1_800_003_600_000L)
            put(CalendarContract.Events.EVENT_TIMEZONE, "UTC")
        }))
        checkNotNull(resolver.insert(ContactsContract.RawContacts.CONTENT_URI.buildUpon()
            .appendQueryParameter(ContactsContract.CALLER_IS_SYNCADAPTER, "true").build(), ContentValues().apply {
            put(ContactsContract.RawContacts.ACCOUNT_NAME, account.name)
            put(ContactsContract.RawContacts.ACCOUNT_TYPE, account.type)
            put(ContactsContract.RawContacts.SOURCE_ID, "probe-fixture")
        }))
    }

    /** [snapshot] once it reads the same twice in a row: providers and WebView settle writes after the fact. */
    private fun stableSnapshot(account: Account, profiles: Set<String>): Map<String, String> {
        var last = snapshot(account, profiles)
        return await("the stores to settle", 30_000) {
            Thread.sleep(1_500)
            val next = snapshot(account, profiles)
            if (next == last) next else { last = next; null }
        }
    }

    /**
     * Hashes of every stored byte the probe must leave alone: the WebView profile directories
     * in [profiles] (those that exist before the run; the web home's holds the offline copy and
     * the queue), the reminder schedule files and their preferences, and the row's calendar and
     * contact provider rows.
     */
    private fun snapshot(account: Account, profiles: Set<String>): Map<String, String> {
        val result = sortedMapOf<String, String>()
        val webview = webviewDir()
        for (profile in profileDirs().filter { it in profiles }) hashTree(File(webview, profile), "webview/$profile", result)
        context.noBackupFilesDir.listFiles().orEmpty()
            .filter { !it.name.startsWith(SyncProbeLog.FILE_NAME) }
            .forEach { hashTree(it, "noBackup/${it.name}", result) }
        val reminderPrefs = File(dataDir(), "shared_prefs/local-reminders.xml")
        if (reminderPrefs.exists()) result["prefs/local-reminders.xml"] = sha256(reminderPrefs.readBytes())
        val selection = "account_name=? AND account_type=?"
        val args = arrayOf(account.name, account.type)
        val resolver = context.contentResolver
        result["provider/calendars"] = rows(resolver.query(CalendarContract.Calendars.CONTENT_URI, null, selection, args, "_id"))
        result["provider/events"] = rows(resolver.query(CalendarContract.Events.CONTENT_URI, null, selection, args, "_id"))
        result["provider/raw_contacts"] = rows(resolver.query(ContactsContract.RawContacts.CONTENT_URI, null, selection, args, "_id"))
        return result
    }

    private fun webviewDir() = File(dataDir(), "app_webview")

    /** WebView profile directories, recognised by the page storage inside, whatever WebView names them. */
    private fun profileDirs(): Set<String> = webviewDir().let { webview ->
        webview.walkTopDown().maxDepth(3)
            .filter { dir -> dir.isDirectory && PAGE_STORAGE.any { File(dir, it).exists() } }
            .mapTo(sortedSetOf<String>()) { it.relativeTo(webview).path }
    }

    private fun hashTree(file: File, path: String, into: MutableMap<String, String>) {
        if (file.isDirectory) file.listFiles().orEmpty().forEach { hashTree(it, "$path/${it.name}", into) }
        else into[path] = sha256(file.readBytes())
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
        /** Row sessions the fixture page reads as instructions (see the class comment). */
        const val REPORT = "fixture-probe-report"
        const val HOLD = "fixture-probe-hold"
        const val CURSOR_UID = "fixture-collection"
        const val SYNC_INTERVAL_SECONDS = 3_600L
        val PAGE_STORAGE = listOf("Local Storage", "IndexedDB", "Cookies")
        /** Longer than the host's own timeout, so a hung run fails as "host_timeout", not here. */
        val RUN_TIMEOUT_MS = SyncProbePolicy.HOST_TIMEOUT_MS + 15_000
        val FIXTURE_COUNTS = listOf(
            SyncProbePolicy.Counts(1, 2, 300, 0),
            SyncProbePolicy.Counts(1, 1, 100, 1),
            SyncProbePolicy.Counts(0, 0, 0, 0),
        )
    }
}
