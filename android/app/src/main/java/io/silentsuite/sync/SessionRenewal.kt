/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.setup.MfaMsgpack
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * Renews an expired sync session with the renewal grant the server returned at sign-in, so the
 * user is only asked to sign in again when the session can't be renewed.
 *
 * Renewal is reactive only: it runs after an HTTP 401 to a `Token` request on this account's
 * server ([SessionRenewalInterceptor]), never for other status codes, network errors or the
 * authentication endpoints themselves. The request that got the 401 is re-sent once with the new
 * token; the server refuses a stale token before the handler runs, so the re-send is safe. When
 * renewal is not possible the original 401 goes to the existing sign-in-again path unchanged.
 */
internal object SessionRenewal {
    private val renewalLocks = ConcurrentHashMap<String, Any>()
    private val pairLocks = ConcurrentHashMap<String, Any>()
    private val signOutPending: MutableSet<String> = ConcurrentHashMap.newKeySet()

    /** Serializes renewals of one account across threads. Held over the refresh request. */
    internal fun renewalLock(name: String): Any = renewalLocks.getOrPut(name) { Any() }

    /**
     * Held briefly by everything that reads-then-writes or clears an account's session and grant:
     * renewal reads and commits, sign in again, password change, sign-out and removal. Never held
     * over a network call, so sign-out never waits for a renewal. Taken after the renewal lock and
     * before `AccountSettings::class.java`, never the other way round.
     */
    fun pairLock(name: String): Any = pairLocks.getOrPut(name) { Any() }

    private fun marker(name: String, creationId: String) = "$name\u0000$creationId"

    fun signOutPending(name: String, creationId: String) = marker(name, creationId) in signOutPending

    /** A sign-out that marked [endSession] and then did not remove the row lets renewal adopt again. */
    fun signOutAbandoned(name: String, creationId: String) {
        signOutPending.remove(marker(name, creationId))
    }

    sealed class Refresh {
        class Rotated(val token: String, val grant: String) : Refresh()
        object Refused : Refresh()
    }

    /**
     * Returns the token to re-send the failed request with, or null for the existing refusal path.
     * [refresh] throws [IOException] for anything but a clear answer; that propagates as a network
     * failure and keeps the grant. [logout] is a best-effort server logout of a discarded token.
     */
    fun renew(store: SessionStore, failed: String, refresh: (String) -> Refresh, logout: (String) -> Unit): String? {
        val (token, orphan) = synchronized(renewalLock(store.lockKey)) { renewLocked(store, failed, refresh) }
        // Outside the renewal lock: the logout passes the client's other interceptors, which may wait
        // on a monitor held by a thread that is itself waiting for this renewal lock.
        orphan?.let(logout)
        return token
    }

    /** The token to re-send with, and a token the server rotated to that was not stored. */
    private fun renewLocked(store: SessionStore, failed: String, refresh: (String) -> Refresh): Pair<String?, String?> {
        val seen = synchronized(pairLock(store.lockKey)) { store.read() } ?: return null to null
        // Same row and generation: another holder renewed, or the same user signed in again.
        if (seen.token != failed) return seen.token to null
        val grant = seen.grant ?: return null to null
        return when (val result = refresh(grant)) {
            is Refresh.Refused -> {
                synchronized(pairLock(store.lockKey)) {
                    val now = store.read()
                    if (now != null && now.session == seen.session && now.storedGrant == seen.storedGrant)
                        store.writeGrant(null)
                }
                null to null
            }
            is Refresh.Rotated -> {
                val session = SessionBlob.withToken(seen.session, failed, result.token)
                // One critical section for the whole pair: a sign-out right after it finds the new
                // grant and logs it out, and guards accept the rotation as soon as the session changes.
                val committed = session != null && synchronized(pairLock(store.lockKey)) {
                    val now = store.read()
                    // Compare-and-swap: a sign-in, sign-out or password change since the read wins.
                    val stored = now != null && now.session == seen.session && now.storedGrant == seen.storedGrant &&
                        // Grant cleared first, so a torn write never pairs a grant with another session.
                        store.writeGrant(null) && store.writeSession(session)
                    if (stored) {
                        recordRotation(seen.session, session)
                        // Without the new grant the next expiry falls back to signing in again.
                        store.writeGrant(SessionGrant.encode(result.token, result.grant))
                    }
                    stored
                }
                // The server already rotated: end the orphaned session instead of storing it.
                if (committed) result.token to null else null to result.token
            }
        }
    }

