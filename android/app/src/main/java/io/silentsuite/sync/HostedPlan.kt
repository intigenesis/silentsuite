package io.silentsuite.sync

import android.content.Context
import android.os.SystemClock
import com.etebase.client.FetchOptions
import io.silentsuite.sync.birthdays.BirthdayCollections
import io.silentsuite.sync.notes.FreeNotes
import io.silentsuite.sync.syncadapter.SessionTokenCapture
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import io.silentsuite.sync.ui.setup.MfaMsgpack
import kotlinx.coroutines.flow.MutableStateFlow
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

internal data class FreePlan(
    val percent: Int?,
    val revision: Long,
    val owned: Set<String>,
    val incoming: Set<String>,
    val editable: Set<String>,
) {
    fun paused(uid: String) = (uid in owned || uid in incoming) && uid !in editable

    // A just-created calendar can appear in the inventory before it appears in the plan.
    // Unknown IDs must prevent a second automatic release or creation.
    fun soleBirthday(liveCalendars: Set<String>, generated: Set<String>): String? =
        (liveCalendars - incoming).singleOrNull()?.takeIf { it in owned && it in generated }

    fun canVacate(uid: String, type: String, content: () -> ByteArray): Boolean =
        type == Constants.ETEBASE_TYPE_CALENDAR && uid in owned && uid in editable &&
            BirthdayCollections.marker(content) != null

    fun canSelect(uid: String, type: String, content: () -> ByteArray): Boolean =
        paused(uid) && (type != Constants.ETEBASE_TYPE_CALENDAR || BirthdayCollections.allowsCollectionActions(content))
}

/** Process-only hints per account generation. The server remains authoritative for writes. */
internal class HostedPlan {
    val notes = FreeNotes(this)
    val free = MutableStateFlow<FreePlan?>(null)
    val limited = MutableStateFlow(false)
    @Volatile private var nextRead = 0L
    @Volatile private var unavailable = false

    fun inventoryChanged() { nextRead = 0 }

    @Synchronized
    internal fun refresh(http: OkHttpClient, authorization: String, force: Boolean = false): Boolean {
        if (!force && SystemClock.elapsedRealtime() < nextRead) return false
        nextRead = SystemClock.elapsedRealtime() + 30_000
        return try {
            val status = read(http, request(authorization).build()) ?: return false
            // Publish one complete decision. A failed selection read must not clear the last good one.
            free.value = when (status.get("plan")) {
                "premium", "legacy" -> null
                "free" -> {
                    val selection = read(http, request(authorization, "selection/").build()) ?: return false
                    parseFree(status, selection)
                }
                else -> return false
            }
            unavailable = false
            limited.value = false
            true
        } catch (_: Exception) {
            false
        }
    }

    private fun read(http: OkHttpClient, request: Request): JSONObject? =
        http.newCall(request).execute().use { response ->
            if (response.code == 503) unavailable = true
            if (response.code != 200) return null
            val source = response.body?.source() ?: return null
            if (source.request(262145L)) return null
            JSONObject(source.buffer.readUtf8())
        }

    fun observe(http: OkHttpClient): OkHttpClient {
        val planClient = bounded(http)
        return http.newBuilder().addInterceptor { chain ->
            val original = chain.request()
            val auth = original.header("Authorization")
            // Session endpoints carry no plan state. A session renewal's logout passes here while
            // another thread may hold this plan's monitor and wait for that renewal.
            if (auth == null || !auth.matches(token) || EtebaseClientCertificates.origin(original.url) != origin ||
                original.url.encodedPath.contains("/api/v1/authentication/"))
                return@addInterceptor chain.proceed(original)
            refresh(planClient, auth)
            // A 503 is explicit uncertainty. Do not send queued writes against stale access.
            if (unavailable && original.method !in setOf("GET", "HEAD") &&
                !original.url.encodedPath.endsWith("/list_multi/"))
                throw java.io.IOException("Hosted plan temporarily unavailable")
            val response = chain.proceed(original)
            if (response.code == 403 && isLimit(response.peekBody(8193).bytes())) {
                // A permission exception can move a queued note out of normal replay. Use the
                // SDK's temporary error path and leave dirty rows and pending revisions intact.
                limited.value = true
                response.newBuilder().code(503).build()
            } else response
        }.build()
    }

    enum class Selection { CONFIRMED, STALE, FAILED }

