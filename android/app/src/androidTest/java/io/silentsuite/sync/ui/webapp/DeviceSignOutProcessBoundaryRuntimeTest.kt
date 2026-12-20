/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import android.app.job.JobScheduler
import io.silentsuite.sync.DepartingSession
import io.silentsuite.sync.ServerSignOutRecords
import io.silentsuite.sync.ServerSignOutRetry
import io.silentsuite.sync.ui.ExactAccountIdentity
import java.io.File
import java.util.concurrent.atomic.AtomicReference
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * An interrupted device sign-out, across real app processes: run-registry-process-boundary.sh calls each method
 * in its own `am instrument` process after the app process is terminated, so each reader sees only what the
 * writer made durable, and the real Application start (DeviceSignOut.finishIfRowGone) runs in between.
 * The marker's web profile is a real ledger record and WebView profile where the WebView supports profiles;
 * the question itself is covered by DeviceSignOutRuntimeTest, so the "next start" steps check only durable state.
 */
@RunWith(AndroidJUnit4::class)
class DeviceSignOutProcessBoundaryRuntimeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = AccountManager.get(context)
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val fixture = context.getSharedPreferences("device-signout-boundary-fixture", Context.MODE_PRIVATE)
    private val name = "device-signout-boundary@example.invalid"
    private fun row(generation: String) = ExactAccountIdentity(App.accountType, name, generation)
    private fun marker(generation: String, notesClearing: Boolean = false) =
        DeviceSignOut.Marker(row(generation), "webapp-v2-boundary-$generation", 7, notesClearing)

    private fun addRow(generation: String, session: String? = null) {
        val account = Account(name, App.accountType)
        assertTrue(manager.addAccountExplicitly(account, null, null))
        for (adapter in ContentResolver.getSyncAdapterTypes().filter { it.accountType == account.type }) {
            ContentResolver.setSyncAutomatically(account, adapter.authority, false)
            ContentResolver.setIsSyncable(account, adapter.authority, 0)
        }
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_SETTINGS_VERSION,
            AccountSettings.CURRENT_VERSION.toString()))
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        manager.setUserData(account, AccountSettings.KEY_URI, "https://server.silentsuite.io/")
        if (session != null) manager.setUserData(account, AccountSettings.KEY_ETEBASE_SESSION, session)
    }

    private fun retryFile() = File(context.noBackupFilesDir, "server-sign-out.json")
    private val jobs get() = context.getSystemService(JobScheduler::class.java)!!

    @Test fun normalStartKeepsNoServerSignOutRetry() {
        // Every earlier removal had no readable logout credential: nothing stored, nothing scheduled.
        assertFalse(retryFile().exists())
        assertNull(jobs.getPendingJob(ServerSignOutRetry.JOB_ID))
    }

    /** A session in the SDK's saved form holding only [token] (hand-packed msgpack; no test library on device). */
    private fun readableSession(token: String): String {
        fun str(value: String) = value.toByteArray().let { b ->
            if (b.size < 32) byteArrayOf((0xa0 or b.size).toByte()) + b else byteArrayOf(0xd9.toByte(), b.size.toByte()) + b
        }
        val plain = byteArrayOf(0x81.toByte()) + str("authToken") + str(token)
        val sealed = io.silentsuite.sync.SessionBlob.seal(plain, 1)
        val outer = byteArrayOf(0x82.toByte()) + str("version") + byteArrayOf(1) + str("encryptedData") +
            byteArrayOf(0xc4.toByte(), sealed.size.toByte()) + sealed
        return java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(outer)
    }

    @Test fun explicitRemovalAgainstAClosedPortStoresTheRetry() {
        removeRowsQuietly()
        val token = "a".repeat(40)
        addRow("g7", session = readableSession(token))
        // Nothing listens on the discard port of this device: the immediate attempt cannot be confirmed.
        manager.setUserData(Account(name, App.accountType), AccountSettings.KEY_URI, "http://127.0.0.1:9/")
        assertTrue(DepartingSession.removeExplicitly(manager, Account(name, App.accountType), "g7"))
        assertEquals(DepartingSession.Outcome.RETRYING, DepartingSession.awaitOutcome(row("g7")))
        val stored = ServerSignOutRetry.decode(retryFile().readText()).single()
        assertEquals(row("g7"), stored.identity)
        assertEquals("Token $token", stored.authorization)
        assertEquals("http://127.0.0.1:9/api/v1/", stored.api)
        assertTrue(jobs.getPendingJob(ServerSignOutRetry.JOB_ID) != null)
    }

    @Test fun retryRecordsWrittenThenKilled() {
        // The record from the real removal path survived the killed process; it is kept as it is.
        val real = ServerSignOutRetry.decode(retryFile().readText()).single()
        assertEquals(row("g7"), real.identity)
        removeRowsQuietly()
        // A same-name sign-in of another generation, with its own live session and a leftover retry of its own.
        addRow("g9", session = "g9-live-session")
        val retained = ServerSignOutRecords.Record(row("g9"), "https://server.silentsuite.io/api/v1/",
            "Token retained-credential", System.currentTimeMillis() + ServerSignOutRecords.KEEP_MS)
        val json = JSONObject(ServerSignOutRetry.encode(listOf(real, retained)))
        json.getJSONArray("records").put(JSONObject().put("type", App.accountType).put("name", "malformed"))
        // On-device org.json: the round trip keeps both valid records and skips the malformed sibling.
        assertEquals(listOf(real, retained), ServerSignOutRetry.decode(json.toString()))
        assertEquals(emptyList<ServerSignOutRecords.Record>(), ServerSignOutRetry.decode("not json"))
        retryFile().writeText(json.toString())
        // The job is missing: the next real app start must schedule it again.
        jobs.cancel(ServerSignOutRetry.JOB_ID)
    }

    @Test fun nextStartSendsOnlyTheRemovedGenerationsCredential() {
        assertTrue(retryFile().exists())
        val job = jobs.getPendingJob(ServerSignOutRetry.JOB_ID)
        assertTrue(job != null && job.isPersisted && job.isPeriodic)
        val sent = mutableListOf<okhttp3.Request>()
        // Past the grace period, before the cutoff: both records reach the generation guard. The production
        // request is built; only its transport answers 401 here (cleartext to the closed port is not allowed).
        ServerSignOutRetry.clock = { System.currentTimeMillis() + 2 * 60_000L }
        try {
            ServerSignOutRetry.runPass(context, send = {
                sent += ServerSignOutRetry.request(it)!!
                ServerSignOutRecords.terminal(401)
            })
        } finally {
            ServerSignOutRetry.clock = System::currentTimeMillis
        }
        // Only g7's stored credential reaches its own logout endpoint; the same-name g9 is never sent.
        assertEquals(1, sent.size)
        assertEquals("Token " + "a".repeat(40), sent.single().header("Authorization"))
        assertEquals("http://127.0.0.1:9/api/v1/authentication/logout/", sent.single().url.toString())
        assertFalse(retryFile().exists())
        assertNull(jobs.getPendingJob(ServerSignOutRetry.JOB_ID))
        assertTrue(rowPresent("g9"))
        assertEquals("g9-live-session", manager.getUserData(Account(name, App.accountType), AccountSettings.KEY_ETEBASE_SESSION))
        removeRowsQuietly()
    }

    @Test fun refusedRemovalAndA401LeaveNoRetry() {
        removeRowsQuietly()
        val token = "b".repeat(40)
        addRow("g10", session = readableSession(token))
        manager.setUserData(Account(name, App.accountType), AccountSettings.KEY_URI, "https://server.silentsuite.io/")
        // A removal refused after the credential was read and stored: the row stays and its retry is dropped.
        DepartingSession.afterCapture = { throw IllegalStateException("refused") }
        try {
            assertFalse(DepartingSession.removeExplicitly(manager, Account(name, App.accountType), "g10"))
        } finally {
            DepartingSession.afterCapture = {}
        }
        assertTrue(rowPresent("g10"))
        assertFalse(ServerSignOutRetry.records(context).has(row("g10")))
        // The removal goes through and the server rejects the credential (401): the stored retry is dropped.
        val seen = mutableListOf<String?>()
        DepartingSession.sender = { seen += it.header("Authorization"); ServerSignOutRecords.terminal(401) }
        try {
            assertTrue(DepartingSession.removeExplicitly(manager, Account(name, App.accountType), "g10"))
            assertEquals(DepartingSession.Outcome.ENDED, DepartingSession.awaitOutcome(row("g10")))
        } finally {
            DepartingSession.sender = null
        }
        assertEquals(listOf<String?>("Token $token"), seen)
        assertFalse(ServerSignOutRetry.records(context).has(row("g10")))
        ServerSignOutRetry.runPass(context)
        assertFalse(retryFile().exists())
        assertNull(jobs.getPendingJob(ServerSignOutRetry.JOB_ID))
    }

    private fun rowPresent(generation: String) = manager.getAccountsByType(App.accountType).any {
        it.name == name && manager.getUserData(it, AccountSettings.KEY_CREATION_ID) == generation
    }

    private fun removeRowsQuietly() {
        for (account in manager.getAccountsByType(App.accountType).filter { it.name == name })
            manager.removeAccountExplicitly(account)
    }

    private fun <T> main(work: () -> T): T {
        val result = AtomicReference<Result<T>>()
        instrumentation.runOnMainSync { result.set(runCatching(work)) }
        return result.get().getOrThrow()
    }

    /**
     * Adds the row and enables its real web profile (ledger record and WebView profile), and returns the marker
     * naming it. On a WebView without profiles the marker keeps a placeholder name and only its fate is checked.
     */
    private fun addRowWithProfile(generation: String): DeviceSignOut.Marker {
        addRow(generation)
        WebAppActivity.assetsOverride = instrumentation.context.assets
        val enabled = try {
            main {
                if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) null else {
                    assertTrue("enable $generation; ${state()}", WebCalendar.get().enable(row(generation)))
                    val record = checkNotNull(WebCalendar.get().enabledProfile(row(generation)))
                    ProfileStore.getInstance().getOrCreateProfile(record.name)
                    record
                }
            }
        } finally {
            WebAppActivity.assetsOverride = null
        }
        // The process is killed after this step: wait until WebView has written the profile to its catalog.
        enabled?.let { awaitPersistedProfile(it.name) }
        val seeded = enabled?.let { DeviceSignOut.Marker(row(generation), it.name, it.generation) } ?: marker(generation)
        check(fixture.edit().putString(generation, seeded.profile).putLong("$generation-generation", seeded.generation)
            .putBoolean("$generation-real", enabled != null).commit())
        return seeded
    }

    private fun awaitPersistedProfile(profile: String, present: Boolean = true) {
        // Test-only read of Chromium WebView's preferences under the app data directory.
        val catalog = File(context.dataDir, "app_webview/pref_store")
        waitUntil("WebView to persist profile $profile as ${if (present) "present" else "deleted"}") {
            runCatching {
                val entries = JSONObject(catalog.readText()).getJSONObject("profile").getJSONArray("list")
                (0 until entries.length()).any { entries.getJSONObject(it).getString("name") == profile } == present
            }.getOrDefault(false)
        }
    }

    private fun seeded(generation: String) = DeviceSignOut.Marker(row(generation),
        checkNotNull(fixture.getString(generation, null)), fixture.getLong("$generation-generation", -1))

    private fun realProfile(generation: String) = fixture.getBoolean("$generation-real", false)

    /** No live (active or kept) ledger record of the seeded profile is left. */
    private fun profileDeparted(generation: String): Boolean = main {
        WebCalendar.get().records()!!.none {
            it.name == seeded(generation).profile && it.state != WebCalendarProfileState.DELETE
        }
    }

    private fun waitUntil(what: String, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 15_000
        while (SystemClock.uptimeMillis() < deadline && !predicate()) SystemClock.sleep(50)
        assertTrue("timed out: $what; ${state()}", predicate())
    }

    /** Durable state for a failure message: the marker, the rows and the ledger records of this name. */
    private fun state(): String = runCatching {
        val rows = manager.getAccountsByType(App.accountType).filter { it.name == name }
            .map { manager.getUserData(it, AccountSettings.KEY_CREATION_ID) }
        val read = { WebCalendar.get().records() }
        val records = (if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) read() else main(read))?.filter { it.owner?.name == name }
            ?.map { "${it.name}:${it.generation}:${it.state}:${it.owner?.creationId}" }
        "marker=${DeviceSignOut.readMarker(context)} rows=$rows records=$records"
    }.getOrElse { "state unreadable: $it" }

    @Test fun killAfterMarkerBeforeRemoval() {
        removeRowsQuietly()
        addRow("g1")
        assertTrue(DeviceSignOut.writeMarker(context, marker("g1")))
    }

    @Test fun nextStartKeepsRowAndMarkerAndForgetsTheWebPart() {
        // The row is still there, so the start removed nothing; the question is asked again, with the page's
        // part unknown (the review lived only in the earlier process).
        assertTrue(rowPresent("g1"))
        assertEquals(marker("g1"), DeviceSignOut.readMarker(context))
        assertNull(DeviceSignOut.review(row("g1")))
        DeviceSignOut.deleteMarker(context, row("g1"))
        removeRowsQuietly()
    }

    @Test fun killAfterRemovalBeforeProfileWipe() {
        removeRowsQuietly()
        assertTrue(DeviceSignOut.writeMarker(context, addRowWithProfile("g1")))
        assertTrue(manager.removeAccountExplicitly(Account(name, App.accountType)))
    }

    @Test fun nextStartFinishesCleanupOnlyForTheExactGeneration() {
        waitUntil("the start to finish the cleanup") { DeviceSignOut.readMarker(context) == null }
        assertFalse(rowPresent("g1"))
        if (realProfile("g1")) waitUntil("the g1 profile to be deleted") { profileDeparted("g1") }
        // Set up the next step: the marker of an old generation while a same-name row of another one, with its
        // own real profile, exists.
        addRowWithProfile("g2")
        assertTrue(DeviceSignOut.writeMarker(context, seeded("g1")))
    }

    @Test fun sameNameReplacementAfterKillIsNeverTouched() {
        waitUntil("the old generation's marker to go") { DeviceSignOut.readMarker(context) == null }
        assertTrue(rowPresent("g2"))
        if (realProfile("g2")) main {
            // The replacement's profile is not deleted (a cold start without the bundle may only keep it) and its
            // WebView storage stays.
            val record = WebCalendar.get().records()!!.single { it.name == seeded("g2").profile }
            assertEquals(row("g2"), record.owner)
            assertTrue(record.state != WebCalendarProfileState.DELETE)
            assertTrue(seeded("g2").profile in ProfileStore.getInstance().allProfileNames)
        }
        removeRowsQuietly()
        // The removed replacement's profile is now kept data under the same name, which would rightly block a new
        // profile for that name in the later steps: delete it as the user's review would.
        if (realProfile("g2")) main {
            val calendar = WebCalendar.get()
            calendar.reconcileRows()
            calendar.records()!!.filter { it.owner == row("g2") && it.state == WebCalendarProfileState.KEPT }
                .forEach { assertTrue(calendar.deleteKept(it.offer())) }
        }
    }

    @Test fun authenticatorAllowanceInOneProcessNeverRevokesFromAnother() {
        removeRowsQuietly()
        addRow("g3", session = "boundary-session")
        // No readable logout credential (SDK fallback): the allowance stores no retry, and this process ends
        // before any removal.
        DepartingSession.allowedRemoval(context, Account(name, App.accountType))
    }

    @Test fun killAfterNotesClearBeforeRemoval() {
        // The allowance of the previous process is gone: removing the row now starts no revocation.
        assertTrue(manager.removeAccountExplicitly(Account(name, App.accountType)))
        DepartingSession.settleObserved(manager)
        assertNull(DepartingSession.awaitOutcome(row("g3")))
        assertFalse(retryFile().exists())
        addRow("g4")
        assertTrue(DeviceSignOut.writeMarker(context, marker("g4", notesClearing = true)))
    }

    @Test fun nextStartKeepsTheRowAndTheNotesClearingMarker() {
        assertTrue(rowPresent("g4"))
        // The marker says the Notes clear may have run, so the question says Notes may be gone.
        assertEquals(true, DeviceSignOut.readMarker(context)?.notesClearing)
        DeviceSignOut.deleteMarker(context, row("g4"))
        removeRowsQuietly()
    }

    @Test fun killAfterProfileDeleteBeforeCleanup() {
        removeRowsQuietly()
        val marker = addRowWithProfile("g5")
        assertTrue(DeviceSignOut.writeMarker(context, marker))
        assertTrue(manager.removeAccountExplicitly(Account(name, App.accountType)))
        // The profile step (D5) completes; the process ends before the marker is deleted.
        assertTrue(DeviceSignOut.departProfile(context, marker))
        if (realProfile("g5")) assertTrue(profileDeparted("g5"))
        assertEquals(marker, DeviceSignOut.readMarker(context))
    }

    @Test fun nextStartFinishesCleanupWithoutWipingAgain() {
        waitUntil("the start to finish the cleanup") { DeviceSignOut.readMarker(context) == null }
        // No live ledger record of the marker's profile is left to wipe or reassign.
        assertTrue(profileDeparted("g5"))
        // This start deleted the profile; the process is killed next, so wait until WebView has written that.
        if (realProfile("g5")) awaitPersistedProfile(seeded("g5").profile, present = false)
    }

    @Test fun laterColdStartSeesProfileGoneAndDropsTheRecord() {
        assertNull(DeviceSignOut.readMarker(context))
        val profile = seeded("g5").profile
        waitUntil("the deletion record to be dropped") { main { WebCalendar.get().records()!!.none { it.name == profile } } }
        if (realProfile("g5")) assertFalse(main { profile in ProfileStore.getInstance().allProfileNames })
        assertFalse(rowPresent("g5"))
    }
}
