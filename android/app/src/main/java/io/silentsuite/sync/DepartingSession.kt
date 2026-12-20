/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync

import android.accounts.Account
import android.accounts.AccountManager
import android.accounts.OnAccountsUpdateListener
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.VisibleForTesting
import com.etebase.client.Account as EtebaseAccount
import com.etebase.client.Client
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.ExactAccountIdentity
import okhttp3.Request
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

/**
 * Ends the server session of a main account row once that exact row is gone, whichever path removed it.
 *
 * The credential is read in memory only, while the exact generation (creation ID) is still checked, and is
 * used only after the removal is confirmed: a row that stays keeps a working session, and a same-name row added
 * later is never read. When a logout credential is readable, it is also stored for [ServerSignOutRetry] before the
 * removal, so a sign-out the server did not confirm (or a process that dies after the removal) is retried; the
 * stored record is dropped again when the exact generation is confirmed present.
 */
object DepartingSession {
    enum class Outcome { ENDED, RETRYING, UNVERIFIED }

    private class Captured(
        val identity: ExactAccountIdentity, val session: String, val server: String,
        val logout: Request?, val until: Long, val api: String?, val authorization: String?,
    ) {
        @Volatile var recorded = false
    }

    private class Pending(val future: Future<Outcome>, val recorded: Boolean)

    private lateinit var app: Context
    private val executor = Executors.newCachedThreadPool()
    private val observed = ConcurrentHashMap<ExactAccountIdentity, Captured>()
    private val outcomes = ConcurrentHashMap<ExactAccountIdentity, Pending>()

    /** SDK fallback for saved sessions with no readable logout authorization. */
    @VisibleForTesting
    internal var revoker: (session: String, server: String) -> Outcome = ::sdkLogout

    private const val OBSERVE_MS = 60_000L
    internal const val REVOKE_WAIT_MS = 5_000L

    // Called under the pair lock. Finish all fallible reads before blocking renewal.
    private fun capture(manager: AccountManager, account: Account, expectedCreationId: String?): Captured? {
        if (account.type != App.accountType) return null
        val row = manager.getAccountsByType(account.type).firstOrNull { it.name == account.name } ?: return null
        val creationId = manager.getUserData(row, AccountSettings.KEY_CREATION_ID)?.takeIf(String::isNotBlank) ?: return null
        if (expectedCreationId != null && creationId != expectedCreationId) return null
        val session = manager.getUserData(row, AccountSettings.KEY_ETEBASE_SESSION) ?: return null
        val server = manager.getUserData(row, AccountSettings.KEY_URI)
        val grant = manager.getUserData(row, AccountSettings.KEY_ETEBASE_REFRESH)
        val authorization = SessionRenewal.logoutAuthorization(grant, SessionBlob.token(session))
        val api = SessionRenewal.apiBase(server)
        val logout = if (api != null && authorization != null) SessionRenewal.logoutRequest(api, authorization) else null
        check(manager.getUserData(row, AccountSettings.KEY_CREATION_ID) == creationId)
        val captured = Captured(ExactAccountIdentity(row.type, row.name, creationId), session,
            server ?: Constants.etebaseServiceUrl, logout, SystemClock.elapsedRealtime() + OBSERVE_MS,
            api?.toString(), authorization)
        SessionRenewal.markSignOutPending(row.name, creationId)
        return captured
    }

    // Three states: only a confirmed presence drops a stored retry, and a failed lookup keeps it.
    private fun presence(manager: AccountManager, identity: ExactAccountIdentity) = ServerSignOutRetry.presence(manager, identity)

    /** Stores the retry before the removal; a failure never refuses the removal. */
    private fun rememberRetry(captured: Captured) {
        val api = captured.api ?: return
        val authorization = captured.authorization ?: return
        if (captured.logout == null || !::app.isInitialized) return
        captured.recorded = ServerSignOutRetry.remember(app, captured.identity, api, authorization)
    }

