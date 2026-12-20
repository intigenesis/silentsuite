/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.webapp.SyncProbePolicy.Start
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncProbePolicyTest {
    @Test fun startDecisions() {
        assertEquals(Start.SWITCH_OFF, SyncProbePolicy.start(false, 0, false, 1))
        // A paused web activity still holds the session and its storage.
        assertEquals(Start.WEB_ACTIVITY_ALIVE, SyncProbePolicy.start(true, 1, false, 1))
        assertEquals(Start.ALREADY_RUNNING, SyncProbePolicy.start(true, 0, true, 1))
        assertEquals(Start.NO_ACCOUNT, SyncProbePolicy.start(true, 0, false, 0))
        assertEquals(Start.NO_ACCOUNT, SyncProbePolicy.start(true, 0, false, 2))
        assertEquals(Start.RUN, SyncProbePolicy.start(true, 0, false, 1))
    }

    @Test fun deliveryFollowsTheCurrentScheduleAndNetworkRules() {
        val hour = 3_600_000L
        assertEquals(SyncProbePolicy.Delivery.RUN, SyncProbePolicy.delivery(hour, hour) { true })
        // Wi-Fi only off Wi-Fi, or with a saved network name: this delivery is skipped, the job stays.
        assertEquals(SyncProbePolicy.Delivery.SKIP, SyncProbePolicy.delivery(hour, hour) { false })
        // Another interval or manual sync since the job was scheduled: replaced or cancelled, never run.
        assertEquals(SyncProbePolicy.Delivery.RESCHEDULE, SyncProbePolicy.delivery(2 * hour, hour) { true })
        assertEquals(SyncProbePolicy.Delivery.RESCHEDULE, SyncProbePolicy.delivery(null, hour) { true })
    }

    private val counts = SyncProbePolicy.Counts(1, 10, 1000, 1)
    private val report = SyncProbePolicy.Report("ok", 1200, SyncProbePolicy.TYPES.associateWith { counts }, mapOf("uid_1" to "stoken-1"))

    @Test fun acceptsTheExactShape() {
        assertTrue(SyncProbePolicy.valid(report))
        assertTrue(SyncProbePolicy.valid(report.copy(code = "partial", next = "uid_2")))
    }

    @Test fun refusesAnythingElse() {
        assertFalse(SyncProbePolicy.valid(report.copy(code = "host_timeout")))
        assertFalse(SyncProbePolicy.valid(report.copy(wallMs = -1)))
        assertFalse(SyncProbePolicy.valid(report.copy(types = report.types - "tasks")))
        assertFalse(SyncProbePolicy.valid(report.copy(types = report.types + ("notes" to counts))))
        assertFalse(SyncProbePolicy.valid(report.copy(types = report.types + ("tasks" to counts.copy(parseFailures = 11)))))
        assertFalse(SyncProbePolicy.valid(report.copy(cursors = mapOf("a b" to "x"))))
        assertFalse(SyncProbePolicy.valid(report.copy(cursors = mapOf("a" to "x\ny"))))
        assertFalse(SyncProbePolicy.valid(report.copy(next = "a b")))
        assertFalse(SyncProbePolicy.valid(report.copy(cursors = (0..SyncProbePolicy.MAX_CURSORS).associate { "u$it" to "s" })))
    }
}