    private val rotations = object : LinkedHashMap<String, String>() {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, String>?) = size > 64
    }

    private fun recordRotation(from: String, to: String) = synchronized(rotations) {
        rotations[sha256Hex(from)] = sha256Hex(to)
    }

    /**
     * Whether [current] is [original] or was renewed from it in this process. Renewal keeps the row
     * and generation, so guards that pin a session accept it; a sign-in replacement still differs.
     */
    fun sameSession(original: String, current: String?): Boolean {
        if (current == null) return false
        if (original == current) return true
        val target = sha256Hex(current)
        var at = sha256Hex(original)
        synchronized(rotations) {
            repeat(64) {
                at = rotations[at] ?: return false
                if (at == target) return true
            }
        }
        return false
    }

    /**
     * Installs renewal outermost on an account's client, so interceptors added earlier (such as
     * [io.silentsuite.sync.syncadapter.SessionTokenCapture]) see the token actually sent. An account
     * without a generation id keeps today's behavior. A run that captured its token for one generation
     * passes it as [generation], so a row replaced since then gets no renewal from that run.
     */
    fun client(
        context: Context, settings: AccountSettings, http: OkHttpClient,
        generation: String? = settings.accountManager.getUserData(settings.account, AccountSettings.KEY_CREATION_ID),
    ): OkHttpClient {
        if (http.interceptors.any { it is SessionRenewalInterceptor }) return http
        val creationId = pinned(settings.accountManager.getUserData(settings.account, AccountSettings.KEY_CREATION_ID),
            generation) ?: return http
        val api = apiBase(settings.accountManager.getUserData(settings.account, AccountSettings.KEY_URI)) ?: return http
        val renewal = SessionRenewalInterceptor(api, AccountSessionStore(context, settings.account, creationId))
        return http.newBuilder().apply { interceptors().add(0, renewal) }.build()
    }

    /** The row's current generation when it is the one [generation] names; null means no renewal. */
    internal fun pinned(current: String?, generation: String?): String? =
        current?.takeIf { it.isNotBlank() && it == generation }

    /** The SDK's API root: the server URL joined with `api/v1/`, as the SDK does. */
    fun apiBase(serverUrl: String?): HttpUrl? = serverUrl?.toHttpUrlOrNull()?.resolve("api/v1/")

    /**
     * Sign-out and removal: marks the generation so no renewal starts, clears the grant locally from
     * the latest stored pair, then makes one best-effort, short server logout with it so a copy of
     * the grant dies too. A session without a usable grant (signed in before renewal, or after a
     * password change) is logged out with its access token instead. Failure never blocks the local
     * sign-out.
     */
    fun endSession(context: Context, account: Account, creationId: String) {
        val manager = AccountManager.get(context)
        val (api, authorization) = synchronized(pairLock(account.name)) {
            signOutPending.add(marker(account.name, creationId))
            if (manager.getUserData(account, AccountSettings.KEY_CREATION_ID) != creationId) return
            val stored = manager.getUserData(account, AccountSettings.KEY_ETEBASE_REFRESH)
            val token = manager.getUserData(account, AccountSettings.KEY_ETEBASE_SESSION)?.let(SessionBlob::token)
            if (stored != null) AccountSettings.writeVerified(manager, account, AccountSettings.KEY_ETEBASE_REFRESH, null)
            apiBase(manager.getUserData(account, AccountSettings.KEY_URI)) to logoutAuthorization(stored, token)
        }
        if (api == null || authorization == null) return
        val app = context.applicationContext
        thread(name = "session-logout") {
            runCatching {
                HttpClient.Builder(app).build().use { http ->
                    http.okHttpClient.newBuilder().callTimeout(10, TimeUnit.SECONDS).build()
                        .newCall(logoutRequest(api, authorization)).execute().close()
                }
            }
        }
    }

    /** The grant when it belongs to [token], else the access token itself; null when neither is usable. */
    internal fun logoutAuthorization(storedGrant: String?, token: String?): String? =
        SessionGrant.decode(storedGrant, token)?.let { "Refresh $it" }
            ?: token?.takeIf { SessionGrant.validToken(it) }?.let { "Token $it" }

    fun logoutRequest(api: HttpUrl, authorization: String): Request = Request.Builder()
        .url(requireNotNull(api.resolve("authentication/logout/")))
        .header("Authorization", authorization)
        .post(ByteArray(0).toRequestBody(null))
        .build()

    internal fun sha256Hex(value: String): String = MessageDigest.getInstance("SHA-256")
        .digest(value.toByteArray(Charsets.UTF_8)).joinToString("") { "%02x".format(it) }
}

