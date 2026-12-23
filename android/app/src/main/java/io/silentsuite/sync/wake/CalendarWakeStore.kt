/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import android.content.Context
import io.silentsuite.sync.ui.ExactAccountIdentity
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import org.json.JSONArray
import org.json.JSONObject
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID

internal enum class WakePhase { OFF, ENROLLING, ACTIVE }

/** A short reason for Settings. Never holds an address or server text. */
internal enum class WakeProblem { NO_ANSWER, WRONG_PUSH_SERVER, UNREACHABLE, NOT_AVAILABLE }

internal data class WakeEnrollment(
    /** Chosen here and never used again once given up, so a late DELETE of an old one is harmless. */
    val id: String,
    val instance: String,
    val startedAt: Long,
    val endpoint: String? = null,
    val p256dh: String? = null,
    val auth: String? = null,
    val challenge: String? = null,
    /** A PUT with this ID may have reached the server. */
    val sent: Boolean = false,
    val acknowledged: List<String>? = null,
    val acknowledgedAt: Long = 0,
)

internal data class WakeRecord(
    val account: ExactAccountIdentity,
    val phase: WakePhase = WakePhase.OFF,
    val enrollment: WakeEnrollment? = null,
    /** The push server the user agreed to. */
    val origin: String = "",
    val calendars: List<String> = emptyList(),
    /**
     * Set while the server may still hold a given-up registration. It names no ID, because after a
     * timeout the phone cannot know which PUT the server handled last; cleanup asks the server.
     */
    val cleanupUntil: Long? = null,
    /** Raised at each discard, so a cleanup that began earlier cannot mark a later one finished. */
    val discards: Long = 0,
    val problem: WakeProblem? = null,
    val waitForSync: Boolean = false,
    /**
     * Sent with each sync request and flipped when a requested sync starts. Android ignores a request that is
     * identical to a running sync, so without this a change late in that sync would wait for the hourly one.
     */
    val followUp: Boolean = false,
)

internal enum class WakeEndpoint { SAVED, IGNORED, UNKNOWN, WRONG_SERVER }

/** [instance] is the push instance to drop. When not [saved], the next app process would find it still on. */
internal data class WakeOff(val instance: String?, val saved: Boolean)

internal sealed interface WakeDelivery {
    data class Sync(val account: ExactAccountIdentity) : WakeDelivery
    data object Reconcile : WakeDelivery
    data object Ignored : WakeDelivery
    data object Unknown : WakeDelivery
}

