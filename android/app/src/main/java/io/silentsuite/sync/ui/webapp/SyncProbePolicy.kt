/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

/** Pure decisions of the background sync probe (debug builds only). */
internal object SyncProbePolicy {
    /** Page cap and deadline handed to the probe document; the host's own timeout is a little longer. */
    const val MAX_PAGES = 40
    const val PAGE_DEADLINE_MS = 60_000L
    const val HOST_TIMEOUT_MS = 75_000L
    const val MAX_CURSORS = 192
    private val UID = Regex("[A-Za-z0-9_-]{1,128}")
    private val CURSOR = Regex("[A-Za-z0-9_-]{1,256}")

    enum class Start { RUN, SWITCH_OFF, WEB_ACTIVITY_ALIVE, ALREADY_RUNNING, NO_ACCOUNT }

    /**
     * A web activity in any state (even paused) holds the session and its storage, so the probe
     * never starts beside one. One account row only: several shared rows would need a choice.
     */
    fun start(switchOn: Boolean, webActivities: Int, running: Boolean, eligibleRows: Int): Start = when {
        !switchOn -> Start.SWITCH_OFF
        webActivities > 0 -> Start.WEB_ACTIVITY_ALIVE
        running -> Start.ALREADY_RUNNING
        eligibleRows != 1 -> Start.NO_ACCOUNT
        else -> Start.RUN
    }

    enum class Delivery { RUN, SKIP, RESCHEDULE }

    /**
     * A delivered job runs only on the row's current schedule and network rules. Its period is
     * sampled when the job is scheduled, so a job whose period no longer matches (manual sync,
     * another interval, no single eligible row: [wantedPeriodMs] null) is replaced or cancelled
     * instead of running; a run the Wi-Fi rules refuse is skipped, as the sync adapters skip theirs.
     */
    fun delivery(wantedPeriodMs: Long?, scheduledPeriodMs: Long, conditionsAllow: () -> Boolean): Delivery = when {
        wantedPeriodMs != scheduledPeriodMs -> Delivery.RESCHEDULE
        !conditionsAllow() -> Delivery.SKIP
        else -> Delivery.RUN
    }

    /** Codes the page may report; the host adds its own (see [HostCode]). */
    val PAGE_CODES = setOf("ok", "partial", "timeout", "aborted", "unauthorized", "network", "failed")

    enum class HostCode(val code: String) {
        UNAVAILABLE("unavailable"), NO_BUNDLE("no_bundle"), REFUSED("refused"), CANCELLED("cancelled"), TIMEOUT("host_timeout"),
        RENDERER_GONE("renderer_gone"),
    }

    data class Counts(val collections: Int, val items: Int, val bytes: Long, val parseFailures: Int) {
        val valid get() = collections in 0..MAX_CURSORS && items in 0..1_000_000 && bytes in 0..10_000_000_000L &&
            parseFailures in 0..items
    }

    data class Report(val code: String, val wallMs: Long, val types: Map<String, Counts>, val cursors: Map<String, String>, val next: String? = null)

    val TYPES = listOf("calendar", "contacts", "tasks")

    /** A page report is kept only in this exact shape; anything else is recorded as "failed". */
    fun valid(report: Report): Boolean =
        report.code in PAGE_CODES && report.wallMs in 0..PAGE_DEADLINE_MS * 2 &&
            report.types.keys == TYPES.toSet() && report.types.values.all { it.valid } &&
            report.cursors.size <= MAX_CURSORS &&
            report.cursors.all { (uid, stoken) -> UID.matches(uid) && CURSOR.matches(stoken) } &&
            (report.next == null || UID.matches(report.next))
}