/** One stored session, its access token, and the stored grant record (bound by [SessionGrant]). */
internal class SessionPair(val session: String, val token: String, val storedGrant: String?) {
    val grant: String? get() = SessionGrant.decode(storedGrant, token)
}

internal interface SessionStore {
    /** The account name; renewal and pair locks are keyed by it. */
    val lockKey: String

    /** The exact generation's pair, or null when its row or generation is gone or sign-out is pending. */
    fun read(): SessionPair?
    fun writeGrant(value: String?): Boolean
    fun writeSession(value: String): Boolean
}

internal class AccountSessionStore(
    context: Context,
    private val account: Account,
    private val creationId: String,
) : SessionStore {
    private val manager = AccountManager.get(context)
    override val lockKey: String = account.name

    override fun read(): SessionPair? {
        if (SessionRenewal.signOutPending(account.name, creationId)) return null
        if (ExactAccountRouting.validate(account, creationId, App.accountType, manager) == null) return null
        val session = manager.getUserData(account, AccountSettings.KEY_ETEBASE_SESSION) ?: return null
        val token = SessionBlob.token(session) ?: return null
        return SessionPair(session, token, manager.getUserData(account, AccountSettings.KEY_ETEBASE_REFRESH))
    }

    override fun writeGrant(value: String?) =
        AccountSettings.writeVerified(manager, account, AccountSettings.KEY_ETEBASE_REFRESH, value)

    override fun writeSession(value: String) =
        AccountSettings.writeVerified(manager, account, AccountSettings.KEY_ETEBASE_SESSION, value)
}

/**
 * AccountManager has no multi-key transaction, so the grant is stored with a digest of the access
 * token it belongs to and ignored when that is not the stored session's token. A torn write then
 * fails closed to signing in again instead of renewing another session.
 */
internal object SessionGrant {
    private val GRANT = Regex("[A-Za-z0-9_-]{43}")
    private val TOKEN = Regex("[A-Za-z0-9]{40}")

    fun validGrant(grant: String?) = grant != null && GRANT.matches(grant)
    fun validToken(token: String?) = token != null && TOKEN.matches(token)

    fun encode(token: String, grant: String): String {
        require(validGrant(grant))
        return SessionRenewal.sha256Hex(token) + "." + grant
    }

    /** The grant record for [session], or null when [grant] is missing or not for its token. */
    fun encodeFor(session: String?, token: String?, grant: String?): String? {
        if (session == null || !validGrant(grant) || token == null || SessionBlob.token(session) != token) return null
        return encode(token, requireNotNull(grant))
    }