/** Opt-in and enrolment state per account generation. Never calls the sync policy while holding its lock. */
internal class CalendarWakeStore(
    private val backing: Backing,
    private val clock: () -> Long = System::currentTimeMillis,
    private val newId: () -> String = { randomId() },
) {
    interface Backing {
        /** Unreadable records are left out: a missing record means off. */
        fun read(): Map<String, WakeRecord>
        /** False when it did not reach the disk. [read] may return the new value even then. */
        fun write(creationId: String, record: WakeRecord?): Boolean
    }

    private val lock = Any()
    private val revision = MutableStateFlow(0L)
    private val unsavedOff = mutableSetOf<String>()
    val changes: StateFlow<Long> get() = revision

    fun records(): List<WakeRecord> = synchronized(lock) { backing.read().values.toList() }
    fun get(creationId: String): WakeRecord? = synchronized(lock) { backing.read()[creationId] }
    fun anyEnabled(): Boolean = records().any { it.phase != WakePhase.OFF }
    fun knows(instance: String): Boolean = records().any { it.enrollment?.instance == instance }

    private fun save(creationId: String, record: WakeRecord?): Boolean = backing.write(creationId, record).also {
        // A write saves the whole file, and with it an earlier turn-off that failed.
        if (it) unsavedOff.clear()
        revision.value++
    }

    private fun update(creationId: String, change: (WakeRecord) -> WakeRecord): Boolean = synchronized(lock) {
        val current = backing.read()[creationId] ?: return@synchronized false
        val next = change(current)
        next == current || save(creationId, next)
    }

    /** Applies only while [id] is still the current enrolment. */
    private fun updateCurrent(
        creationId: String, id: String, change: (WakeRecord, WakeEnrollment) -> WakeRecord,
    ): Boolean {
        var current = false
        val saved = update(creationId) { record ->
            val enrollment = record.enrollment?.takeIf { it.id == id } ?: return@update record
            current = true
            change(record, enrollment)
        }
        return saved && current
    }

    private fun WakeRecord.replaceEnrollment(next: WakeEnrollment?, phase: WakePhase, problem: WakeProblem? = null): WakeRecord {
        val reached = enrollment?.sent == true
        return copy(phase = phase, enrollment = next, problem = problem, waitForSync = false,
            cleanupUntil = if (reached) clock() + CLEANUP_MS else cleanupUntil,
            discards = if (reached) discards + 1 else discards)
    }

    private fun WakeEnrollment.renewed() = WakeEnrollment(newId(), instance, clock(), endpoint, p256dh, auth)

    /** After consent. Saved before the push app or the server is asked for anything. */
    fun begin(account: ExactAccountIdentity, origin: String, calendars: List<String>): WakeEnrollment? = synchronized(lock) {
        val current = backing.read()[account.creationId]
        if (current != null && (current.phase != WakePhase.OFF || current.account != account)) return@synchronized null
        val enrollment = WakeEnrollment(newId(), UUID.randomUUID().toString(), clock())
        val next = (current ?: WakeRecord(account)).copy(phase = WakePhase.ENROLLING, enrollment = enrollment,
            origin = origin, calendars = normalize(calendars), problem = null, waitForSync = false)
        if (save(account.creationId, next)) return@synchronized enrollment
        // Consent that is not saved must not be used by this process either.
        save(account.creationId, current)
        null
    }

    /**
     * Always allowed and local. Null when there was nothing to turn off. This process ignores every later
     * wake even if saving failed; turning off again then retries the save.
     */
    fun turnOff(creationId: String): WakeOff? = synchronized(lock) {
        val current = backing.read()[creationId] ?: return@synchronized null
        val enrollment = current.enrollment
        if (enrollment == null && creationId !in unsavedOff) return@synchronized null
        val saved = save(creationId, if (enrollment == null) current else current.replaceEnrollment(null, WakePhase.OFF))
        if (!saved) {
            unsavedOff += creationId
            revision.value++
        }
        WakeOff(enrollment?.instance, saved)
    }

    fun offUnsaved(creationId: String): Boolean = synchronized(lock) { creationId in unsavedOff }

    /** A sync requested with [followUp] is starting: later wakes ask for one more. */
    fun syncStarted(creationId: String, followUp: Boolean) = update(creationId) { it.copy(followUp = !followUp) }

    fun remove(creationId: String): Boolean = synchronized(lock) { save(creationId, null) }

    fun endpoint(instance: String, url: String, p256dh: String?, auth: String?, temporary: Boolean): WakeEndpoint =
        synchronized(lock) {
            val record = byInstance(instance) ?: return@synchronized WakeEndpoint.UNKNOWN
            val enrollment = requireNotNull(record.enrollment)
            val creationId = record.account.creationId
            if (temporary) return@synchronized WakeEndpoint.IGNORED
            if (!endpointAllowed(record.origin, url)) {
                save(creationId, record.replaceEnrollment(null, WakePhase.OFF, WakeProblem.WRONG_PUSH_SERVER))
                return@synchronized WakeEndpoint.WRONG_SERVER
            }
            if (p256dh == null || auth == null) {
                save(creationId, record.copy(problem = WakeProblem.NO_ANSWER))
                return@synchronized WakeEndpoint.IGNORED
            }
            val same = enrollment.endpoint == url && enrollment.p256dh == p256dh && enrollment.auth == auth
            val next = when {
                same -> record.copy(problem = record.problem.takeIf { it != WakeProblem.NO_ANSWER })
                enrollment.endpoint == null -> record.copy(problem = null,
                    enrollment = enrollment.copy(endpoint = url, p256dh = p256dh, auth = auth))
                else -> record.replaceEnrollment(enrollment.renewed().copy(endpoint = url, p256dh = p256dh, auth = auth),
                    WakePhase.ENROLLING)
            }
            if (next == record || save(creationId, next)) WakeEndpoint.SAVED else WakeEndpoint.IGNORED
        }

    fun registrationFailed(instance: String): Boolean = synchronized(lock) {
        val record = byInstance(instance) ?: return@synchronized false
        save(record.account.creationId, record.copy(problem = WakeProblem.NO_ANSWER))
    }

    /** The push app dropped the subscription. Do not silently ask it again. */
    fun unregistered(instance: String): Boolean = synchronized(lock) {
        val record = byInstance(instance) ?: return@synchronized false
        save(record.account.creationId, record.replaceEnrollment(null, WakePhase.OFF, WakeProblem.NO_ANSWER))
    }

    fun deliver(instance: String, message: WakeMessage): WakeDelivery = synchronized(lock) {
        val record = byInstance(instance) ?: return@synchronized WakeDelivery.Unknown
        val enrollment = requireNotNull(record.enrollment)
        if (message.registration != enrollment.id) return@synchronized WakeDelivery.Ignored
        if (message.verify) {
            // The PUT response may not have arrived yet: the ID was saved before it was sent.
            val next = record.copy(enrollment = enrollment.copy(challenge = message.challenge))
            return@synchronized if (next == record || save(record.account.creationId, next)) WakeDelivery.Reconcile
                else WakeDelivery.Ignored
        }
        // A wake while enrolling means the server is active and its confirmation answer was lost.
        if (record.phase == WakePhase.ACTIVE) WakeDelivery.Sync(record.account) else WakeDelivery.Reconcile
    }

    private fun byInstance(instance: String) = backing.read().values.firstOrNull { it.enrollment?.instance == instance }

    /** The exact list a finished calendar sync used. True when the server should be told. */
    fun calendarsSynced(creationId: String, names: List<String>): Boolean {
        val calendars = normalize(names)
        update(creationId) { record ->
            val enrollment = record.enrollment ?: return@update record
            val kept = if (calendars.isEmpty() && enrollment.sent) record.replaceEnrollment(enrollment.renewed(), WakePhase.ENROLLING)
                else record
            kept.copy(calendars = calendars, waitForSync = false)
        }
        val record = get(creationId) ?: return false
        return record.cleanupUntil != null || record.enrollment?.challenge != null || due(record)
    }

    /** Whether the server's copy of the registration is missing, different or a day old. */
    fun due(record: WakeRecord): Boolean {
        val enrollment = record.enrollment ?: return false
        return enrollment.endpoint != null && record.calendars.isNotEmpty() && !record.waitForSync &&
            (enrollment.acknowledged != record.calendars || stale(enrollment))
    }

    fun stale(enrollment: WakeEnrollment): Boolean = clock() - enrollment.acknowledgedAt !in 0 until RENEW_MS

    /** Just before a PUT. False when [calendars] is no longer the current list, which must then not be sent. */
    fun markSent(creationId: String, id: String, calendars: List<String>): Boolean {
        var same = false
        return updateCurrent(creationId, id) { record, enrollment ->
            same = record.calendars == calendars
            if (same) record.copy(enrollment = enrollment.copy(sent = true)) else record
        } && same
    }

    /** The server answered a PUT for the current enrolment, which also replaced any older row it held. */
    fun acknowledged(creationId: String, id: String, list: List<String>, active: Boolean, problem: WakeProblem?, discards: Long) =
        updateCurrent(creationId, id) { record, enrollment ->
            record.copy(phase = if (active) WakePhase.ACTIVE else WakePhase.ENROLLING, problem = problem,
                cleanupUntil = record.cleanupUntil.takeIf { record.discards != discards },
                enrollment = enrollment.copy(acknowledged = list, acknowledgedAt = clock(),
                    challenge = enrollment.challenge.takeUnless { active }))
        }

    fun observed(creationId: String, id: String, active: Boolean, problem: WakeProblem?) =
        updateCurrent(creationId, id) { record, enrollment ->
            record.copy(phase = if (active) WakePhase.ACTIVE else WakePhase.ENROLLING, problem = problem,
                enrollment = enrollment.copy(challenge = enrollment.challenge.takeUnless { active }))
        }

    /** The server does not hold this row as confirmed any more: PUT again and wait for a new challenge. */
    fun resend(creationId: String, id: String, challenge: String?) =
        updateCurrent(creationId, id) { record, enrollment ->
            record.copy(phase = WakePhase.ENROLLING, enrollment = enrollment.copy(acknowledged = null,
                // A newer challenge may have arrived meanwhile; only the refused one is dropped.
                challenge = enrollment.challenge.takeIf { it != challenge }))
        }

    fun replaceId(creationId: String, id: String) =
        updateCurrent(creationId, id) { record, enrollment -> record.replaceEnrollment(enrollment.renewed(), WakePhase.ENROLLING) }

    /** The operator changed the push server, which needs new consent. Returns the instance to drop. */
    fun wrongServer(creationId: String, id: String): String? {
        var instance: String? = null
        val saved = updateCurrent(creationId, id) { record, enrollment ->
            instance = enrollment.instance
            record.replaceEnrollment(null, WakePhase.OFF, WakeProblem.WRONG_PUSH_SERVER)
        }
        return instance.takeIf { saved }
    }

    fun postpone(creationId: String, id: String, problem: WakeProblem?) =
        updateCurrent(creationId, id) { record, _ -> record.copy(problem = problem, waitForSync = true) }

    fun cleaned(creationId: String, discards: Long) = update(creationId) { record ->
        if (record.discards == discards) record.copy(cleanupUntil = null) else record
    }

    companion object {
        const val MAX_CALENDARS = 200
        const val RENEW_MS = 24 * 60 * 60 * 1_000L
        const val CLEANUP_MS = 14 * RENEW_MS
        private val ID = Regex("[A-Za-z0-9_-]{22}")
        private val COLLECTION = Regex("[A-Za-z0-9_-]{20,43}")
        private val ORIGIN = Regex("https://[a-z0-9-]+(\\.[a-z0-9-]+)+")
        private val TOPIC = Regex("/up[A-Za-z0-9]{12}\\?up=1")
        private val random = SecureRandom()

        fun randomId(): String = Base64.getUrlEncoder().withoutPadding()
            .encodeToString(ByteArray(16).also { random.nextBytes(it) })

        fun validId(id: String) = ID.matches(id)
        fun validOrigin(origin: String) = origin.length <= 261 && ORIGIN.matches(origin)
        fun endpointAllowed(origin: String, url: String) =
            validOrigin(origin) && url.startsWith(origin) && TOPIC.matches(url.substring(origin.length))

        /** Cut before any comparison, so an account over the limit does not look changed at every sync. */
        fun normalize(names: List<String>): List<String> =
            names.filter { COLLECTION.matches(it) }.distinct().sorted().take(MAX_CALENDARS)
    }
}