    /** The removal sent nothing: a confirmed present row drops the retry; otherwise the job decides later. */
    private fun settleUnsent(manager: AccountManager, captured: Captured, removed: Boolean) {
        if (!captured.recorded) return
        if (presence(manager, captured.identity) == ServerSignOutRecords.Presence.PRESENT) {
            runCatching { ServerSignOutRetry.forget(app, captured.identity) }
        } else if (removed) {
            outcomes[captured.identity] = Pending(FutureTask { Outcome.RETRYING }.also { it.run() }, true)
        }
    }

    /**
     * Explicit removal (no authenticator): reads the session on this thread right before the removal and revokes
     * it only when the removal answered true and that exact generation is gone.
     *
     * With [expectedCreationId], a row that now carries another generation (or whose generation cannot be read)
     * is not removed: the caller reviewed a different row, and a same-name replacement must keep its local data.
     * That verdict is taken after the session read, so a replacement that appeared while it ran refuses too, and
     * a session read that failed refuses. A row without any creation ID is still removed, because recovery removes
     * rows whose creation stopped before the ID was written (GuardedRecoveryRemoval.sameGeneration has already
     * checked them); a legacy row without a session is removed too.
     */
    fun removeExplicitly(manager: AccountManager, account: Account, expectedCreationId: String?): Boolean {
        synchronized(SessionRenewal.pairLock(account.name)) {
            val captured = runCatching { capture(manager, account, expectedCreationId) }.getOrElse { return false }
            captured?.let(::rememberRetry)
            var removed = false
            var sent = false
            try {
                if (runCatching { afterCapture() }.isFailure) return false
                if (expectedCreationId != null) {
                    val live = runCatching { manager.getUserData(account, AccountSettings.KEY_CREATION_ID) }
                        .getOrElse { return false }
                    if (!live.isNullOrBlank() && live != expectedCreationId) return false
                }
                removed = manager.removeAccountExplicitly(account)
                if (removed && captured != null &&
                    presence(manager, captured.identity) == ServerSignOutRecords.Presence.ABSENT) {
                    // A concurrent Settings allowance for this row must not send a second logout.
                    observed.remove(captured.identity)
                    revoke(captured)
                    sent = true
                }
                return removed
            } finally {
                captured?.let { c ->
                    // A concurrent allowance owns the same record (keyed by the exact generation) and settles it.
                    if (!observed.containsKey(c.identity)) {
                        SessionRenewal.signOutAbandoned(c.identity.name, c.identity.creationId)
                        if (!sent) runCatching { settleUnsent(manager, c, removed) }
                    }
                }
            }
        }
    }

    /** Replaces the immediate logout request's transport; the boundary test answers 401 with it. */
    @VisibleForTesting
    internal var sender: ((Request) -> Boolean)? = null

    /** Runs right after the session read of [removeExplicitly]; tests replace the row or fail the read here. */
    @VisibleForTesting
    internal var afterCapture: () -> Unit = {}

    /**
     * The authenticator allowed a removal (system Settings, an AccountManager.removeAccount request). An allowance
     * is not a removal: the session is revoked only when the process listener sees that exact generation gone,
     * within [OBSERVE_MS].
     */
    fun allowedRemoval(context: Context, account: Account?) {
        if (account == null || account.type != App.accountType) return
        val manager = AccountManager.get(context)
        synchronized(SessionRenewal.pairLock(account.name)) {
            val captured = runCatching { capture(manager, account, null) }.getOrNull() ?: return
            observed[captured.identity] = captured
            rememberRetry(captured)
        }
        // An abandoned allowance may never produce an account update.
        Handler(Looper.getMainLooper()).postDelayed({ settleObserved(manager) }, OBSERVE_MS)
    }

    /** Registered once from App.onCreate. */
    fun start(context: Context) {
        app = context.applicationContext
        val manager = AccountManager.get(context)
        val listener = OnAccountsUpdateListener { settleObserved(manager) }
        runCatching { manager.addOnAccountsUpdatedListener(listener, Handler(Looper.getMainLooper()), false, arrayOf(App.accountType)) }
    }

