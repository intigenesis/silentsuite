/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui

import io.silentsuite.sync.notes.edit.PendingNotesStore.DiscardOutcome
import io.silentsuite.sync.notes.edit.UnsyncedNotes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The device sign-out of the web home: order of its steps, its refusals and its retry. */
class DeviceSignOutCoordinatorTest {
    private val main = ExactAccountIdentity("io.silentsuite", "a@example.com", "gen-1")
    private val nothing = UnsyncedNotes(0, 0, unreadable = false)

    private inner class Fake : CurrentAccountSignOutCoordinator.Seams, CurrentAccountSignOutCoordinator.DeviceSeams {
        val log = mutableListOf<String>()
        var present = true
        var removes = true
        var keys: Set<String>? = emptySet()
        var markerWritable = true
        var departs = true
        var sessionsEnded = true
        var departing: io.silentsuite.sync.DepartingSession.Outcome? = null
        var now: io.silentsuite.sync.DepartingSession.Outcome? = null
        var onDeparting: () -> Unit = {}
        val announced = mutableListOf<Boolean>()
        override fun departingOutcome(main: ExactAccountIdentity) = departing.also { log += "departing"; onDeparting() }
        override fun departingOutcomeNow(main: ExactAccountIdentity) = now
        override fun announceLateOutcome(main: ExactAccountIdentity) { announced += true }
        override fun snapshot() = CurrentAccountSignOutSnapshot(main, listOf("child" to "ab"), listOf(main))
        var webGate = false
        override fun allowsWebCalendarRemoval(main: ExactAccountIdentity) = webGate.also { log += "webGate" }
        override fun cancelSync(identity: Pair<String, String>) { log += "cancel" }
        override fun removeMain(main: ExactAccountIdentity, callback: (Boolean) -> Unit) {
            log += "remove"
            if (removes) present = false
            callback(removes)
        }
        override fun mainGenerationAbsent(main: ExactAccountIdentity) = !present
        override fun clearCache(main: ExactAccountIdentity) = true.also { log += "cache" }
        override fun clearStatus(main: ExactAccountIdentity) = true.also { log += "status" }
        override fun reconcileActive(main: ExactAccountIdentity, replacement: ExactAccountIdentity?) =
            ActiveAccountReconciliation(true, null).also { log += "active" }
        override fun removeAndVerifyChildren(snapshot: CurrentAccountSignOutSnapshot, callback: (Boolean) -> Unit) {
            log += "children"
            callback(true)
        }
        override fun unsyncedNotes(main: ExactAccountIdentity) = nothing
        override fun discardPendingNotes(main: ExactAccountIdentity, confirmed: UnsyncedNotes?) =
            DiscardOutcome.Done.also { log += "notesClear" }
        override fun reopenPendingNotes(main: ExactAccountIdentity) { log += "notesReopen" }

        override fun writeMarker(main: ExactAccountIdentity) = markerWritable.also { log += "marker" }
        override fun markNotesClearing(main: ExactAccountIdentity) = true.also { log += "markerNotes" }
        override fun nativeKeys(main: ExactAccountIdentity) = keys.also { log += "keys" }
        override fun endSessions(main: ExactAccountIdentity) = sessionsEnded.also { log += "sessions" }
        override fun departProfile(main: ExactAccountIdentity) = departs.also { log += "profile" }
        override fun disableReminders(main: ExactAccountIdentity) { log += "reminders" }
        override fun deleteMarker(main: ExactAccountIdentity) { log += "markerDelete" }
    }

    private fun coordinator(fake: Fake) = CurrentAccountSignOutCoordinator(fake, device = fake)

    /** Records whether the departing outcome is awaited inside an off-main step. */
    private class StepOffMain : CurrentAccountSignOutCoordinator.OffMain {
        var inside = false
        override fun <T> run(work: () -> T, then: (T) -> Unit) {
            inside = true
            val result = try { work() } finally { inside = false }
            then(result)
        }
        override fun onMain(block: () -> Unit) = block()
    }