/** App-private, and excluded from backup and device transfer with every other domain. */
internal class CalendarWakePreferences(context: Context) : CalendarWakeStore.Backing {
    private val prefs = context.applicationContext.getSharedPreferences(FILE, Context.MODE_PRIVATE)

    override fun read(): Map<String, WakeRecord> = prefs.all.mapNotNull { (key, value) ->
        runCatching { decode(value as String) }.getOrNull()?.takeIf { it.account.creationId == key }?.let { key to it }
    }.toMap()

    override fun write(creationId: String, record: WakeRecord?): Boolean = prefs.edit().apply {
        if (record == null) remove(creationId) else putString(creationId, encode(record))
    }.commit()

    companion object {
        const val FILE = "calendar_wake"

        fun encode(record: WakeRecord): String = JSONObject()
            .put("type", record.account.type).put("name", record.account.name)
            .put("creationId", record.account.creationId)
            .put("phase", record.phase.name).put("origin", record.origin)
            .put("calendars", JSONArray(record.calendars))
            .putOpt("cleanupUntil", record.cleanupUntil).put("discards", record.discards)
            .putOpt("problem", record.problem?.name).put("waitForSync", record.waitForSync)
            .put("followUp", record.followUp)
            .putOpt("enrollment", record.enrollment?.let { e ->
                JSONObject().put("id", e.id).put("instance", e.instance).put("startedAt", e.startedAt)
                    .putOpt("endpoint", e.endpoint).putOpt("p256dh", e.p256dh).putOpt("auth", e.auth)
                    .putOpt("challenge", e.challenge).put("sent", e.sent)
                    .putOpt("acknowledged", e.acknowledged?.let { JSONArray(it) }).put("acknowledgedAt", e.acknowledgedAt)
            }).toString()

        fun decode(text: String): WakeRecord {
            val json = JSONObject(text)
            val phase = WakePhase.valueOf(json.getString("phase"))
            val enrollment = json.optJSONObject("enrollment")?.let { e ->
                WakeEnrollment(e.getString("id"), e.getString("instance"), e.getLong("startedAt"),
                    e.text("endpoint"), e.text("p256dh"), e.text("auth"), e.text("challenge"), e.getBoolean("sent"),
                    e.optJSONArray("acknowledged")?.strings(), e.getLong("acknowledgedAt"))
            }
            require((phase == WakePhase.OFF) == (enrollment == null))
            return WakeRecord(
                ExactAccountIdentity(json.getString("type"), json.getString("name"), json.getString("creationId")),
                phase, enrollment, json.getString("origin"), json.getJSONArray("calendars").strings(),
                if (json.has("cleanupUntil")) json.getLong("cleanupUntil") else null, json.getLong("discards"),
                json.text("problem")?.let { WakeProblem.valueOf(it) }, json.getBoolean("waitForSync"), json.getBoolean("followUp"),
            )
        }

        private fun JSONObject.text(key: String): String? = if (has(key)) getString(key) else null
        private fun JSONArray.strings(): List<String> = (0 until length()).map { getString(it) }
    }
}
