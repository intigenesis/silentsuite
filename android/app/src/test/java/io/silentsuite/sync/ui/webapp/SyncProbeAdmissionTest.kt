/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.ExactAccountIdentity
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SyncProbeAdmissionTest {
    private var now = 1_000L
    private val admission = SyncProbeAdmission({ now })
    private val row = ExactAccountIdentity("type", "name", "creation-1")
    private val binding = SyncProbeAdmission.Binding("webapp-probe-a", row, 1)
    private val current: (ExactAccountIdentity) -> Boolean = { it == row }

    @Test fun admitsOnceForTheExactBinding() {
        val token = admission.issue(binding)
        assertTrue(admission.claim(token, binding, current))
        assertFalse(admission.claim(token, binding, current))
    }

    @Test fun refusesAnotherProfileRowOrRun() {
        for (other in listOf(binding.copy(profile = "webapp-probe-b"), binding.copy(row = row.copy(creationId = "creation-2")), binding.copy(run = 2))) {
            val token = admission.issue(binding)
            assertFalse(admission.claim(token, other, current))
        }
    }

    @Test fun aWrongTokenEndsTheRealOne() {
        val token = admission.issue(binding)
        assertFalse(admission.claim("x".repeat(43), binding, current))
        assertFalse(admission.claim(token, binding, current))
    }

    @Test fun expiresAfterTheTtl() {
        val token = admission.issue(binding)
        now += SyncProbeAdmission.TTL_MS + 1
        assertFalse(admission.claim(token, binding, current))
    }

    @Test fun revokedOrReplacedRowRefused() {
        val token = admission.issue(binding)
        admission.revoke()
        assertFalse(admission.claim(token, binding, current))
        val second = admission.issue(binding)
        assertFalse(admission.claim(second, binding) { false })
    }
}