    @Test fun aRetriedServerSignOutIsReportedAndOtherUnconfirmedSessionsTakePrecedence() {
        val retrying = io.silentsuite.sync.DepartingSession.Outcome.RETRYING
        val unverified = io.silentsuite.sync.DepartingSession.Outcome.UNVERIFIED
        val ended = io.silentsuite.sync.DepartingSession.Outcome.ENDED
        // (departing, web ended) -> (sessionsUnverified, serverSignOutRetries)
        for ((input, expected) in listOf(
            (retrying to true) to (false to true),
            (retrying to false) to (true to true),
            (unverified to true) to (true to false),
            (ended to true) to (false to false),
            (null to true) to (false to false),
        )) {
            val fake = Fake().apply { departing = input.first; sessionsEnded = input.second }
            val c = coordinator(fake)
            c.confirmDevice(main, nothing, emptySet())
            c.begin()
            assertEquals("$input", CurrentAccountSignOutState.Complete(null, expected.first, expected.second), c.state)
        }
    }

    @Test fun theWebHomePathWaitsInsideItsSessionStepAndNeverAnnouncesLate() {
        val off = StepOffMain()
        val seen = mutableListOf<Boolean>()
        val fake = Fake().apply { departing = io.silentsuite.sync.DepartingSession.Outcome.RETRYING; onDeparting = { seen += off.inside } }
        val c = CurrentAccountSignOutCoordinator(fake, off, device = fake)
        c.confirmDevice(main, nothing, emptySet())
        c.begin()
        assertEquals(listOf(true), seen)
        assertTrue(fake.announced.isEmpty())
        assertEquals(CurrentAccountSignOutState.Complete(null, false, true), c.state)
    }

    @Test fun theDrawerPathNeverWaitsAndAnnouncesOnlyAnOutcomeUnknownAtCompletion() {
        val retrying = io.silentsuite.sync.DepartingSession.Outcome.RETRYING
        // Known at completion: the completion carries it, nothing is announced later.
        // The drawer path asks the web calendar gate first; these accounts have no web profile to keep.
        val known = Fake().apply { webGate = true; now = retrying; onDeparting = { error("never waits") } }
        CurrentAccountSignOutCoordinator(known, StepOffMain()).also { it.begin() }.let {
            assertEquals(CurrentAccountSignOutState.Complete(null, false, true), it.state)
        }
        assertTrue(known.announced.isEmpty())
        // Unknown at completion: completes at once, and the late answer is announced once, off this screen.
        val unknown = Fake().apply { webGate = true; now = null; onDeparting = { error("never waits") } }
        CurrentAccountSignOutCoordinator(unknown, StepOffMain()).also { it.begin() }.let {
            assertEquals(CurrentAccountSignOutState.Complete(null, false, false), it.state)
        }
        assertEquals(1, unknown.announced.size)
    }

    @Test fun aLateOutcomeShowsItsNoticeOnceUnlessEndedAndNeverBlocksTheCaller() {
        val session = io.silentsuite.sync.DepartingSession
        val retrying = io.silentsuite.sync.DepartingSession.Outcome.RETRYING
        val unverified = io.silentsuite.sync.DepartingSession.Outcome.UNVERIFIED
        val ended = io.silentsuite.sync.DepartingSession.Outcome.ENDED
        for ((answer, notices) in listOf(retrying to listOf(retrying), unverified to listOf(unverified), ended to emptyList())) {
            val identity = ExactAccountIdentity("io.silentsuite", "late@example.com", "gen-$answer")
            val attempt = java.util.concurrent.FutureTask { answer }
            session.pendingForTest(identity, attempt, recorded = answer == retrying)
            assertEquals("unknown while in flight", null, session.peekOutcome(identity))
            val shown = java.util.Collections.synchronizedList(mutableListOf<io.silentsuite.sync.DepartingSession.Outcome>())
            val posted = java.util.concurrent.CountDownLatch(1)
            val started = System.nanoTime()
            session.announceLate(identity, { block -> block(); posted.countDown() }) { shown += it }
            assertTrue("returns at once", System.nanoTime() - started < 1_000_000_000L)
            attempt.run()
            posted.await(2, java.util.concurrent.TimeUnit.SECONDS)
            Thread.sleep(50)
            assertEquals("$answer", notices, shown.toList())
            assertEquals("announced once", null, session.awaitOutcome(identity))
        }
    }

    @Test fun confirmedSignOutRunsTheStepsInOrder() {
        val fake = Fake()
        val c = coordinator(fake)
        c.confirmDevice(main, nothing, emptySet())
        c.begin()
        assertEquals(listOf("marker", "cancel", "cancel", "keys", "markerNotes", "notesClear", "remove", "departing", "sessions",
            "profile", "reminders", "cache", "status", "active", "children", "markerDelete"), fake.log)
        assertEquals(CurrentAccountSignOutState.Complete(null, sessionsUnverified = false), c.state)
    }

