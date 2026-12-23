package io.silentsuite.sync

import android.content.Context
import android.security.KeyChain
import com.etebase.client.Client
import io.silentsuite.sync.ui.setup.LoginFailureMessagePolicy
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Protocol
import java.io.IOException
import java.net.Socket
import java.security.Principal
import java.util.concurrent.atomic.AtomicReference
import javax.net.ssl.SSLContext
import javax.net.ssl.X509ExtendedKeyManager

/**
 * One sign-in's or sync attempt's record of an explicit TLS alert about the client certificate,
 * from its own Etebase server only. Keeps the kind of alert, never a message, host or exception.
 */
class ClientCertificateAlerts {
    private val alert = AtomicReference<LoginFailureMessagePolicy.Message?>()

    /** The alert of the last failed request to the server, unless a later request to it succeeded. */
    val current: LoginFailureMessagePolicy.Message? get() = alert.get()

    fun record(message: LoginFailureMessagePolicy.Message?) {
        if (message != null) alert.set(message)
    }

    /**
     * Observes the final result of each request to [origin], with or without a selected certificate.
     * The SDK can flatten OkHttp exceptions into its own connection error, so the alert is taken here.
     */
    fun interceptor(origin: HttpUrl?) = Interceptor { chain ->
        val request = chain.request()
        val own = origin != null && EtebaseClientCertificates.origin(request.url) == origin
        val response = try {
            chain.proceed(request)
        } catch (error: IOException) {
            if (own) record(LoginFailureMessagePolicy.clientCertificateAlert(error))
            throw error
        }
        if (own) alert.set(null)
        response
    }

    companion object {
        private val active = ThreadLocal<ClientCertificateAlerts?>()

        /** The record of the attempt running on this thread, for the Etebase clients it builds. */
        fun current(): ClientCertificateAlerts? = active.get()

        /** Runs one background attempt with [alerts] as the record of the clients built on this thread. */
        fun <T> track(alerts: ClientCertificateAlerts, block: () -> T): T {
            val previous = active.get()
            active.set(alerts)
            try {
                return block()
            } finally {
                active.set(previous)
            }
        }
    }
}

internal object EtebaseClientCertificates {
    fun origin(url: HttpUrl): HttpUrl? =
        url.takeIf { it.isHttps && it.username.isEmpty() && it.password.isEmpty() }
            ?.newBuilder()?.encodedPath("/")?.query(null)?.fragment(null)?.build()

    private fun preferences(context: Context) =
        context.getSharedPreferences("etebase_client_certificates", Context.MODE_PRIVATE)

    fun alias(context: Context, origin: HttpUrl): String? =
        preferences(context).getString(origin.toString(), null)

    fun setAlias(context: Context, origin: HttpUrl, alias: String?) {
        preferences(context).edit().putString(origin.toString(), alias).apply()
    }

    /**
     * The client for a server with no certificate selected. A self-hosted server may ask for one
     * before it is selected. Over HTTP/2, Android's TLS stack reports its certificate_required alert
     * only as "Socket closed", so self-hosted HTTPS servers use HTTP/1.1 here too: sign-in and the
     * sync notification can then say that a certificate is needed. The hosted server is unchanged.
     */
    fun withoutCertificate(http: OkHttpClient, serverUrl: String?): OkHttpClient {
        val serverOrigin = serverUrl?.toHttpUrlOrNull()?.let(::origin)
        if (serverOrigin == null || HostedPlan.hosted(serverUrl)) return http
        return http.newBuilder().protocols(listOf(Protocol.HTTP_1_1)).build()
    }

    fun client(context: Context, http: OkHttpClient, serverUrl: String?): Client =
        Client.create(httpClient(context, http, serverUrl), serverUrl)

    /** The HTTP client for [serverUrl], with its selected client certificate if there is one. */
    fun httpClient(context: Context, http: OkHttpClient, serverUrl: String?): OkHttpClient {
        val serverOrigin = serverUrl?.toHttpUrlOrNull()?.let(::origin)
        val alias = serverOrigin?.let { alias(context, it) }
        if (serverOrigin == null || alias == null)
            return withoutCertificate(http, serverUrl)

        val appContext = context.applicationContext
        val trustManager = requireNotNull(http.x509TrustManager)
        val keyManager = object : X509ExtendedKeyManager() {
            // The TLS handshake runs off the UI thread. Keep KeyChain lookups on that path
            // so callers can also restore a session for local cryptographic operations.
            override fun getCertificateChain(requestedAlias: String?) =
                if (requestedAlias == alias) KeyChain.getCertificateChain(appContext, alias) else null

            override fun getPrivateKey(requestedAlias: String?) =
                if (requestedAlias == alias) KeyChain.getPrivateKey(appContext, alias) else null

            override fun getClientAliases(keyType: String?, issuers: Array<out Principal>?) =
                arrayOf(alias)

            override fun chooseClientAlias(keyTypes: Array<out String>?, issuers: Array<out Principal>?, socket: Socket?) =
                alias

            override fun getServerAliases(keyType: String?, issuers: Array<out Principal>?) = null

            override fun chooseServerAlias(keyType: String?, issuers: Array<out Principal>?, socket: Socket?) = null
        }
        val tls = SSLContext.getInstance("TLS").apply {
            init(arrayOf(keyManager), arrayOf(trustManager), null)
        }
        return http.newBuilder()
            .followRedirects(false)
            .followSslRedirects(false)
            // Keep HTTP/1.1 for per-path client certificate requests because HTTP/2 forbids renegotiation and post-handshake authentication (RFC 9113 §9.2).
            .protocols(listOf(Protocol.HTTP_1_1))
            .sslSocketFactory(tls.socketFactory, trustManager)
            .addInterceptor { chain ->
                val request = chain.request()
                if (origin(request.url) != serverOrigin)
                    throw IOException("TLS client certificate configured for a different server")
                chain.proceed(request)
            }
            .build()
    }
}
