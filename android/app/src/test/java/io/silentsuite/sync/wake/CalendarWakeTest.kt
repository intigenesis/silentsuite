/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.wake.CalendarWakeReconciler.Outcome
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CalendarWakeTest {
    /** Like SharedPreferences: a failed write still changes what this process reads, and a good one saves everything. */
    private class Memory(private var disk: Map<String, WakeRecord> = emptyMap()) : CalendarWakeStore.Backing {
        private val records = disk.toMutableMap()
        var writes = true
        override fun read(): Map<String, WakeRecord> = records.toMap()
        override fun write(creationId: String, record: WakeRecord?): Boolean {
            if (record == null) records.remove(creationId) else records[creationId] = record
            if (writes) disk = records.toMap()
            return writes
        }
        /** What the next app process finds. */
        fun reopened() = CalendarWakeStore(Memory(disk))
    }

    private enum class Fault { OFFLINE, LOST_ANSWER, DELAYED }

    /** The server's rules from the wire contract, one row per session. A delayed call is applied by [deliverLate]. */
    private inner class Server : CalendarWakeApi {
        inner class Row(val id: String, val endpoint: String, var active: Boolean = false) {
            val challenge = "challenge-${++nonce}"
        }
        var nonce = 0
        var row: Row? = null
        var forced: WakeReply? = null
        val calls = mutableListOf<String>()
        val lists = mutableListOf<List<String>>()
        val verifications = mutableListOf<WakeMessage>()
        val faults = mutableListOf<Pair<String, Fault>>()
        val late = ArrayDeque<() -> Unit>()
        var before: (String) -> Unit = {}

        private fun answer(call: String, apply: () -> WakeReply): WakeReply {
            before(call)
            calls += call
            forced?.let { return it }
            val fault = faults.firstOrNull { call.startsWith(it.first) }?.also { faults.remove(it) }?.second
            return when (fault) {
                null -> apply()
                Fault.OFFLINE -> WakeReply.Failed
                Fault.LOST_ANSWER -> { apply(); WakeReply.Failed }
                Fault.DELAYED -> { late.addLast { apply() }; WakeReply.Failed }
            }
        }

        fun deliverLate() { while (late.isNotEmpty()) late.removeFirst()() }
        private fun current() = WakeReply.State(row?.id, row?.active == true, null)

        override fun state() = answer("GET") { current() }

        override fun put(enrollment: WakeEnrollment, calendars: List<String>) = answer("PUT ${enrollment.id}") {
            lists += calendars
            val held = row
            if (held?.id == enrollment.id && held.endpoint != enrollment.endpoint) return@answer WakeReply.Conflict
            val now = held?.takeIf { it.id == enrollment.id } ?: Row(enrollment.id, enrollment.endpoint!!).also { row = it }
            if (!now.active) verifications += WakeMessage(true, now.id, now.challenge)
            current()
        }

        override fun confirm(id: String, challenge: String) = answer("CONFIRM $id") {
            val held = row
            if (held == null || held.id != id || held.challenge != challenge) WakeReply.NotConfirmed
            else current().copy(active = true).also { held.active = true }
        }

        override fun delete(id: String) = answer("DELETE $id") {
            if (row?.id == id) row = null
            WakeReply.Deleted
        }
    }

    private var now = 1_800_000_000_000L
    private var ids = 0
    private val memory = Memory()
    private val store = CalendarWakeStore(memory, { now }) { "id-${++ids}" }
    private val server = Server()
    private val dropped = mutableListOf<String>()
    private val account = ExactAccountIdentity("type", "name", "generation")
    private val origin = "https://push.example.org"
    private val calendars = listOf("calendar-aaaaaaaaaaaaaaaa")
    private fun url(topic: Char, host: String = origin) = "$host/up${topic.toString().repeat(12)}?up=1"

    private val record get() = store.get("generation")!!
    private val enrollment get() = record.enrollment!!
    private fun run(allowed: Boolean = true) =
        CalendarWakeReconciler(store, { now }) { dropped += it }.run("generation", server, { allowed })
    private fun begin() = store.begin(account, origin, calendars)!!
    private fun answered(topic: Char = 'A') =
        store.endpoint(enrollment.instance, url(topic), "key", "auth", temporary = false)
    private fun verify(message: WakeMessage = server.verifications.last()) = store.deliver(enrollment.instance, message)

    /** The ordinary path to an active registration. */
    private fun activate(topic: Char = 'A'): String {
        begin()
        assertEquals(WakeEndpoint.SAVED, answered(topic))
        assertEquals(Outcome.RETRY, run())
        assertEquals(WakeDelivery.Reconcile, verify())
        assertEquals(Outcome.DONE, run())
        assertEquals(WakePhase.ACTIVE, record.phase)
        assertTrue(server.row!!.active)
        server.calls.clear()
        return enrollment.id
    }

    @Test fun nothingIsOnUntilConsentAndAWakeNeedsAnActiveRecord() {
        assertNull(store.get("generation"))
        assertFalse(store.anyEnabled())
        begin()
        assertNull("one enrolment at a time", store.begin(account, origin, calendars))
        assertEquals("not active yet", WakeDelivery.Reconcile,
            store.deliver(enrollment.instance, WakeMessage(false, enrollment.id, "")))
        store.turnOff("generation")
        activate()
        assertEquals(WakeDelivery.Sync(account), store.deliver(enrollment.instance, WakeMessage(false, enrollment.id, "")))
        assertEquals(WakeDelivery.Ignored, store.deliver(enrollment.instance, WakeMessage(false, "other", "")))
        assertEquals(WakeDelivery.Unknown, store.deliver("other", WakeMessage(false, enrollment.id, "")))
    }

    @Test fun consentThatCannotBeSavedStartsNothing() {
        memory.writes = false
        assertNull(store.begin(account, origin, calendars))
        assertFalse("not used by this process either", store.anyEnabled())
        assertFalse(memory.reopened().anyEnabled())
        memory.writes = true
        assertNotNull(store.begin(account, origin, calendars))
        assertTrue(memory.reopened().anyEnabled())
    }

    @Test fun turningOffThatCannotBeSavedIsShownAndCanBeRetried() {
        activate()
        val instance = enrollment.instance
        fun view() = wakeView(store.get("generation"), true, true, true, now, store.offUnsaved("generation"))
        memory.writes = false
        assertEquals("the push app is told all the same", WakeOff(instance, saved = false), store.turnOff("generation"))
        assertEquals(WakeDelivery.Unknown, store.deliver(instance, WakeMessage(false, "id", "")))
        assertEquals("the next process would find it on", WakePhase.ACTIVE, memory.reopened().get("generation")!!.phase)
        assertEquals(WakeStatus.NOT_SAVED, view().status)
        assertTrue("so the switch stays on and usable", view().on && view().enabled && view().visible)
        assertEquals(WakeOff(null, saved = false), store.turnOff("generation"))
        assertEquals(WakeStatus.NOT_SAVED, view().status)

        memory.writes = true
        assertEquals(WakeOff(null, saved = true), store.turnOff("generation"))
        assertEquals(WakeStatus.OFF, view().status)
        assertFalse(view().on)
        val next = memory.reopened().get("generation")!!
        assertEquals(WakePhase.OFF, next.phase)
        assertNotNull("the server registration is still owed", next.cleanupUntil)
        assertNull("nothing left to turn off", store.turnOff("generation"))
    }

    @Test fun anyLaterSaveAlsoSavesAnEarlierTurnOff() {
        activate()
        memory.writes = false
        store.turnOff("generation")
        memory.writes = true
        assertEquals(Outcome.DONE, run())
        assertNull(server.row)
        assertFalse(store.offUnsaved("generation"))
        assertEquals(WakePhase.OFF, memory.reopened().get("generation")!!.phase)
    }

    @Test fun aListThatChangesJustBeforeThePutIsNeverSent() {
        begin()
        answered()
        val reconciler = CalendarWakeReconciler(store, { now })
        assertEquals(Outcome.DONE, reconciler.run("generation", server, {
            store.calendarsSynced("generation", emptyList())
            true
        }))
        assertEquals("the last calendar went away", emptyList<String>(), server.calls)
        assertFalse(enrollment.sent)

        store.calendarsSynced("generation", calendars)
        val changed = listOf("calendar-cccccccccccccccc")
        assertEquals(Outcome.RETRY, reconciler.run("generation", server, {
            store.calendarsSynced("generation", changed)
            true
        }))
        assertEquals(listOf(changed), server.lists)
    }

    @Test fun wakesDuringASyncAskForOneMore() {
        activate()
        assertFalse(record.followUp)
        store.syncStarted("generation", followUp = false)
        assertTrue("differs from the running sync", record.followUp)
        store.syncStarted("generation", followUp = false)
        assertTrue("Android repeating the first one changes nothing", record.followUp)
        store.syncStarted("generation", followUp = true)
        assertFalse(record.followUp)
    }

    @Test fun onlyTheExactVersionNumberIsAccepted() {
        assertTrue(isWakeVersion(1))
        for (bad in listOf(null, 0, 2, 1.0, 1.5, "1", 1L, true)) assertFalse("$bad", isWakeVersion(bad))
    }

    @Test fun onlyTheAgreedPushServerAndItsRandomTopicsAreAccepted() {
        for (bad in listOf(url('A', "https://other.example.org"), url('A', "http://push.example.org"),
            url('A', "$origin:443"), "$origin/mytopic?up=1", "$origin/upAAAAAAAAAAA?up=1", "$origin/upAAAAAAAAAAAAA?up=1",
            "$origin/upAAAAAAAAAAAA", url('A') + "&x=1", url('A') + "#x", "$origin/upAAAAAAAAAA%41?up=1",
            "https://push.example.org.evil.example/upAAAAAAAAAAAA?up=1", "https://user@push.example.org/upAAAAAAAAAAAA?up=1"))
            assertFalse(bad, CalendarWakeStore.endpointAllowed(origin, bad))
        assertTrue(CalendarWakeStore.endpointAllowed(origin, url('A')))
        for (bad in listOf("", "http://push.example.org", "https://localhost", "https://Push.example.org",
            "https://push.example.org/", "https://push.example.org:8443", "https://a@push.example.org"))
            assertFalse(bad, CalendarWakeStore.validOrigin(bad))
        val instance = begin().instance
        assertEquals(WakeEndpoint.IGNORED, store.endpoint(instance, url('A'), "key", "auth", temporary = true))
        assertEquals(WakeEndpoint.WRONG_SERVER,
            store.endpoint(instance, url('A', "https://ntfy.example.net"), "key", "auth", temporary = false))
        assertEquals(WakePhase.OFF, record.phase)
        assertEquals(WakeProblem.WRONG_PUSH_SERVER, record.problem)
        assertNotEquals("a retry uses a new instance", instance, begin().instance)
    }

    @Test fun theThreeRulesAreIndependent() {
        fun view(allowed: Boolean, installed: Boolean = true, selfHosted: Boolean = true) =
            wakeView(store.get("generation"), selfHosted, allowed, installed, now)
        assertEquals(WakeView(WakeStatus.OFF, false, true, true, "", null), view(allowed = true))
        assertFalse("cannot turn on while calendar sync is off", view(allowed = false).enabled)
        assertFalse("not offered on the hosted service", view(allowed = true, selfHosted = false).visible)
        begin()
        assertEquals(WakeStatus.SETTING_UP, view(true).status)
        assertEquals(30_000L, view(true).recheckIn)
        now += 30_000
        assertEquals(WakeStatus.NO_ANSWER, view(true).status)
        store.turnOff("generation")
        activate()
        assertEquals(WakeStatus.ON, view(true).status)
        for (state in listOf(view(false), view(false, installed = false), view(true, installed = false),
            view(false, installed = false, selfHosted = false))) {
            assertTrue(state.on && state.enabled && state.visible)
        }
        assertEquals(WakeStatus.PAUSED, view(false).status)
        assertEquals(WakeStatus.INSTALL_PUSH_APP, view(true, installed = false).status)
        assertNotNull(store.turnOff("generation"))
        assertFalse(view(false).on)
    }

    @Test fun nothingIsSentWhileSyncIsNotAllowedOrThereIsNoCalendarOrAddress() {
        begin()
        assertEquals(Outcome.DONE, run())
        answered()
        assertEquals(Outcome.DONE, run(allowed = false))
        store.calendarsSynced("generation", emptyList())
        assertEquals(Outcome.DONE, run())
        assertEquals(emptyList<String>(), server.calls)
    }

    @Test fun aChallengeThatArrivesBeforeThePutAnswerIsUsed() {
        begin()
        answered()
        server.faults += "PUT" to Fault.LOST_ANSWER
        assertEquals(Outcome.RETRY, run())
        assertEquals(WakeDelivery.Reconcile, verify())
        assertEquals(Outcome.DONE, run())
        assertEquals(WakePhase.ACTIVE, record.phase)
    }

    @Test fun aLostConfirmAnswerIsRepeatedAndDuplicateChallengesAreHarmless() {
        begin()
        answered()
        run()
        verify()
        server.faults += "CONFIRM" to Fault.LOST_ANSWER
        assertEquals(Outcome.RETRY, run())
        assertEquals(WakePhase.ENROLLING, record.phase)
        assertEquals(Outcome.DONE, run())
        assertEquals(WakePhase.ACTIVE, record.phase)
        verify()
        assertEquals(Outcome.DONE, run())
        assertEquals(WakePhase.ACTIVE, record.phase)
    }

    @Test fun aRefusedOrLostRegistrationIsSentAgainAndNeedsTheNewChallenge() {
        begin()
        answered()
        run()
        val old = server.verifications.last()
        server.row = null
        verify(old)
        assertEquals(Outcome.RETRY, run())
        assertFalse(server.row!!.active)
        verify(old)
        assertEquals(Outcome.RETRY, run())
        assertFalse("an earlier row's challenge activates nothing", server.row!!.active)
        verify()
        assertEquals(Outcome.DONE, run())
        assertTrue(server.row!!.active)
    }

    @Test fun aLaterLookFindsAnAnswerThePhoneMissed() {
        begin()
        answered()
        run()
        server.row!!.active = true
        assertEquals(Outcome.DONE, run())
        assertEquals(WakePhase.ACTIVE, record.phase)
    }

    @Test fun aCalendarSyncTellsTheServerOnlyAboutChangesOrOnceADay() {
        activate()
        assertFalse(store.calendarsSynced("generation", calendars))
        val more = calendars + "calendar-bbbbbbbbbbbbbbbb"
        assertTrue(store.calendarsSynced("generation", more.reversed()))
        assertEquals(Outcome.DONE, run())
        assertFalse(store.calendarsSynced("generation", more))
        now += CalendarWakeStore.RENEW_MS - 1
        assertFalse(store.calendarsSynced("generation", more))
        now += 1
        assertTrue(store.calendarsSynced("generation", more))
        assertEquals(Outcome.DONE, run())
        assertEquals(listOf("PUT ${enrollment.id}", "PUT ${enrollment.id}"), server.calls)
    }

    @Test fun moreThanTwoHundredCalendarsDoNotRepeatTheRequest() {
        activate()
        val many = (1..250).map { "calendar-%016d".format(it) }
        assertTrue(store.calendarsSynced("generation", many.shuffled() + "short" + "not a valid collection id!"))
        assertEquals(CalendarWakeStore.MAX_CALENDARS, record.calendars.size)
        run()
        assertFalse(store.calendarsSynced("generation", many.shuffled()))
    }

    @Test fun aRenewalThatFindsAnInactiveRowWaitsForANewChallenge() {
        activate()
        server.row = null
        now += CalendarWakeStore.RENEW_MS
        assertEquals(Outcome.RETRY, run())
        assertEquals(WakePhase.ENROLLING, record.phase)
        verify()
        assertEquals(Outcome.DONE, run())
        assertEquals(WakePhase.ACTIVE, record.phase)
    }

    @Test fun anActiveRegistrationTheServerDroppedComesBackThroughANewChallenge() {
        // Expired, account deactivated for a while, or the push server reported the address gone.
        val id = activate()
        server.row = null
        now += CalendarWakeStore.RENEW_MS
        // The new challenge arrives while the PUT is still being answered.
        server.faults += "PUT" to Fault.LOST_ANSWER
        assertEquals(Outcome.RETRY, run())
        assertEquals(WakePhase.ACTIVE, record.phase)
        verify()
        server.faults += "CONFIRM" to Fault.OFFLINE
        assertEquals(Outcome.RETRY, run())
        assertFalse(server.row!!.active)
        assertEquals(Outcome.DONE, run())
        assertEquals(id, server.row!!.id)
        assertTrue(server.row!!.active)
        assertEquals(WakePhase.ACTIVE, record.phase)
    }

    @Test fun limitsAndMissingSupportWaitForTheNextCalendarSync() {
        for ((reply, problem) in listOf(WakeReply.Limited to null, WakeReply.Rejected to null,
            WakeReply.Unavailable to WakeProblem.NOT_AVAILABLE)) {
            begin()
            answered()
            server.forced = reply
            assertEquals(Outcome.DONE, run())
            assertEquals(problem, record.problem)
            server.calls.clear()
            assertEquals(Outcome.DONE, run())
            assertEquals(emptyList<String>(), server.calls)
            server.forced = null
            assertTrue(store.calendarsSynced("generation", calendars))
            store.turnOff("generation")
            run()
        }
        begin()
        answered()
        server.forced = WakeReply.Unauthorized
        assertEquals(Outcome.DONE, run())
    }

    @Test fun aChangedPushServerNeedsNewConsent() {
        activate()
        val instance = enrollment.instance
        now += CalendarWakeStore.RENEW_MS
        server.forced = WakeReply.EndpointRefused
        assertEquals(Outcome.RETRY, run())
        assertEquals(listOf(instance), dropped)
        assertEquals(WakePhase.OFF, record.phase)
        assertEquals(WakeProblem.WRONG_PUSH_SERVER, record.problem)
        server.forced = null
        assertEquals(Outcome.DONE, run())
        assertNull(server.row)
    }

    @Test fun anIdHeldWithOtherKeysIsReplaced() {
        begin()
        answered()
        val first = enrollment.id
        server.row = server.Row(first, "elsewhere")
        assertEquals(Outcome.RETRY, run())
        assertNotEquals(first, enrollment.id)
        assertEquals(enrollment.id, server.row!!.id)
    }

    // Turning off, and removing whatever the server still holds.

    @Test fun offWhileOfflineThenOnAndOffAgainRemovesTheFirstRegistration() {
        val a = activate()
        store.turnOff("generation")
        begin()
        answered('B')
        server.faults += "GET" to Fault.OFFLINE
        assertEquals(Outcome.RETRY, run())
        store.turnOff("generation")
        assertEquals(a, server.row!!.id)
        assertEquals(Outcome.DONE, run())
        assertEquals(listOf("GET", "GET", "DELETE $a", "GET"), server.calls)
        assertNull(server.row)
        assertNull(record.cleanupUntil)
    }

    @Test fun aNewAddressThenOffBeforeItsPutRemovesTheFirstRegistration() {
        val a = activate()
        answered('B')
        assertNotEquals(a, enrollment.id)
        store.turnOff("generation")
        assertEquals(Outcome.DONE, run())
        assertNull(server.row)
        assertNull(record.cleanupUntil)
    }

    @Test fun theFirstRegistrationIsRemovedEvenIfThePushAppNeverAnswersAgain() {
        activate()
        store.turnOff("generation")
        begin()
        assertEquals(Outcome.DONE, run())
        assertNull(server.row)
        assertEquals(WakePhase.ENROLLING, record.phase)
        assertNull(record.cleanupUntil)
    }

    @Test fun aLateDeleteNeverRemovesTheNewRegistration() {
        val a = activate()
        store.turnOff("generation")
        begin()
        answered('B')
        server.faults += "DELETE" to Fault.DELAYED
        assertEquals(Outcome.RETRY, run())
        assertEquals("the cleanup finishes first", Outcome.RETRY, run())
        val b = enrollment.id
        assertEquals(b, server.row!!.id)
        server.deliverLate()
        assertEquals(b, server.row!!.id)
        verify()
        assertEquals(Outcome.DONE, run())
        assertEquals(WakePhase.ACTIVE, record.phase)
        assertNotEquals(a, b)
        assertFalse(server.calls.contains("DELETE $b"))
    }

    @Test fun turningOnBetweenTheLookAndTheDeleteOnlyDeletesTheObservedOne() {
        val a = activate()
        store.turnOff("generation")
        server.before = { call -> if (call.startsWith("DELETE")) { server.before = {}; begin(); answered('B') } }
        assertEquals(Outcome.RETRY, run())
        assertEquals(1, server.calls.count { it.startsWith("DELETE") })
        assertTrue("DELETE $a" in server.calls)
        assertEquals(enrollment.id, server.row!!.id)
    }

    @Test fun losingAllCalendarsKeepsConsentAndStartsAgainLater() {
        val a = activate()
        assertTrue(store.calendarsSynced("generation", emptyList()))
        assertEquals(WakePhase.ENROLLING, record.phase)
        val b = enrollment.id
        store.calendarsSynced("generation", emptyList())
        assertEquals("an empty list gives up an ID only once", b, enrollment.id)
        server.faults += "DELETE" to Fault.DELAYED
        assertEquals(Outcome.RETRY, run())
        store.calendarsSynced("generation", calendars)
        run()
        server.deliverLate()
        assertEquals(b, server.row!!.id)
        assertNotEquals(a, b)
        verify()
        assertEquals(Outcome.DONE, run())
    }

    @Test fun offAgainWhileACleanupFinishesKeepsItUnfinished() {
        activate()
        store.turnOff("generation")
        begin()
        store.markSent("generation", enrollment.id, record.calendars)
        var turned = false
        server.before = { call -> if (call == "GET" && !turned) { turned = true; store.turnOff("generation") } }
        server.row = null
        server.faults += "GET" to Fault.LOST_ANSWER
        assertEquals(Outcome.RETRY, run())
        assertNotNull(record.cleanupUntil)
        assertEquals(2L, record.discards)
        store.cleaned("generation", 1)
        assertNotNull("an earlier cleanup cannot finish a later one", record.cleanupUntil)
        assertEquals(Outcome.DONE, run())
        assertNull(record.cleanupUntil)
    }

    @Test fun cleanupIsNotFinishedByADeleteAnswerOrAMissingFeature() {
        activate()
        store.turnOff("generation")
        server.faults += "DELETE" to Fault.LOST_ANSWER
        assertEquals(Outcome.RETRY, run())
        assertNotNull(record.cleanupUntil)
        server.forced = WakeReply.Unavailable
        assertEquals(Outcome.RETRY, run())
        assertNotNull(record.cleanupUntil)
        now += CalendarWakeStore.CLEANUP_MS
        server.calls.clear()
        assertEquals(Outcome.DONE, run())
        assertEquals("after the deadline nothing is asked", emptyList<String>(), server.calls)
        assertNull(record.cleanupUntil)
    }

    @Test fun aSessionThatEndedEndsTheCleanup() {
        activate()
        store.turnOff("generation")
        server.forced = WakeReply.Unauthorized
        assertEquals(Outcome.DONE, run())
        assertNull(record.cleanupUntil)
    }

    @Test fun anEnrolmentTheServerNeverSawNeedsNoCleanup() {
        begin()
        answered()
        store.turnOff("generation")
        assertNull(record.cleanupUntil)
        assertEquals(Outcome.DONE, run())
        assertEquals(emptyList<String>(), server.calls)
    }

    @Test fun aLatePutAfterTheDeleteStaysInactiveAndItsChallengeIsIgnored() {
        begin()
        answered()
        val instance = enrollment.instance
        server.faults += "PUT" to Fault.DELAYED
        run()
        store.turnOff("generation")
        assertEquals(Outcome.DONE, run())
        server.deliverLate()
        assertFalse(server.row!!.active)
        assertEquals(WakeDelivery.Unknown, store.deliver(instance, server.verifications.last()))
    }

    @Test fun anOldPutAfterTheNewOneIsRepaired() {
        begin()
        answered()
        server.faults += "PUT" to Fault.DELAYED
        run()
        answered('B')
        assertEquals(Outcome.RETRY, run())
        verify()
        server.deliverLate()
        assertNotEquals(enrollment.id, server.row!!.id)
        assertEquals(Outcome.RETRY, run())
        assertEquals(enrollment.id, server.row!!.id)
        verify()
        assertEquals(Outcome.DONE, run())
        assertTrue(server.row!!.active)
    }

    @Test fun thePushAppDroppingTheSubscriptionTurnsItOff() {
        activate()
        assertTrue(store.unregistered(enrollment.instance))
        assertEquals(WakePhase.OFF, record.phase)
        assertEquals(WakeProblem.NO_ANSWER, record.problem)
        assertEquals(Outcome.DONE, run())
        assertNull(server.row)
    }

    @Test fun serverAnswersMapToThePhonesActions() {
        assertEquals(WakeReply.Unauthorized, wakeFailure(401, null, true))
        assertEquals(WakeReply.NotConfirmed, wakeFailure(403, "invalid_challenge", true))
        assertEquals(WakeReply.NotConfirmed, wakeFailure(404, "unknown_registration", true))
        assertEquals(WakeReply.Unavailable, wakeFailure(404, null, true))
        assertEquals(WakeReply.Unavailable, wakeFailure(404, "unknown_registration", false))
        assertEquals(WakeReply.Unavailable, wakeFailure(302, null, false))
        assertEquals(WakeReply.Conflict, wakeFailure(409, "registration_conflict", false))
        assertEquals(WakeReply.EndpointRefused, wakeFailure(422, "endpoint_not_allowed", false))
        assertEquals(WakeReply.Rejected, wakeFailure(422, "invalid_request", false))
        assertEquals(WakeReply.Rejected, wakeFailure(413, "request_too_large", false))
        assertEquals(WakeReply.Limited, wakeFailure(429, "too_many_registrations", false))
        assertEquals(WakeReply.Failed, wakeFailure(503, "temporarily_unavailable", false))
        assertNull(wakeProblem(null))
        assertNull(wakeProblem("rate_limited"))
        for (error in listOf("private_origin", "unreachable", "rejected", "something new"))
            assertEquals(WakeProblem.UNREACHABLE, wakeProblem(error))
    }
}
