/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.os.SystemClock
import android.provider.CalendarContract
import com.etebase.client.Client
import com.etebase.client.User
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.syncadapter.CollectionListRefresh
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import org.junit.Assert.assertTrue
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.logging.Handler
import java.util.logging.LogRecord

/**
 * Calendar syncs that Android itself schedules and starts, against a stand-in server with no collections. They
 * are seen through the line the adapter logs on its sync thread once a run is admitted, before any work.
 */
internal class CalendarWakeRuns(private val context: Context, private val account: Account) : Handler(), AutoCloseable {
    class Run(val wake: Boolean, val thread: Thread)

    private val all = CopyOnWriteArrayList<Run>()
    val wakes get() = all.filter { it.wake }
    val others get() = all.filter { !it.wake }

    /** While set, a wake's sync stays active until this opens. */
    @Volatile var hold: CountDownLatch? = null
    private val requesting: MutableSet<Thread> = ConcurrentHashMap.newKeySet()
    /** Generations for which a Notes run started. */
    val notes = CopyOnWriteArrayList<String>()
    private val previousInterceptor = HttpClient.testInterceptor
    private val previousNotesRunner = NotesSyncCoordinator.runnerOverride

    init {
        val fake = FakeEtebaseServer()
        val username = "wake-runs-${System.nanoTime()}"
        val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
        val session = com.etebase.client.Account.signup(client, User(username, "fixture@example.invalid"), "stand-in-server-only").save(null)
        HttpClient.testInterceptor = Interceptor { chain ->
            requesting += Thread.currentThread()
            fake.intercept(chain)
        }
        NotesSyncCoordinator.runnerOverride = { _, owner, generation, _ -> if (owner == account) notes += generation }
        AccountSettings.setUserData(AccountManager.get(context), account, URI(fake.baseUrl), username)
        AccountSettings(context, account).etebaseSession = session
        Logger.log.addHandler(this)
    }

    override fun publish(record: LogRecord) {
        if (record.message != "${CalendarContract.AUTHORITY} sync has been initiated.") return
        val keys = record.parameters.orEmpty().flatMap { if (it is Array<*>) it.toList() else listOf(it) }
        val wake = EXTRA_CALENDAR_WAKE in keys
        all += Run(wake, Thread.currentThread())
        if (wake) hold?.await(120, TimeUnit.SECONDS)
    }

    override fun flush() = Unit

    fun reachedServer(run: Run) = run.thread in requesting

    /** The next sync lists the server's collections, also within the few seconds in which it would reuse a listing. */
    fun forgetListing() = CollectionListRefresh.collectionLastFetchMap.keys.filter { it.startsWith("${account.name}\u0000") }
        .forEach { CollectionListRefresh.collectionLastFetchMap.remove(it) }

    fun awaitStarted(what: String, runs: () -> List<Run>, count: Int): Run {
        await("$what to start") { runs().size >= count }
        return runs()[count - 1]
    }

    fun awaitEnded(what: String, run: Run) = await("$what to end") { !run.thread.isAlive }

    /** Android decides when: it can defer a sync by 10 seconds behind another one of the same account. */
    private fun await(what: String, condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 90_000
        while (!condition()) {
            assertTrue("Timed out waiting for $what: wakes=${wakes.size} others=${others.size} " +
                "active=${ContentResolver.isSyncActive(account, CalendarContract.AUTHORITY)} " +
                "pending=${ContentResolver.isSyncPending(account, CalendarContract.AUTHORITY)}",
                SystemClock.elapsedRealtime() < deadline)
            SystemClock.sleep(50)
        }
    }

    override fun close() {
        hold?.countDown()
        hold = null
        ContentResolver.cancelSync(account, CalendarContract.AUTHORITY)
        try {
            all.forEach { awaitEnded("a sync before cleanup", it) }
        } finally {
            NotesSyncCoordinator.drainForTesting(10_000)
            NotesSyncCoordinator.runnerOverride = previousNotesRunner
            Logger.log.removeHandler(this)
            HttpClient.testInterceptor = previousInterceptor
            forgetListing()
            EtebaseLocalCache.clearUserCache(context, account.name)
        }
    }
}
