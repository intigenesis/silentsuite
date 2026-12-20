/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.ExactAccountIdentity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class SyncProbeLogTest {
    @get:Rule val folder = TemporaryFolder()
    private val row = ExactAccountIdentity("type", "name", "creation-1")
    private fun run(code: String) = SyncProbeLog.Run(1, code, 2, 3, SyncProbeLog.zeroCounts())

    @Test fun keepsCursorsAndRunsForTheRow() {
        val log = SyncProbeLog(folder.newFile())
        log.append(row, run("ok").copy(counts = SyncProbePolicy.TYPES.map { SyncProbePolicy.Counts(1, 2, 3, 0) }), mapOf("c1" to "s1"))
        log.append(row, run("cancelled"), null)
        val state = log.read(row)
        assertEquals(mapOf("c1" to "s1"), state.cursors)
        assertEquals(listOf("ok", "cancelled"), state.runs.map { it.code })
        assertEquals(SyncProbePolicy.Counts(1, 2, 3, 0), state.runs[0].counts[0])
    }

    @Test fun keepsTheResumePointUntilTheNextPageReport() {
        val log = SyncProbeLog(folder.newFile())
        log.append(row, run("partial"), mapOf("c1" to "s1"), next = "c2")
        // A host code (no page report) keeps it; a page report replaces it, a complete run clears it.
        log.append(row, run("cancelled"), null)
        assertEquals("c2", log.read(row).next)
        log.append(row, run("partial"), mapOf("c1" to "s1", "c2" to "s2"), next = "c3")
        assertEquals("c3", log.read(row).next)
        log.append(row, run("ok"), mapOf("c1" to "s1"))
        assertEquals(null, log.read(row).next)
    }

    @Test fun anotherRowReadsNothing() {
        val log = SyncProbeLog(folder.newFile())
        log.append(row, run("ok"), mapOf("c1" to "s1"))
        val replaced = row.copy(creationId = "creation-2")
        assertTrue(log.read(replaced).runs.isEmpty())
        assertTrue(log.read(replaced).cursors.isEmpty())
    }

    @Test fun boundedRunsAndCursors() {
        val log = SyncProbeLog(folder.newFile())
        val many = (0 until SyncProbePolicy.MAX_CURSORS + 10).associate { "c$it" to "s$it" }
        repeat(SyncProbeLog.MAX_RUNS + 5) { log.append(row, run("ok"), many) }
        val state = log.read(row)
        assertEquals(SyncProbeLog.MAX_RUNS, state.runs.size)
        assertEquals(SyncProbePolicy.MAX_CURSORS, state.cursors.size)
    }

    @Test fun deleteLeavesNothing() {
        val file = folder.newFile()
        val log = SyncProbeLog(file)
        log.append(row, run("ok"), null)
        log.delete()
        assertFalse(file.exists())
        assertTrue(log.read(row).runs.isEmpty())
    }
}
