package io.silentsuite.sync.ui

import android.provider.CalendarContract
import android.provider.ContactsContract
import at.bitfire.ical4android.TaskProvider.ProviderName
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SyncStops
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException

class DebugInfoReportTest {

    private class SyntheticException(message: String, cause: Throwable) : Exception(message, cause)

    /** Its cause can be set after construction, which lets a test build a cause cycle. */
    private class CyclicException(message: String) : Exception(message) {
        var next: Throwable? = null
        override val cause: Throwable? get() = next
    }

    @Test
    fun exceptionDetailsIncludeCappedFramesForEachThrowableAndOmitMessages() {
        val root = IOException("root@example.invalid https://example.invalid/root").apply {
            stackTrace = frames("root", 1)
        }
        val cause = IllegalStateException("cause@example.invalid https://example.invalid/cause", root).apply {
            stackTrace = frames("cause", 41)
        }
        val error = SyntheticException("outer@example.invalid https://example.invalid/outer", cause).apply {
            stackTrace = frames("outer", 42)
            addSuppressed(UnsupportedOperationException("suppressed@example.invalid https://example.invalid/suppressed"))
        }

        val details = exceptionDetails(error)

        assertEquals(
            buildList {
                add(SyntheticException::class.java.name)
                for (line in 1..40)
                    add("  at ExampleSync.outer(ExampleSync.kt:$line)")
                add("  ... 2 more")
                add("Caused by: java.lang.IllegalStateException")
                for (line in 1..40)
                    add("  at ExampleSync.cause(ExampleSync.kt:$line)")
                add("  ... 1 more")
                add("Caused by: java.io.IOException")
                add("  at ExampleSync.root(ExampleSync.kt:1)")
            },
            details.lines(),
        )
        assertFalse(details.contains("@example.invalid"))
        assertFalse(details.contains("https://example.invalid/"))
    }

    private fun frames(method: String, count: Int): Array<StackTraceElement> =
        Array(count) { StackTraceElement("ExampleSync", method, "ExampleSync.kt", it + 1) }

    @Test
    fun exceptionChainStopsOnCauseCycle() {
        val first = CyclicException("a").apply { stackTrace = emptyArray() }
        val second = IllegalStateException("b", first).apply { stackTrace = emptyArray() }
        first.next = second

        assertEquals(
            listOf(CyclicException::class.java.name, "Caused by: java.lang.IllegalStateException"),
            exceptionDetails(first).lines(),
        )
    }

    @Test
    fun synchronizationInfoShowsOnlyPublicSyncTypeLabelsAfterThePhase() {
        val addressBooksAuthority = "example.invalid.addressbooks"
        val labels = mapOf(
            addressBooksAuthority to "Contacts",
            ContactsContract.AUTHORITY to "Contacts",
            CalendarContract.AUTHORITY to "Calendar",
            ProviderName.TasksOrg.authority to "Tasks (Tasks.org)",
            ProviderName.OpenTasks.authority to "Tasks (OpenTasks)",
            "example.invalid.unknown" to "Other",
        )
        for ((authority, label) in labels) {
            val info = synchronizationInfo("Creating local entries", authority, addressBooksAuthority)

            assertEquals("SYNCHRONIZATION INFO\nSynchronization phase: Creating local entries\nSync type: $label\n", info)
            assertFalse(info.contains(authority))
        }
        assertEquals(
            "SYNCHRONIZATION INFO\nSync type: Calendar\n",
            synchronizationInfo(null, CalendarContract.AUTHORITY, addressBooksAuthority),
        )
        assertEquals(
            "SYNCHRONIZATION INFO\nSynchronization phase: Creating local entries\n",
            synchronizationInfo("Creating local entries", null, addressBooksAuthority),
        )
        assertEquals("", synchronizationInfo(null, null, addressBooksAuthority))
    }

    @Test
    fun agesAreRelativeAndNeverNegative() {
        val now = 1_000_000_000_000L
        val minute = 60_000L
        assertEquals("less than a minute ago", age(now - 59_000, now))
        assertEquals("1 min ago", age(now - minute, now))
        assertEquals("119 min ago", age(now - 119 * minute, now))
        assertEquals("2 h ago", age(now - 120 * minute, now))
        assertEquals("47 h ago", age(now - 47 * 60 * minute, now))
        assertEquals("2 days ago", age(now - 48 * 60 * minute, now))
        assertEquals("in the future (device clock changed)", age(now + 1, now))
    }

    @Test
    fun syncHistoryShowsResultsAndStatesButNoIdentifiers() {
        val now = 1_000_000_000_000L
        assertEquals("Notes: last success never",
            syncHistoryLine("Notes", SyncStatusStore.Status(), now, running = false, waiting = false))
        val line = syncHistoryLine("Calendar", SyncStatusStore.Status(
            lastSuccessAt = now - 26 * 3_600_000L,
            lastFailureAt = now - 5 * 60_000L,
            lastFailureCategory = SyncStatusStore.FailureCategory.UNKNOWN,
            activeRequestId = "request-id",
            activeAttemptId = "attempt-id",
            attemptStartedAt = now - 180_000L,
            attemptRequestId = "attempt-request-id",
            structuralStorageFailure = true,
        ), now, running = true, waiting = true, stops = SyncStops.Stops(3, now - 60_000L))
        assertEquals("Calendar: last success 26 h ago, last failure 5 min ago (UNKNOWN), " +
            "stopped early 3x (all accounts), last 1 min ago, " +
            "unfinished attempt started 3 min ago, status record damaged, running now, waiting to start", line)
        assertFalse(line.contains("-id"))
    }

    @Test
    fun systemCodesReadAsWordsAndUnknownOnesKeepTheirNumber() {
        assertEquals("restricted", standbyBucket(45))
        assertEquals("active", standbyBucket(10))
        assertEquals("other (99)", standbyBucket(99))
        assertEquals("low memory", exitReason(3))
        assertEquals("not responding", exitReason(6))
        assertEquals("reason 99", exitReason(99))
    }

    @Test
    fun reportSourceLeavesOutDeviceInstallerAuthorityAndCaller() {
        val source = File("src/main/java/io/silentsuite/sync/ui/DebugInfoActivity.kt").readText()

        for (forbidden in listOf(
                "Build.MODEL", "Build.DEVICE", "Build.DISPLAY", "Build.MANUFACTURER",
                "getInstallerPackageName", "getInstallSourceInfo",
                "KEY_AUTHORITY", "KEY_CALLER", "Sentry",
                // An app stop's description and trace are free text from the system.
                "it.description", "traceInputStream", "processStateSummary", "activeNetworkInfo",
        ))
            assertFalse("DebugInfoActivity must not use $forbidden", source.contains(forbidden))
    }

    @Test
    fun screenTextDescribesWhatSharingDoes() {
        // Sharing hands only the report text to an app the user picks: nothing goes to developers
        // automatically and nothing is attached.
        val share = File("src/main/java/io/silentsuite/sync/ui/DebugInfoActivity.kt").readText()
                .substringAfter("fun onShare(").substringBefore("class ReportViewModel")
        assertFalse(share.contains("EXTRA_STREAM"))
        assertTrue(share.contains("Intent.createChooser("))

        val strings = File("src/main/res/values/strings.xml").readText()
        val text = Regex("""<string name="debug_info_more_data_shared">([^<]*)</string>""")
                .find(strings)?.groupValues?.get(1) ?: throw AssertionError("debug_info_more_data_shared not found")
        assertFalse(text.contains("developers"))
        assertTrue(text.contains("Nothing else is attached"))
        assertTrue(text.contains("app you choose"))
    }
}
