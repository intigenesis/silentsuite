/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */
package io.silentsuite.sync.ui.setup

import android.content.Context
import com.etebase.client.Account
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseClientCertificates
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.log.Logger
import java.io.IOException
import java.net.URI
import java.util.concurrent.atomic.AtomicReference

class BaseConfigurationFinder(
    protected val context: Context,
    protected val credentials: LoginCredentials,
    /** Asks for the second factor; the default cancels, for callers without a screen. */
    private val mfaCodes: MfaCodeProvider = MfaCodeProvider { _, _, _ -> null },
) {

    fun findInitialConfiguration(): Configuration {
        var exception: Throwable? = null

        val uri = credentials.uri ?: URI(Constants.etebaseServiceUrl)

        val canonical = credentials.replacement?.let { CanonicalLogin() }
        var etebaseSession: String? = null
        var refreshGrant: String? = null
        HttpClient.Builder(context).build().use { httpClient ->
            // The SDK can flatten OkHttp exceptions into its own connection error.
            // Capture only a classified TLS alert, scoped to this login attempt.
            val tlsFailure = AtomicReference<LoginFailureMessagePolicy.Message?>()
            val mfa = MfaLoginInterceptor(mfaCodes)
            val renewable = RenewableLogin()
            val loginHttp = httpClient.okHttpClient.newBuilder().addInterceptor { chain ->
                try {
                    chain.proceed(chain.request())
                } catch (error: IOException) {
                    LoginFailureMessagePolicy.clientCertificateAlert(error)?.let(tlsFailure::set)
                    throw error
                }
            }.apply {
                // Outside MFA so the final verification response is visible as a successful login.
                if (canonical != null) addInterceptor(canonical)
                addInterceptor(renewable)
            }.addInterceptor(mfa).build()
            try {
                val client = EtebaseClientCertificates.client(context, loginHttp, uri.toString())
                val etebase = Account.login(client, credentials.userName, credentials.password)
                etebaseSession = etebase.save(null)
                refreshGrant = renewable.grantFor(etebaseSession)
            } catch (e: java.lang.Exception) {
                Logger.log.warning("Configuration lookup failed: ${e.javaClass.name}")
                exception = mfa.failure() ?: if (e is UnauthorizedException) e
                else tlsFailure.get()?.let { LoginFailureMessagePolicy.ClientCertificateFailure(it) } ?: e
            }
        }

        return Configuration(
                uri,
                if (canonical == null) credentials.userName else canonical.username.orEmpty(),
                etebaseSession,
                exception,
                refreshGrant,
        )
    }

    // data classes

    class Configuration
    // We have to use URI here because HttpUrl is not serializable!

    (val url: URI?, val userName: String, val etebaseSession: String?, var error: Throwable?,
     /** Session renewal grant for [etebaseSession]'s token; null when the server offers none. */
     val refreshGrant: String? = null) {
        val isFailed: Boolean
            get() = this.error != null

        override fun toString(): String {
            return "BaseConfigurationFinder.Configuration(urlConfigured=" + (this.url != null) + ", userNameConfigured=" + this.userName.isNotEmpty() + ", error=" + this.error?.javaClass?.name + ", failed=" + this.isFailed + ")"
        }
    }

}

/** The SDK does not expose the username returned for an alias. Leave its response intact. */
internal class CanonicalLogin : okhttp3.Interceptor {
    @Volatile var username: String? = null
        private set

    override fun intercept(chain: okhttp3.Interceptor.Chain): okhttp3.Response {
        val request = chain.request()
        val response = chain.proceed(request)
        if (request.method == "POST" && request.url.encodedPath.endsWith(MfaLoginInterceptor.LOGIN_PATH) &&
            response.isSuccessful) {
            val limit = 64L * 1024
            val bytes = response.peekBody(limit + 1).bytes()
            val user = if (bytes.size <= limit) MfaMsgpack.decodeMap(bytes)?.get("user") as? Map<*, *> else null
            username = (user?.get("username") as? String)?.takeIf { it.isNotBlank() }
        }
        return response
    }
}

/**
 * Asks for a renewable session on every interactive sign-in and keeps the grant the server returns
 * with the login or, outside [MfaLoginInterceptor], the second-factor answer. A server without
 * session renewal ignores the flag and returns no grant: renewal then stays off for this account.
 */
internal class RenewableLogin : okhttp3.Interceptor {
    @Volatile private var answer: Pair<String, String>? = null

    /** The grant, only when it came with [session]'s token. */
    fun grantFor(session: String?): String? = answer?.let { (token, grant) ->
        grant.takeIf { session != null && io.silentsuite.sync.SessionBlob.token(session) == token }
    }

    override fun intercept(chain: okhttp3.Interceptor.Chain): okhttp3.Response {
        val request = chain.request()
        if (request.method != "POST" || !request.url.encodedPath.endsWith(MfaLoginInterceptor.LOGIN_PATH))
            return chain.proceed(request)
        val response = chain.proceed(request.newBuilder()
            .url(request.url.newBuilder().setQueryParameter("refreshable", "true").build()).build())
        if (response.isSuccessful) {
            val limit = 64L * 1024
            val bytes = response.peekBody(limit + 1).bytes()
            val body = if (bytes.size <= limit) MfaMsgpack.decodeMap(bytes) else null
            val token = body?.get("token") as? String
            val grant = body?.get("refreshToken") as? String
            answer = if (token != null && io.silentsuite.sync.SessionGrant.validGrant(grant)) token to grant!! else null
        }
        return response
    }
}
