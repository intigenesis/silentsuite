/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync

import io.silentsuite.sync.ServerSignOutRecords.Companion.GRACE_MS
import io.silentsuite.sync.ServerSignOutRecords.Companion.KEEP_MS
import io.silentsuite.sync.ServerSignOutRecords.Presence
import io.silentsuite.sync.ServerSignOutRecords.Record
import io.silentsuite.sync.ui.ExactAccountIdentity
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ServerSignOutRecordsTest {
    private class MemoryStore : ServerSignOutRecords.Store {
        var records = listOf<Record>()
        var readFails = false
        var writeFails = false
        override fun read() = if (readFails) null else records
        override fun write(records: List<Record>): Boolean {
            if (writeFails) return false
            this.records = records
            return true
        }
    }

    private var now = 1_000_000_000L
    private val store = MemoryStore()
    private val records = ServerSignOutRecords(store) { now }
    private val api = "https://server.example.invalid/api/v1/"
    private fun id(name: String, generation: String = "g1") = ExactAccountIdentity("io.silentsuite", name, generation)
    private fun record(name: String, generation: String = "g1", created: Long = now - 2 * GRACE_MS, auth: String = "Token $name") =
        Record(id(name, generation), api, auth, created + KEEP_MS)

    @Test fun twoXxAnd401AreTerminalEverythingElseIsNot() {
        assertTrue(ServerSignOutRecords.terminal(204))
        assertTrue(ServerSignOutRecords.terminal(200))
        assertTrue(ServerSignOutRecords.terminal(401))
        for (code in listOf(302, 403, 404, 429, 500, 503)) assertFalse(ServerSignOutRecords.terminal(code))
    }

    @Test fun onlyAnAbsentGenerationPastTheGraceIsSentAndATerminalAnswerDropsIt() {
        store.records = listOf(record("gone"), record("young", created = now - 1_000), record("present"),
            record("unknown"), record("unconfirmed"))
        val sent = mutableListOf<String>()
        records.pass({
            when (it.name) { "present" -> Presence.PRESENT; "unknown" -> Presence.UNKNOWN; else -> Presence.ABSENT }
        }, { sent += it.identity.name; it.identity.name == "gone" })
        assertEquals(listOf("gone", "unconfirmed"), sent)
        assertEquals(listOf("young", "unknown", "unconfirmed"), store.records.map { it.identity.name })
    }

    @Test fun aFailedLookupKeepsTheRecordUntilAnAbsentCheckSendsIt() {
        store.records = listOf(record("a"))
        var lookups = 0
        val sent = mutableListOf<String>()
        val presence: (ExactAccountIdentity) -> Presence = { if (lookups++ == 0) throw IllegalStateException() else Presence.ABSENT }
        records.pass(presence, { sent += it.authorization; true })
        assertEquals(1, store.records.size)
        assertTrue(sent.isEmpty())
        records.pass(presence, { sent += it.authorization; true })
        assertEquals(listOf("Token a"), sent)
        assertTrue(store.records.isEmpty())
    }

    @Test fun expiredRecordsAreDroppedWithoutASendAndTheCutoffIsRecheckedRightBeforeIt() {
        store.records = listOf(record("expired", created = now - KEEP_MS), record("late", created = now - KEEP_MS + 10))
        val sent = mutableListOf<String>()
        // The lookup itself takes the clock past the second record's cutoff.
        records.pass({ now += 100; Presence.ABSENT }, { sent += it.identity.name; true })
        assertTrue(sent.isEmpty())
        assertTrue(store.records.isEmpty())
    }

    @Test fun oneRecordPerGenerationAndADropRemovesOnlyItsOwn() {
        assertTrue(records.put(record("a")))
        assertTrue(records.put(record("a")))
        assertTrue(records.put(record("a", generation = "g2")))
        assertEquals(2, store.records.size)
        assertTrue(records.drop(id("a")))
        assertEquals(listOf(id("a", "g2")), store.records.map { it.identity })
        assertTrue(records.drop(id("a")))
        assertTrue(records.has(id("a", "g2")))
    }

    @Test fun allowanceThenRefusedExplicitRemovalLeavesNothingAfterAbandonOrConfirmedRemoval() {
        // Settings allowance and explicit removal of one generation share one record.
        assertTrue(records.put(record("a")))
        assertTrue(records.put(record("a")))
        assertEquals(1, store.records.size)
        // Abandoned with the row present: the one drop leaves nothing.
        records.pass({ Presence.PRESENT }, { error("never sent") })
        assertTrue(store.records.isEmpty())
        // Confirmed Settings removal and a 204: nothing left either.
        assertTrue(records.put(record("a")))
        records.pass({ Presence.ABSENT }, { true })
        assertTrue(store.records.isEmpty())
    }

    @Test fun aFailedSecondWriteKeepsTheFirstRecord() {
        assertTrue(records.put(record("a")))
        store.writeFails = true
        assertFalse(records.put(record("a")))
        assertEquals(1, store.records.size)
    }

    @Test fun anUnreadableStoreIsNeverOverwritten() {
        store.records = listOf(record("a"))
        store.readFails = true
        assertFalse(records.put(record("b")))
        assertFalse(records.drop(id("a")))
        assertTrue(records.prune())
        records.pass({ Presence.ABSENT }, { error("never sent") })
        store.readFails = false
        assertEquals(1, store.records.size)
    }

    @Test fun invalidRecordsAreDroppedAndValidSiblingsKept() {
        store.records = listOf(record("ok"), record("bad-prefix", auth = "Bearer x"), record("blank", auth = "Token "),
            record("ahead").copy(until = now + KEEP_MS + 1), record("bad-api").copy(api = "not a url"),
            record("").copy(identity = id("", "g1")))
        assertTrue(records.prune())
        assertEquals(listOf("ok"), store.records.map { it.identity.name })
    }

    @Test fun aThrowingSendDoesNotStopThePass() {
        store.records = listOf(record("a"), record("b"))
        records.pass({ Presence.ABSENT }, { if (it.identity.name == "a") throw RuntimeException() else true })
        assertEquals(listOf("a"), store.records.map { it.identity.name })
    }

    @Test fun aSchedulerThatRefusesOrThrowsNeverUndoesTheRecord() {
        assertTrue(records.remember(record("a")) { false })
        assertTrue(records.remember(record("b")) { throw IllegalStateException() })
        assertEquals(listOf("a", "b"), store.records.map { it.identity.name })
        store.writeFails = true
        var scheduled = false
        assertFalse(records.remember(record("c")) { scheduled = true; true })
        assertFalse(scheduled)
    }

    @Test fun appStartPrunesSchedulesWhileRecordsRemainAndNeverThrows() {
        var schedules = 0
        store.records = listOf(record("expired", created = now - KEEP_MS))
        records.start { schedules++; true }
        assertEquals(0, schedules)
        assertTrue(store.records.isEmpty())
        store.records = listOf(record("a"))
        records.start { schedules++; false }
        records.start { throw IllegalStateException() }
        assertEquals(1, schedules)
        val throwing = ServerSignOutRecords(object : ServerSignOutRecords.Store {
            override fun read(): List<Record> = throw IllegalStateException()
            override fun write(records: List<Record>) = throw IllegalStateException()
        }) { now }
        throwing.start { error("not reached") }
        assertFalse(throwing.remember(record("a")) { error("not reached") })
    }

    @Test fun theRecordFileIsAppPrivateAndExcludedAndTheJobAndCopyAreDeclared() {
        val source = File("src/main/java/io/silentsuite/sync/ServerSignOutRetry.kt").readText()
        assertTrue(source.contains("AtomicFile(File(context.noBackupFilesDir, FILE))"))
        val manifest = File("src/main/AndroidManifest.xml").readText()
        assertTrue(Regex("""android:name="\.ServerSignOutRetryService"[^>]*android:permission="android\.permission\.BIND_JOB_SERVICE"""")
            .containsMatchIn(manifest))
        for (values in listOf("values", "values-de"))
            assertTrue(File("src/main/res/$values/strings.xml").readText().contains("name=\"server_sign_out_retries\""))
    }
}