    /** Keep the revision the user confirmed, even if a background sync refreshes the plan. */
    fun select(context: Context, identity: CollectionLifecycleIdentity, revision: Long, vacate: Boolean = false): Selection {
        val uid = identity.collectionUid ?: return Selection.FAILED
        val plan = free.value ?: return Selection.FAILED
        if (plan.revision != revision) return Selection.STALE
        if (!identity.validate(context)) return Selection.FAILED
        if (vacate) {
            if (identity.collectionType != Constants.ETEBASE_TYPE_CALENDAR || uid !in plan.owned ||
                uid !in plan.editable) return Selection.FAILED
        } else if (!plan.paused(uid)) return Selection.FAILED
        val settings = AccountSettings(context, identity.account)
        if (!hosted(settings.uri?.toString())) return Selection.FAILED
        HttpClient.Builder(context, settings).build().use { client ->
            val capture = SessionTokenCapture()
            val http = SessionRenewal.client(context, settings, bounded(client.okHttpClient))
            val sdk = EtebaseLocalCache.getEtebase(context, http.newBuilder().addInterceptor(capture).build(), settings)
            val manager = sdk.collectionManager
            // The server denies reads of paused incoming shares. Check their pinned local copy;
            // for owned calendars, check the latest encrypted marker even if the menu is stale.
            val fetchCalendar = identity.collectionType == Constants.ETEBASE_TYPE_CALENDAR && uid in plan.owned
            if (!fetchCalendar) manager.list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1))
            if (!identity.validate(context)) return Selection.FAILED
            if (identity.collectionType == Constants.ETEBASE_TYPE_CALENDAR) {
                val cache = EtebaseLocalCache.getInstance(context, identity.account.name)
                val calendar = if (fetchCalendar) manager.fetch(uid)
                    else synchronized(cache) { cache.collectionGet(manager, uid).col }
                if (!identity.validate(context) || calendar.uid != uid || !calendar.verify() || calendar.isDeleted ||
                    calendar.collectionType != identity.collectionType) return Selection.FAILED
                synchronized(cache) { cache.admitCollections(manager, listOf(calendar)) }
                val allowed = if (vacate) plan.canVacate(uid, calendar.collectionType) { calendar.content }
                    else plan.canSelect(uid, calendar.collectionType) { calendar.content }
                if (!allowed) return Selection.FAILED
            }
            val auth = "Token " + (capture.tokenFor(origin) ?: return Selection.FAILED)
            if (!identity.validate(context)) return Selection.FAILED
            return submit(http, auth, uid, revision, vacate)
        }
    }

    @Synchronized
    internal fun submit(http: OkHttpClient, auth: String, uid: String, revision: Long, vacate: Boolean = false): Selection {
        val current = free.value ?: return Selection.FAILED
        if (current.revision != revision) return Selection.STALE
        if (unavailable) return Selection.FAILED
        if (vacate) {
            if (uid !in current.owned || uid !in current.editable) return Selection.FAILED
        } else if (!current.paused(uid)) return Selection.FAILED
        val field = if (vacate) "vacateCollection" else "editableCollection"
        val body = JSONObject().put(field, uid).put("revision", revision).toString().toByteArray()
        val post = request(auth).post(body.toRequestBody("application/json".toMediaType())).build()
        val code = http.newCall(post).execute().use { it.code }
        if (code == 503) unavailable = true
        if (code != 204 && code != 409) return Selection.FAILED
        val refreshed = refresh(http, auth, force = true)
        if (!refreshed) {
            nextRead = 0
            return Selection.FAILED
        }
        if (code == 409) return Selection.STALE
        val updated = free.value ?: return Selection.FAILED
        val applied = if (vacate) uid in updated.owned && uid !in updated.editable else uid in updated.editable
        return if (updated.revision > revision && applied) Selection.CONFIRMED else Selection.FAILED
    }

    companion object {
        private val origin = requireNotNull("https://server.silentsuite.io/".toHttpUrlOrNull())
        private val token = Regex("Token [A-Za-z0-9]{40}")
        private val generations = ConcurrentHashMap<String, HostedPlan>()
        fun forId(id: String) = generations.getOrPut(id) { HostedPlan() }
        fun hosted(url: String?) = url?.toHttpUrlOrNull() == origin
        private fun bounded(http: OkHttpClient) = http.newBuilder().cache(null)
            .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false)
            .callTimeout(8, TimeUnit.SECONDS).build()

        private fun request(auth: String, suffix: String = "") = Request.Builder()
            .url(origin.newBuilder().encodedPath("/api/v1/hosted-plan/$suffix").build())
            .header("Authorization", auth).header("Accept", "application/json").header("Cache-Control", "no-store")

        fun isLimit(bytes: ByteArray): Boolean = bytes.size <= 8192 &&
            (MfaMsgpack.decodeMap(bytes)?.get("code") == "hosted_limit" ||
                runCatching { JSONObject(bytes.toString(Charsets.UTF_8)).opt("code") == "hosted_limit" }.getOrDefault(false))

        fun parseFree(status: JSONObject, selection: JSONObject): FreePlan {
            val percent = if (status.has("storagePercent")) status.get("storagePercent") as Int else null
            require(percent == null || percent in 0..100)
            val revision = when (val value = selection.get("revision")) {
                is Int -> value.toLong()
                is Long -> value
                else -> throw IllegalArgumentException()
            }
            require(revision >= 0)
            fun ids(key: String): Set<String> {
                val list = selection.getJSONArray(key)
                return (0 until list.length()).mapTo(HashSet()) {
                    (list.get(it) as String).also { uid -> require(uid.length in 1..43) }
                }
            }
            val owned = ids("ownedCollections")
            val incoming = ids("incomingCollections")
            val editable = ids("editableCollections")
            require(owned.none { it in incoming } && editable.all { it in owned || it in incoming })
            return FreePlan(percent, revision, owned, incoming, editable)
        }
    }
}
