/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.ExactAccountIdentity
import java.io.File
import java.security.MessageDigest

/**
 * The background sync probe's own run log (debug builds only): counts, timings, fixed codes and
 * the probe's cursors, never content. Bound to one account row by a hash; a log of another row is
 * discarded. Size-bounded, app-private, deleted at sign-out and when the switch goes off.
 */
internal class SyncProbeLog(private val file: File) {
    data class Run(val startedAt: Long, val code: String, val wallMs: Long, val hostCpuMs: Long, val counts: List<SyncProbePolicy.Counts>)
    /** [next]: the collection a capped run stopped at, where the next run starts. */
    data class State(val cursors: Map<String, String>, val runs: List<Run>, val next: String? = null)

    private val CODE = Regex("[a-z_]{1,16}")

    fun read(row: ExactAccountIdentity): State = runCatching {
        val lines = file.readLines()
        if (lines.getOrNull(0) != HEADER || lines.getOrNull(1) != "row ${rowKey(row)}") return@runCatching EMPTY
        val cursors = LinkedHashMap<String, String>()
        val runs = ArrayList<Run>()
        var next: String? = null
        for (line in lines.drop(2)) {
            val parts = line.split(' ')
            when (parts[0]) {
                "cursor" -> if (parts.size == 3) cursors[parts[1]] = parts[2]
                "next" -> if (parts.size == 2) next = parts[1]
                "run" -> if (parts.size == 5 + 4 * SyncProbePolicy.TYPES.size && CODE.matches(parts[2])) {
                    val numbers = parts.drop(3).map { it.toLong() }
                    runs += Run(parts[1].toLong(), parts[2], numbers[0], numbers[1], numbers.drop(2).chunked(4).map {
                        SyncProbePolicy.Counts(it[0].toInt(), it[1].toInt(), it[2], it[3].toInt())
                    })
                }
            }
        }
        State(cursors, runs, next)
    }.getOrDefault(EMPTY)

    /** Appends [run], keeps the newest [MAX_RUNS], and replaces the cursors and [next] when [cursors] is given. */
    fun append(row: ExactAccountIdentity, run: Run, cursors: Map<String, String>?, next: String? = null) {
        val old = read(row)
        val kept = (cursors ?: old.cursors).entries.take(SyncProbePolicy.MAX_CURSORS)
        val resume = if (cursors != null) next else old.next
        val text = buildString {
            append(HEADER).append('\n').append("row ").append(rowKey(row)).append('\n')
            for ((uid, stoken) in kept) append("cursor ").append(uid).append(' ').append(stoken).append('\n')
            if (resume != null) append("next ").append(resume).append('\n')
            for (r in (old.runs + run).takeLast(MAX_RUNS)) {
                append("run ").append(r.startedAt).append(' ').append(r.code).append(' ').append(r.wallMs).append(' ').append(r.hostCpuMs)
                for (c in r.counts) append(' ').append(c.collections).append(' ').append(c.items).append(' ').append(c.bytes).append(' ').append(c.parseFailures)
                append('\n')
            }
        }
        val temp = File(file.parentFile, file.name + ".tmp")
        temp.writeText(text)
        if (!temp.renameTo(file)) temp.delete()
    }

    fun delete() {
        file.delete()
        File(file.parentFile, file.name + ".tmp").delete()
    }

    companion object {
        const val FILE_NAME = "sync-probe.log"
        const val MAX_RUNS = 500
        private const val HEADER = "silentsuite-sync-probe v1"
        private val EMPTY = State(emptyMap(), emptyList())

        fun rowKey(row: ExactAccountIdentity): String {
            val digest = MessageDigest.getInstance("SHA-256")
            for (part in listOf(row.type, row.name, row.creationId)) {
                val bytes = part.toByteArray(Charsets.UTF_8)
                digest.update(bytes.size.toString().toByteArray(Charsets.US_ASCII)); digest.update(0); digest.update(bytes)
            }
            return digest.digest().take(16).joinToString("") { "%02x".format(it) }
        }

        fun zeroCounts() = SyncProbePolicy.TYPES.map { SyncProbePolicy.Counts(0, 0, 0, 0) }
    }
}
