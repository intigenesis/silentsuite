/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.ContentValues
import android.os.Bundle
import android.os.SystemClock
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.syncadapter.EXTRA_FORCE_COLLECTION_REFRESH
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Mode
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Result
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.syncadapter.awaitSystemSync
import io.silentsuite.sync.syncadapter.putSyncMainIdentity
import io.silentsuite.sync.syncadapter.syncMainIdentity
import io.silentsuite.sync.syncadapter.syncRequestId
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import java.net.URI
import java.util.concurrent.CountDownLatch

class CalendarWakeRuntimeTest {
    @get:Rule val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
    )

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = AccountManager.get(context)
    private val policy = SystemSyncPolicy(context)
    private val generation = "calendar-wake-generation"
    private val authority = CalendarContract.AUTHORITY

    @Test fun turningOnInExperimentalEnrolsAndAnEncryptedWakeReachesTheCalendarAdapter() = withAccount { account ->
        val synced = calendar(account, "calendar-hidden-but-synced", visible = false, synced = true)
        calendar(account, "calendar-visible-not-synced", visible = true, synced = false)
        calendar(account, "calendar-from-a-hosted-source", visible = true, synced = true, hosted = true)
        calendar(account, "short", visible = true, synced = true)
        withFixture(account) { fixture ->
            assertFalse(fixture.connectorEnabled())
            fixture.turnOnThroughSettings()
            assertEquals("GET ", fixture.requests.first())
            val sent = requireNotNull(fixture.registration)
            assertEquals(setOf("endpoint", "p256dh", "auth", "collections"), sent.keys().asSequence().toSet())
            assertEquals("only calendars Android syncs, shown or not", synced, sent.getJSONArray("collections").let { list ->
                assertEquals(1, list.length())
                list.getString(0)
            })
            assertEquals(87, sent.getString("p256dh").length)
            assertEquals(22, sent.getString("auth").length)

            fixture.push("wake  ", registration = "A".repeat(22))
            fixture.push("wake")
            fixture.push("wake  ")
            awaitSystemSync("the wake to ask for a calendar sync") { fixture.dispatched.isNotEmpty() }
            fixture.settle()
            val extras = fixture.dispatched.single()
            assertEquals(SyncStatusStore(context).identity(account), syncMainIdentity(extras))
            assertNull(syncRequestId(extras))
            for (flag in listOf(ContentResolver.SYNC_EXTRAS_MANUAL, ContentResolver.SYNC_EXTRAS_EXPEDITED,
                ContentResolver.SYNC_EXTRAS_IGNORE_SETTINGS, ContentResolver.SYNC_EXTRAS_IGNORE_BACKOFF,
                ContentResolver.SYNC_EXTRAS_UPLOAD, EXTRA_FORCE_COLLECTION_REFRESH)) assertFalse(flag, extras.containsKey(flag))
            fixture.push("wake  ")
            awaitSystemSync("a second wake") { fixture.dispatched.size == 2 }
            assertTrue("Android can merge repeated wakes", sameExtras(extras, fixture.dispatched[1]))

            assertTrue(begin(account, extras))
            fixture.push("wake  ")
            awaitSystemSync("a wake after that sync started") { fixture.dispatched.size == 3 }
            assertFalse("Android would ignore a copy of a running sync", sameExtras(extras, fixture.dispatched[2]))
            assertTrue(begin(account, fixture.dispatched[2]))
        }
    }

    @Test fun turningOffNeedsNoNetworkPermissionOrAutomaticSyncAndStopsLaterWakes() = withAccount { account ->
        calendar(account, "calendar-aaaaaaaaaaaaaaaa")
        val previous = SystemSyncPolicy.permissionGrantedForTesting
        val obstacles = listOf(
            Obstacle("offline", { it.online = false }),
            Obstacle("automatic sync off", { automatic(account, false) }, { automatic(account, true) }),
            Obstacle("permission revoked", {
                SystemSyncPolicy.permissionGrantedForTesting = { permission -> permission != Manifest.permission.WRITE_CALENDAR }
            }, { SystemSyncPolicy.permissionGrantedForTesting = previous }),
            Obstacle("ntfy removed", { CalendarWake.pushAppForTesting = "io.silentsuite.absent" }),
            // Last: it stays paused.
            Obstacle("calendar paused", {
                assertNotEquals(Result.UNAVAILABLE, policy.setMode(account, generation, Type.CALENDAR, Mode.WEB_ONLY))
            }),
        )
        for (obstacle in obstacles) {
            val name = obstacle.name
            withFixture(account) { fixture ->
                fixture.turnOnThroughSettings()
                val before = fixture.id
                val extras = wakeExtras(account)
                try {
                    obstacle.start(fixture)
                    fixture.settings { scenario ->
                        awaitSystemSync("$name: the switch stays on and usable") {
                            fixture.switch(scenario) == Triple(true, true, true)
                        }
                        fixture.click(scenario)
                        awaitSystemSync("$name: the switch turns off") { !fixture.switch(scenario).first }
                    }
                    fixture.settle()
                    assertFalse(name, fixture.connectorEnabled())
                    // Online, Android may already have run the cleanup.
                    if (!fixture.online) assertEquals(name, before, fixture.id)
                } finally {
                    obstacle.undo()
                }
                assertFalse("$name: a request Android already accepted is refused", begin(account, extras))
                fixture.push("wake  ")
                fixture.settle()
                assertTrue(name, fixture.dispatched.isEmpty())
                fixture.online = true
                fixture.reconcile()
                assertNull("$name: the server registration is removed later", fixture.id)
                assertNull(fixture.record?.cleanupUntil)
            }
        }
    }

    @Test fun turningOffWhileStillEnrollingEndsIt() = withAccount { account ->
        calendar(account, "calendar-aaaaaaaaaaaaaaaa")
        withFixture(account) { fixture ->
            fixture.answering = false
            assertTrue(CalendarWake.turnOn(context, account, generation, WAKE_ORIGIN))
            fixture.settle()
            assertTrue(fixture.connectorEnabled())
            fixture.settings { scenario ->
                awaitSystemSync("the enrolling switch") { fixture.switch(scenario) == Triple(true, true, true) }
                fixture.click(scenario)
                awaitSystemSync("the switch to turn off") { !fixture.switch(scenario).first }
            }
            fixture.endpoint("$WAKE_ORIGIN/upAAAAbbbb1234?up=1")
            fixture.reconcile()
            assertEquals(WakePhase.OFF, fixture.record?.phase)
            assertTrue(fixture.requests.none { it.startsWith("PUT") })
        }
    }

    @Test fun aWakeIsCheckedAgainWhenTheAdapterStarts() = withAccount { account ->
        val extras = wakeExtras(account)
        assertFalse("never opted in", begin(account, extras))
        activeRecord(account)
        assertNull("an account without saved sync modes is covered too", manager.getUserData(account, SystemSyncPolicy.KEY))
        assertTrue(begin(account, extras))
        assertFalse("another authority", policy.begin(account, App.addressBooksAuthority, extras))
        assertFalse("another generation", begin(account, Bundle(extras).apply {
            putSyncMainIdentity(this, SyncStatusStore(context).identity(account, "replaced"))
        }))
        assertFalse("no identity", begin(account, Bundle().apply { putBoolean(EXTRA_CALENDAR_WAKE, true) }))

        automatic(account, false)
        assertFalse(begin(account, extras))
        assertFalse(CalendarWakeRequest.submit(context, account, generation))
        automatic(account, true)
        ContentResolver.setMasterSyncAutomatically(false)
        awaitSystemSync("master sync to turn off") { !ContentResolver.getMasterSyncAutomatically() }
        assertFalse(begin(account, extras))
        assertTrue("other runs are unaffected", begin(account, Bundle()))
        master(true)
        assertTrue(begin(account, extras))

        // Waiting while Android still runs another type's sync, such as Tasks after the account was added.
        val manual = policy.setInterval(account, generation, AccountSettings.SYNC_INTERVAL_MANUALLY)
        assertTrue("$manual", manual == Result.APPLIED || manual == Result.WAITING)
        assertFalse("manual only, from the moment it is saved", begin(account, extras))
        awaitSystemSync("manual only to settle") { policy.reconcile(account, generation) == Result.APPLIED }
        assertFalse("manual only", begin(account, extras))
        CalendarWake.store(context).turnOff(generation)
        assertFalse(begin(account, extras))
    }

    @Test fun androidMergesWakesAndRunsExactlyOneMoreSyncForThoseDuringARun() = withAccount { account ->
        activeRecord(account)
        CalendarWakeRuns(context, account).use { runs ->
            val finish = CountDownLatch(1)
            runs.hold = finish
            repeat(3) { assertTrue(CalendarWakeRequest.submit(context, account, generation)) }
            val first = runs.awaitStarted("the wake's sync", { runs.wakes }, 1)
            assertTrue(ContentResolver.isSyncActive(account, authority))
            repeat(3) { assertTrue(CalendarWakeRequest.submit(context, account, generation)) }
            SystemClock.sleep(2_000)
            assertEquals("one calendar sync at a time", 1, runs.wakes.size)
            assertTrue(first.thread.isAlive)
            // Another adapter of the new account may have listed the collections meanwhile, which this sync could reuse.
            runs.forgetListing()
            runs.hold = null
            finish.countDown()
            runs.awaitEnded("the first sync", first)
            assertTrue(runs.reachedServer(first))
            runs.awaitEnded("the follow-up", runs.awaitStarted("the follow-up", { runs.wakes }, 2))
            // Longer than the 10 seconds by which Android defers a sync that meets a running one.
            SystemClock.sleep(15_000)
            assertEquals("no more syncs than needed", 2, runs.wakes.size)
        }
    }

    @Test fun aWakeSyncFollowsWifiOnlyAndStartsNoNotesRun() = withAccount { account ->
        activeRecord(account)
        CalendarWakeRuns(context, account).use { runs ->
            fun wake(count: Int): CalendarWakeRuns.Run {
                assertTrue(CalendarWakeRequest.submit(context, account, generation))
                return runs.awaitStarted("wake $count", { runs.wakes }, count).also { runs.awaitEnded("wake $count", it) }
            }
            val settings = AccountSettings(context, account)
            settings.setSyncWiFiOnly(true)
            // A saved network name is never matched, so this does not depend on the emulator's network.
            settings.syncWifiOnlySSID = "calendar-wake-no-such-network"
            assertFalse("Wi-Fi only stops a wake's sync", runs.reachedServer(wake(1)))

            settings.syncWifiOnlySSID = null
            settings.setSyncWiFiOnly(false)
            assertTrue(AccountSettings.writeNotesEnabled(manager, account, true))
            val others = runs.others.size
            assertTrue("without it the same request syncs", runs.reachedServer(wake(2)))
            assertTrue("a wake right after a sync does not reuse its older list", runs.reachedServer(wake(3)))
            assertTrue(NotesSyncCoordinator.drainForTesting(10_000))
            assertEquals("only the wake ran", others, runs.others.size)
            assertEquals("a wake syncs calendars only", emptyList<String>(), runs.notes)

            ContentResolver.requestSync(account, authority, Bundle())
            runs.awaitEnded("an ordinary sync", runs.awaitStarted("an ordinary sync", { runs.others }, others + 1))
            assertTrue(NotesSyncCoordinator.drainForTesting(10_000))
            assertEquals("an ordinary automatic sync does start Notes", listOf(generation), runs.notes)
        }
    }

    @Test fun aReplacedAccountLosesItsRecordAndAnUnansweredEnrolmentContinuesAfterRestart() = withAccount { account ->
        calendar(account, "calendar-aaaaaaaaaaaaaaaa")
        withFixture(account) { fixture ->
            fixture.answering = false
            assertTrue(CalendarWake.turnOn(context, account, generation, WAKE_ORIGIN))
            fixture.settle()
            fixture.token = null
            fixture.answering = true
            // What App.onCreate runs after the process was killed between consent and the registration.
            CalendarWake.sweep(context)
            awaitSystemSync("the enrolment to continue") { fixture.record?.enrollment?.endpoint != null }
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "replacement"))
            CalendarWake.sweep(context)
            fixture.settle()
            assertNull(fixture.record)
            assertFalse(fixture.connectorEnabled())
        }
    }

    @Test fun savedRecordsAndMessagesReadBackAndUnknownOnesMeanOff() {
        val identity = ExactAccountIdentity("type", "name", "generation")
        val empty = WakeRecord(identity)
        val full = WakeRecord(identity, WakePhase.ACTIVE, WakeEnrollment("id", "instance", 5, "endpoint", "key", "auth",
            "challenge", true, listOf("a", "b"), 7), WAKE_ORIGIN, listOf("a"), 9, 3, WakeProblem.UNREACHABLE, true, true)
        for (record in listOf(empty, full, full.copy(phase = WakePhase.ENROLLING, cleanupUntil = null, problem = null,
            enrollment = WakeEnrollment("id", "instance", 5))))
            assertEquals(record, CalendarWakePreferences.decode(CalendarWakePreferences.encode(record)))
        val file = context.getSharedPreferences(CalendarWakePreferences.FILE, android.content.Context.MODE_PRIVATE)
        try {
            assertTrue(file.edit().putString("unreadable", "{").putString("moved", CalendarWakePreferences.encode(full))
                .putInt("number", 1).commit())
            val read = CalendarWakePreferences(context).read()
            for (key in listOf("unreadable", "moved", "number")) assertFalse(key, key in read)
        } finally {
            file.edit().remove("unreadable").remove("moved").remove("number").commit()
        }

        val id = "A".repeat(22)
        val code = "b".repeat(43)
        fun parse(text: String) = WakeMessage.parse(text.toByteArray())
        assertEquals(WakeMessage(true, id, code), parse("""{"v":1,"k":"verify","r":"$id","c":"$code"}"""))
        assertEquals(WakeMessage(false, id, code), parse("""{"v":1,"k":"wake  ","r":"$id","c":"$code","new":[1]}"""))
        for (version in listOf("1.5", "1.0", "\"1\"", "2", "true", "null")) {
            assertNull(version, parse("""{"v":$version,"k":"verify","r":"$id","c":"$code"}"""))
            assertEquals(version, WakeDiscovery.Unavailable,
                CalendarWakeHttp.discovered(JSONObject("""{"version":$version,"origin":"$WAKE_ORIGIN"}""")))
        }
        assertEquals(WakeDiscovery.Supported(WAKE_ORIGIN),
            CalendarWakeHttp.discovered(JSONObject("""{"version":1,"origin":"$WAKE_ORIGIN","new":true}""")))
        assertEquals(WakeDiscovery.Unavailable, CalendarWakeHttp.discovered(JSONObject("""{"origin":"$WAKE_ORIGIN"}""")))
        assertEquals(WakeDiscovery.Unavailable, CalendarWakeHttp.discovered(null))
        for (bad in listOf("", "[]", "wake", """{"k":"verify","r":"$id","c":"$code"}""",
            """{"v":1,"k":"wake","r":"$id","c":"$code"}""", """{"v":1,"k":"verify","r":"$id","c":"short"}""",
            """{"v":1,"k":"verify","r":"short","c":"$code"}""", """{"v":1,"k":"verify","r":"$id"}""",
            """{"v":1,"k":"verify","r":"$id","c":"$code","x":"${"y".repeat(5000)}"}""")) assertNull(bad.take(60), parse(bad))
    }

    private class Obstacle(val name: String, val start: (CalendarWakeFixture) -> Unit, val undo: () -> Unit = {})

    private fun wakeExtras(account: Account) = Bundle().apply {
        putBoolean(EXTRA_CALENDAR_WAKE, true)
        putSyncMainIdentity(this, SyncStatusStore(context).identity(account, generation))
    }

    private fun begin(account: Account, extras: Bundle): Boolean =
        policy.begin(account, authority, extras).also { if (it) SystemSyncPolicy.end() }

    @Suppress("DEPRECATION")
    private fun sameExtras(a: Bundle, b: Bundle) = a.keySet() == b.keySet() && a.keySet().all { a.get(it) == b.get(it) }

    private fun activeRecord(account: Account) {
        val store = CalendarWake.store(context)
        val identity = ExactAccountIdentity(account.type, account.name, generation)
        val enrollment = requireNotNull(store.begin(identity, WAKE_ORIGIN, listOf("calendar-aaaaaaaaaaaaaaaa")))
        assertTrue(store.observed(generation, enrollment.id, active = true, problem = null))
    }

    private fun automatic(account: Account, value: Boolean) {
        ContentResolver.setSyncAutomatically(account, authority, value)
        awaitSystemSync("automatic calendar sync to be $value") { ContentResolver.getSyncAutomatically(account, authority) == value }
    }

    private fun master(value: Boolean) {
        ContentResolver.setMasterSyncAutomatically(value)
        awaitSystemSync("master sync to be $value") { ContentResolver.getMasterSyncAutomatically() == value }
    }

    private fun calendar(account: Account, name: String, visible: Boolean = true, synced: Boolean = true, hosted: Boolean = false): String {
        val uri = Calendars.CONTENT_URI.buildUpon().appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(Calendars.ACCOUNT_NAME, account.name).appendQueryParameter(Calendars.ACCOUNT_TYPE, account.type).build()
        requireNotNull(context.contentResolver.insert(uri, ContentValues().apply {
            put(Calendars.ACCOUNT_NAME, account.name)
            put(Calendars.ACCOUNT_TYPE, account.type)
            put(Calendars.NAME, name)
            put(Calendars.CALENDAR_DISPLAY_NAME, name)
            put(Calendars.OWNER_ACCOUNT, account.name)
            put(Calendars.CALENDAR_COLOR, 0xff336699.toInt())
            put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_OWNER)
            put(Calendars.VISIBLE, if (visible) 1 else 0)
            put(Calendars.SYNC_EVENTS, if (synced) 1 else 0)
            if (hosted) put(Calendars.CAL_SYNC3, LocalCalendar.HOSTED_MARKER)
        }))
        return name
    }

    private fun withFixture(account: Account, block: (CalendarWakeFixture) -> Unit) =
        CalendarWakeFixture(context, account, generation).use(block)

    private fun withAccount(block: (Account) -> Unit) {
        val account = Account("calendar-wake-${System.nanoTime()}@example.invalid", App.accountType)
        val previousMaster = ContentResolver.getMasterSyncAutomatically()
        try {
            check(manager.addAccountExplicitly(account, null, null))
            AccountSettings.setUserData(manager, account, URI("https://sync.example.invalid"), account.name)
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
            check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
            ContentResolver.setIsSyncable(account, authority, 1)
            ContentResolver.setIsSyncable(account, App.addressBooksAuthority, 1)
            automatic(account, true)
            master(true)
            awaitSystemSync("Android's hourly calendar schedule") {
                ContentResolver.addPeriodicSync(account, authority, Bundle(), 3600)
                ContentResolver.getPeriodicSyncs(account, authority).any { it.period == 3600L }
            }
            assertTrue(CalendarWake.allows(context, account, generation))
            block(account)
        } finally {
            SystemSyncPolicy.end()
            CalendarWake.store(context).remove(generation)
            CalendarWake.applyComponentState(context)
            SyncStatusStore(context).clear(account)
            manager.removeAccountExplicitly(account)
            ContentResolver.setMasterSyncAutomatically(previousMaster)
        }
    }
}