    fun decode(stored: String?, token: String?): String? {
        if (stored == null || token == null) return null
        val parts = stored.split('.', limit = 2)
        return parts.takeIf { it.size == 2 && it[0] == SessionRenewal.sha256Hex(token) && validGrant(it[1]) }?.get(1)
    }
}

/**
 * The renewal step at the HTTP layer of one account's client. Only a 401 status counts; response
 * text is never read for it.
 */
internal class SessionRenewalInterceptor(
    private val api: HttpUrl,
    private val store: SessionStore,
) : Interceptor {
    /** A token this client's SDK object still holds, mapped to the stored one that replaced it. */
    @Volatile private var replaced: Pair<String, String>? = null

    override fun intercept(chain: Interceptor.Chain): Response {
        val original = chain.request()
        val header = original.header("Authorization")
        if (header == null || !header.startsWith("Token ") || !covered(original.url)) return chain.proceed(original)
        val held = header.removePrefix("Token ")
        val sent = replaced?.takeIf { it.first == held }?.second ?: held
        val response = chain.proceed(withToken(original, sent))
        if (response.code != 401) return response
        // OkHttp allows another proceed only after this response is closed; keep its body to return it.
        val body = response.peekBody(MAX_BODY).bytes()
        val type = response.body?.contentType()
        response.close()
        val refusal = response.newBuilder().body(body.toResponseBody(type)).build()
        val renewed = SessionRenewal.renew(store, sent,
            refresh = { grant -> refresh(chain, grant) },
            logout = { token -> runCatching { short(chain).proceed(SessionRenewal.logoutRequest(api, "Token $token")).close() } },
        ) ?: return refusal
        replaced = held to renewed
        return chain.proceed(withToken(original, renewed))
    }

    /** This account's server, outside the authentication endpoints. */
    private fun covered(url: HttpUrl): Boolean {
        if (url.scheme != api.scheme || url.host != api.host || url.port != api.port) return false
        val path = url.encodedPath
        if (!path.startsWith(api.encodedPath)) return false
        val auth = api.encodedPath + "authentication/"
        return !(path.startsWith(auth + "login") || path.startsWith(auth + "refresh_session/") ||
            path.startsWith(auth + "logout/") || path.startsWith(auth + "mfa/") || path.startsWith(auth + "signup/"))
    }

    private fun refresh(chain: Interceptor.Chain, grant: String): SessionRenewal.Refresh {
        val request = Request.Builder()
            .url(requireNotNull(api.resolve("authentication/refresh_session/")))
            .header("Authorization", "Refresh $grant")
            .header("Accept", "application/msgpack")
            .post(ByteArray(0).toRequestBody(null))
            .build()
        short(chain).proceed(request).use { response ->
            if (response.code == 401) return SessionRenewal.Refresh.Refused
            // Never the response text: it may carry the new credentials.
            if (response.code != 200) throw IOException("Session renewal unavailable (HTTP ${response.code})")
            val bytes = response.peekBody(MAX_BODY + 1).bytes()
            val answer = if (bytes.size <= MAX_BODY) MfaMsgpack.decodeMap(bytes) else null
            val token = answer?.get("token") as? String
            val grant = answer?.get("refreshToken") as? String
            if (!SessionGrant.validToken(token) || !SessionGrant.validGrant(grant))
                throw IOException("Session renewal answer unreadable")
            return SessionRenewal.Refresh.Rotated(requireNotNull(token), requireNotNull(grant))
        }
    }

    private fun short(chain: Interceptor.Chain) = chain
        .withConnectTimeout(15, TimeUnit.SECONDS)
        .withReadTimeout(15, TimeUnit.SECONDS)
        .withWriteTimeout(15, TimeUnit.SECONDS)

    private fun withToken(request: Request, token: String) =
        request.newBuilder().header("Authorization", "Token $token").build()

    private companion object {
        const val MAX_BODY = 64L * 1024
    }
}
