/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync

import androidx.test.ext.junit.runners.AndroidJUnit4
import com.etebase.client.Client
import com.etebase.client.FetchOptions
import com.etebase.client.User
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.notes.TestMsgPack
import io.silentsuite.sync.ui.setup.MfaCode
import io.silentsuite.sync.ui.setup.MfaCodeProvider
import io.silentsuite.sync.ui.setup.MfaLoginInterceptor
import io.silentsuite.sync.ui.setup.RenewableLogin
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import com.etebase.client.Account as EtebaseAccount

/** The renewal pieces against the stock Etebase SDK on a device, with an in-process server. */
@RunWith(AndroidJUnit4::class)
class SessionRenewalRuntimeTest {
    private val renewed = "R".repeat(40)
    private val grant = "g".repeat(43)

    private class Sent : Interceptor {
        val tokens = CopyOnWriteArrayList<String>()
        override fun intercept(chain: Interceptor.Chain): Response {
            chain.request().header("Authorization")?.takeIf { it.startsWith("Token ") }?.let { tokens += it }
            return chain.proceed(chain.request())
        }
    }

    private fun msgpack(request: okhttp3.Request, code: Int, value: Any?) = Response.Builder().request(request)
        .protocol(Protocol.HTTP_1_1).code(code).message("x")
        .body(TestMsgPack.encode(value).toResponseBody("application/msgpack".toMediaType())).build()

    @Test
    fun aRewrittenSessionRestoresWithTheNewTokenAndRoundTripsThroughTheSdk() {
        val fake = FakeEtebaseServer()
        val sent = Sent()
        val client = Client.create(OkHttpClient.Builder().addInterceptor(sent).addInterceptor(fake).build(), fake.baseUrl)
        val saved = EtebaseAccount.signup(client, User("renewal", "fixture@example.invalid"), "fixture-only").save(null)
        val old = requireNotNull(SessionBlob.token(saved))
        val rewritten = requireNotNull(SessionBlob.withToken(saved, old, renewed))
        val restored = EtebaseAccount.restore(client, rewritten, null)
        restored.collectionManager.list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1))
        assertEquals("Token $renewed", sent.tokens.last())
        // The SDK saves the rewritten session again with the new token and the same account.
        val again = restored.save(null)
        assertEquals(renewed, SessionBlob.token(again))
        assertTrue(EtebaseAccount.restore(client, saved, null).invitationManager.pubkey
            .contentEquals(EtebaseAccount.restore(client, again, null).invitationManager.pubkey))
    }

    @Test
    fun theStockSdkAcceptsARenewalGrantInLoginAndSecondFactorAnswers() {
        for (mfa in listOf(false, true)) {
            val fake = FakeEtebaseServer()
            var signup: Map<*, *>? = null
            val urls = CopyOnWriteArrayList<String>()
            val login = Interceptor { chain ->
                val request = chain.request()
                val path = request.url.encodedPath
                urls += request.url.toString()
                val body = request.body?.let { Buffer().also(it::writeTo).readByteArray() }
                when {
                    path.endsWith("/authentication/signup/") -> {
                        signup = TestMsgPack.decode(body!!) as Map<*, *>
                        chain.proceed(request)
                    }
                    path.endsWith("/authentication/login_challenge/") -> msgpack(request, 200,
                        linkedMapOf("salt" to signup!!["salt"], "challenge" to ByteArray(32), "version" to 1L))
                    mfa && path.endsWith("/authentication/login/") -> msgpack(request, 401,
                        linkedMapOf("code" to "mfa_required", "mfaToken" to "pending", "methods" to listOf("totp")))
                    path.endsWith("/authentication/login/") || path.endsWith("/authentication/mfa/verify/") -> {
                        val user = signup!!["user"] as Map<*, *>
                        msgpack(request, 200, linkedMapOf(
                            "token" to renewed,
                            "user" to linkedMapOf("username" to user["username"], "email" to user["email"],
                                "pubkey" to signup!!["pubkey"], "encryptedContent" to signup!!["encryptedContent"]),
                            "refreshToken" to grant,
                        ))
                    }
                    else -> chain.proceed(request)
                }
            }
            val renewable = RenewableLogin()
            val http = OkHttpClient.Builder().addInterceptor(renewable)
                .addInterceptor(MfaLoginInterceptor(MfaCodeProvider { _, _, _ -> MfaCode("totp", "123456") }))
                .addInterceptor(login).addInterceptor(fake).build()
            val client = Client.create(http, fake.baseUrl)
            EtebaseAccount.signup(client, User("login", "fixture@example.invalid"), "fixture-only")
            val session = EtebaseAccount.login(client, "login", "fixture-only").save(null)
            assertEquals(renewed, SessionBlob.token(session))
            assertEquals(grant, renewable.grantFor(session))
            assertTrue(urls.any { it.endsWith("/authentication/login/?refreshable=true") })
        }
    }

    @Test
    fun anSdkRequestRefusedForAnExpiredTokenRenewsAndResendsWithTheStoredRenewedSession() {
        val fake = FakeEtebaseServer()
        val saved = EtebaseAccount.signup(Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl),
            User("expired", "fixture@example.invalid"), "fixture-only").save(null)
        val old = requireNotNull(SessionBlob.token(saved))
        val store = object : SessionStore {
            var session = saved
            var stored: String? = "0".repeat(64) + "." + grant  // bound to another token: ignored
            override val lockKey = "runtime-" + UUID.randomUUID()
            override fun read() = SessionBlob.token(session)?.let { SessionPair(session, it, stored) }
            override fun writeGrant(value: String?) = true.also { stored = value }
            override fun writeSession(value: String) = true.also { session = value }
        }
        val refreshes = AtomicInteger()
        val expiry = Interceptor { chain ->
            val request = chain.request()
            when {
                request.url.encodedPath.endsWith("/authentication/refresh_session/") -> {
                    refreshes.incrementAndGet()
                    msgpack(request, 200, linkedMapOf("token" to renewed, "refreshToken" to grant.uppercase()))
                }
                request.header("Authorization") == "Token $old" -> msgpack(request, 401, linkedMapOf("detail" to "Invalid token."))
                else -> chain.proceed(request)
            }
        }
        val sent = Sent()
        val api = fake.baseUrl.toHttpUrl().resolve("api/v1/")!!
        val http = OkHttpClient.Builder().addInterceptor(SessionRenewalInterceptor(api, store)).addInterceptor(sent)
            .addInterceptor(expiry).addInterceptor(fake).build()
        val sdk = EtebaseAccount.restore(Client.create(http, fake.baseUrl), saved, null)
        // An existing install with no usable grant keeps today's refusal.
        assertTrue(runCatching { sdk.collectionManager.list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1)) }
            .exceptionOrNull() is com.etebase.client.exceptions.UnauthorizedException)
        assertEquals(0, refreshes.get())
        store.stored = SessionGrant.encode(old, grant)
        sdk.collectionManager.list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1))
        assertEquals(1, refreshes.get())
        assertEquals(listOf("Token $old", "Token $renewed"), sent.tokens.takeLast(2))
        assertEquals(renewed, SessionBlob.token(store.session))
        assertEquals(grant.uppercase(), SessionGrant.decode(store.stored, renewed))
        // The same SDK object keeps working: its held token maps to the stored one, no new renewal.
        sdk.collectionManager.list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1))
        assertEquals("Token $renewed", sent.tokens.last())
        assertEquals(1, refreshes.get())
    }
}