    @Test fun withoutTheNativeTapNothingHappens() {
        val fake = Fake()
        val c = coordinator(fake)
        c.begin()
        assertEquals(CurrentAccountSignOutState.ChangesFound, c.state)
        assertTrue(fake.log.isEmpty())
    }

    @Test fun aNewPhoneCopyAsksAgainBeforeAnyNotesAreCleared() {
        val fake = Fake().apply { keys = setOf("con:2") }
        val c = coordinator(fake)
        c.confirmDevice(main, nothing, setOf("con:1"))
        c.begin()
        assertEquals(CurrentAccountSignOutState.ChangesFound, c.state)
        assertFalse("notesClear" in fake.log)
        assertFalse("remove" in fake.log)
        assertTrue("markerDelete" in fake.log)
    }

    @Test fun knownBecomingUnknownAsksAgain() {
        val fake = Fake().apply { keys = null }
        val c = coordinator(fake)
        c.confirmDevice(main, nothing, emptySet())
        c.begin()
        assertEquals(CurrentAccountSignOutState.ChangesFound, c.state)
        assertFalse("notesClear" in fake.log)
    }

    @Test fun consentForAnUnknownCountCoversWhatCannotBeRead() {
        val fake = Fake().apply { keys = null }
        val c = coordinator(fake)
        c.confirmDevice(main, nothing, null)
        c.begin()
        assertTrue(c.state is CurrentAccountSignOutState.Complete)
    }

    @Test fun anUnwritableMarkerChangesNothing() {
        val fake = Fake().apply { markerWritable = false }
        val c = coordinator(fake)
        c.confirmDevice(main, nothing, emptySet())
        c.begin()
        assertTrue(c.state is CurrentAccountSignOutState.RemovalFailed)
        assertEquals(listOf("marker"), fake.log)
    }

    @Test fun failedRemovalNeverRunsCleanupOrEndsSessions() {
        val fake = Fake().apply { removes = false }
        val c = coordinator(fake)
        c.confirmDevice(main, nothing, emptySet())
        c.begin()
        val failed = c.state as CurrentAccountSignOutState.RemovalFailed
        assertTrue(failed.notesCleared)
        for (step in listOf("sessions", "profile", "cache", "status", "active", "children")) assertFalse(step in fake.log)
        // Retry without a new tap asks again; it never reaches cleanup while the account exists.
        fake.log.clear()
        c.begin()
        assertEquals(CurrentAccountSignOutState.ChangesFound, c.state)
        assertTrue(fake.log.isEmpty())
    }

    @Test fun profileNotYetDepartedKeepsTheMarkerAndRetriesCleanupOnly() {
        val fake = Fake().apply { departs = false }
        val c = coordinator(fake)
        c.confirmDevice(main, nothing, emptySet())
        c.begin()
        assertTrue(c.state is CurrentAccountSignOutState.CleanupFailed)
        assertFalse("markerDelete" in fake.log)
        assertFalse("cache" in fake.log)
        fake.departs = true
        fake.log.clear()
        c.begin()
        assertFalse("remove" in fake.log)
        assertTrue(c.state is CurrentAccountSignOutState.Complete)
        assertTrue("markerDelete" in fake.log)
    }

    @Test fun unconfirmedSessionsAreReported() {
        val fake = Fake().apply { sessionsEnded = false }
        val c = coordinator(fake)
        c.confirmDevice(main, nothing, emptySet())
        c.begin()
        assertEquals(CurrentAccountSignOutState.Complete(null, sessionsUnverified = true), c.state)
    }

    @Test fun legacyCleanupRetryNeverRunsWhileTheAccountExists() {
        val fake = Fake()
        val c = CurrentAccountSignOutCoordinator(object : CurrentAccountSignOutCoordinator.Seams by fake {
            override fun allowsWebCalendarRemoval(main: ExactAccountIdentity) = true
            override fun clearCache(main: ExactAccountIdentity) = false.also { fake.present = true }
        })
        c.begin()
        assertTrue(c.state is CurrentAccountSignOutState.CleanupFailed)
        fake.log.clear()
        c.begin()
        assertTrue(c.state is CurrentAccountSignOutState.RemovalFailed)
        for (step in listOf("cache", "status", "active", "children")) assertFalse(step in fake.log)
    }
}