    @VisibleForTesting
    internal fun settleObserved(manager: AccountManager, now: Long = SystemClock.elapsedRealtime()) {
        for ((identity, captured) in observed) {
            synchronized(SessionRenewal.pairLock(identity.name)) {
                if (observed[identity] !== captured) return@synchronized
                val gone = presence(manager, identity) == ServerSignOutRecords.Presence.ABSENT
                if (gone || now >= captured.until) {
                    observed.remove(identity)
                    SessionRenewal.signOutAbandoned(identity.name, identity.creationId)
                    if (gone) revoke(captured) else runCatching { settleUnsent(manager, captured, false) }
                }
            }
        }
    }

    private fun revoke(captured: Captured) {
        val future = executor.submit<Outcome> {
            // 2xx ends the session and 401 rejects the credential: both leave nothing to send.
            val ended = runCatching {
                val request = captured.logout
                if (request == null) revoker(captured.session, captured.server) == Outcome.ENDED
                else sender?.invoke(request) ?: ServerSignOutRetry.send(app, request)
            }.getOrDefault(false)
            when {
                !captured.recorded -> if (ended) Outcome.ENDED else Outcome.UNVERIFIED
                // Published only once this generation's record is gone; a failed drop is retried and answered 401.
                ended && runCatching { ServerSignOutRetry.forget(app, captured.identity) }.getOrDefault(false) -> Outcome.ENDED
                else -> Outcome.RETRYING
            }
        }
        outcomes[captured.identity] = Pending(future, captured.recorded)
    }

    /** The sign-out outcome for [identity], waited for at most [REVOKE_WAIT_MS]; null when none was started. */
    fun awaitOutcome(identity: ExactAccountIdentity): Outcome? {
        val pending = outcomes.remove(identity) ?: return null
        return settle(pending, REVOKE_WAIT_MS)
    }

    private fun settle(pending: Pending, waitMs: Long): Outcome =
        runCatching { pending.future.get(waitMs, TimeUnit.MILLISECONDS) }
            .getOrDefault(if (pending.recorded) Outcome.RETRYING else Outcome.UNVERIFIED)

    /** The outcome for [identity] when it is already known, without waiting; null while it is unknown or none started. */
    fun peekOutcome(identity: ExactAccountIdentity): Outcome? {
        val pending = outcomes[identity]?.takeIf { it.future.isDone } ?: return null
        outcomes.remove(identity, pending)
        return settle(pending, 0)
    }

    /**
     * Never blocks the caller: once the outcome of [identity] settles (at most [REVOKE_WAIT_MS]), [show] gets it
     * through [post] unless the session ended. Nothing happens when none was started.
     */
    fun announceLate(identity: ExactAccountIdentity, post: (() -> Unit) -> Unit, show: (Outcome) -> Unit) {
        val pending = outcomes.remove(identity) ?: return
        executor.execute {
            val outcome = settle(pending, REVOKE_WAIT_MS)
            if (outcome != Outcome.ENDED) post { show(outcome) }
        }
    }

    @VisibleForTesting
    internal fun pendingForTest(identity: ExactAccountIdentity, future: Future<Outcome>, recorded: Boolean) {
        outcomes[identity] = Pending(future, recorded)
    }

    private fun sdkLogout(session: String, server: String): Outcome {
        val work = executor.submit<Outcome> {
            try {
                EtebaseAccount.restore(Client.create(HttpClient.sharedClient, server), session, null).logout()
                Outcome.ENDED
            } catch (e: Exception) {
                // A session the server no longer knows (for example the shared one, already ended) is ended.
                if (e.javaClass.simpleName.contains("Unauthorized")) Outcome.ENDED else Outcome.UNVERIFIED
            }
        }
        return try {
            work.get(REVOKE_WAIT_MS, TimeUnit.MILLISECONDS)
        } catch (_: Exception) {
            work.cancel(true)
            Logger.log.warning("Could not confirm the end of a departing server session")
            Outcome.UNVERIFIED
        }
    }
}
