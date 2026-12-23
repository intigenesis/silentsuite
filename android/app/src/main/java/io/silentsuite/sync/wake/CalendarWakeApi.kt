/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.EtebaseClientCertificates
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.SessionBlob
import io.silentsuite.sync.SessionRenewal
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

internal sealed interface WakeReply {
    data class State(val id: String?, val active: Boolean, val problem: WakeProblem?) : WakeReply
    data object Deleted : WakeReply
    /** The challenge is wrong, or belongs to a row the server no longer has. */
    data object NotConfirmed : WakeReply
    data object Conflict : WakeReply
    data object EndpointRefused : WakeReply
    data object Limited : WakeReply
    data object Rejected : WakeReply
    data object Unauthorized : WakeReply
    data object Unavailable : WakeReply
    /** No clear answer: the server may or may not have handled the request. */
    data object Failed : WakeReply
}

internal sealed interface WakeDiscovery {
    data class Supported(val origin: String) : WakeDiscovery
    data object Unavailable : WakeDiscovery
    data object Failed : WakeDiscovery
}

internal interface CalendarWakeApi {
    fun state(): WakeReply
    fun put(enrollment: WakeEnrollment, calendars: List<String>): WakeReply
    fun confirm(id: String, challenge: String): WakeReply
    fun delete(id: String): WakeReply
}

/** What an error status means for the phone. [code] is the server's own short code, if it sent one. */
internal fun wakeFailure(status: Int, code: String?, confirming: Boolean): WakeReply = when {
    status == 401 -> WakeReply.Unauthorized
    confirming && (status == 403 || (status == 404 && code == "unknown_registration")) -> WakeReply.NotConfirmed
    // An older server answers 404 or redirects.
    status == 404 || status in 300..399 -> WakeReply.Unavailable
    status == 409 -> WakeReply.Conflict
    status == 429 -> WakeReply.Limited
    status == 422 && code == "endpoint_not_allowed" -> WakeReply.EndpointRefused
    status == 408 || status >= 500 -> WakeReply.Failed
    else -> WakeReply.Rejected
}

/** Exactly the number 1. JSONObject's typed getters would also accept 1.5 and "1". */
internal fun isWakeVersion(value: Any?): Boolean = value == 1

internal fun wakeProblem(lastError: String?): WakeProblem? = when (lastError) {
    null, "rate_limited" -> null
    else -> WakeProblem.UNREACHABLE
}

internal class CalendarWakeHttp(client: OkHttpClient, api: HttpUrl, private val token: String) : CalendarWakeApi {
    private val base = requireNotNull(api.resolve("calendar-wake/"))
    private val http = client.newBuilder().cache(null).callTimeout(15, TimeUnit.SECONDS)
        .followRedirects(false).followSslRedirects(false).build()

    fun discover(): WakeDiscovery = try {
        execute("", "GET", null) { status, body ->
            when {
                status == 200 -> discovered(body)
                status == 401 || status == 408 || status == 429 || status >= 500 -> WakeDiscovery.Failed
                else -> WakeDiscovery.Unavailable
            }
        }
    } catch (_: IOException) {
        WakeDiscovery.Failed
    }

    override fun state() = call("registration/", "GET", null)

    override fun put(enrollment: WakeEnrollment, calendars: List<String>) =
        call("registration/${enrollment.id}/", "PUT", JSONObject()
            .put("endpoint", enrollment.endpoint).put("p256dh", enrollment.p256dh).put("auth", enrollment.auth)
            .put("collections", JSONArray(calendars)))

    override fun confirm(id: String, challenge: String) =
        call("registration/$id/confirm/", "POST", JSONObject().put("challenge", challenge), confirming = true)

    override fun delete(id: String) = call("registration/$id/", "DELETE", null)

    private fun call(path: String, method: String, body: JSONObject?, confirming: Boolean = false): WakeReply = try {
        execute(path, method, body) { status, answer ->
            when {
                method == "DELETE" && status == 204 -> WakeReply.Deleted
                method != "DELETE" && status == 200 -> answer?.let { parseState(it) } ?: WakeReply.Failed
                else -> wakeFailure(status, answer?.optString("code"), confirming)
            }
        }
    } catch (_: IOException) {
        WakeReply.Failed
    }

    private fun parseState(json: JSONObject): WakeReply? {
        if (!json.has("id") || !json.has("active")) return null
        val id = if (json.isNull("id")) null
            else json.optString("id").takeIf { CalendarWakeStore.validId(it) } ?: return null
        return WakeReply.State(id, json.optBoolean("active"),
            wakeProblem(if (json.isNull("lastError")) null else json.optString("lastError")))
    }

    private fun <T> execute(path: String, method: String, body: JSONObject?, read: (Int, JSONObject?) -> T): T {
        // Bytes, not a String: OkHttp would add a charset to the content type.
        val content: RequestBody? = body?.toString()?.toByteArray()?.toRequestBody("application/json".toMediaType())
        val request = Request.Builder().url(requireNotNull(base.resolve("./$path")))
            .header("Authorization", "Token $token").header("Accept", "application/json")
            .method(method, content).build()
        return http.newCall(request).execute().use { response ->
            val text = response.peekBody(MAX_BODY).string()
            read(response.code, runCatching { JSONObject(text) }.getOrNull())
        }
    }

    companion object {
        private const val MAX_BODY = 64L * 1024

        internal fun discovered(body: JSONObject?): WakeDiscovery {
            val origin = body?.optString("origin").orEmpty()
            return if (isWakeVersion(body?.opt("version")) && CalendarWakeStore.validOrigin(origin))
                WakeDiscovery.Supported(origin) else WakeDiscovery.Unavailable
        }

        /** Runs [action] with the account's own client and session. Null when the row or its session is gone. */
        fun <T> open(context: Context, account: Account, creationId: String, action: (CalendarWakeHttp) -> T): T? {
            val settings = AccountSettings(context, account)
            val manager = AccountManager.get(context)
            val url = manager.getUserData(account, AccountSettings.KEY_URI)
            val api = SessionRenewal.apiBase(url) ?: return null
            return HttpClient.Builder(context, settings, interactiveCertificates = false, networkLogging = false).build().use { http ->
                val renewing = SessionRenewal.client(context, settings, http.okHttpClient, creationId)
                val client = EtebaseClientCertificates.httpClient(context, renewing, url)
                val token = manager.getUserData(account, AccountSettings.KEY_ETEBASE_SESSION)?.let { SessionBlob.token(it) }
                // Read last: the session must belong to the generation this call is for.
                val current = manager.getUserData(account, AccountSettings.KEY_CREATION_ID) == creationId
                if (token == null || !current) null else action(CalendarWakeHttp(client, api, token))
            }
        }
    }
}
