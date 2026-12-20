/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync

import android.accounts.AccountManager
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.util.AtomicFile
import androidx.annotation.VisibleForTesting
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.ExactAccountIdentity
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Retries the server sign-out of a removed account whose immediate attempt was not confirmed, about hourly for at
 * most [ServerSignOutRecords.KEEP_MS] after the sign-out.
 *
 * One record per exact generation holds only the server API base, one logout credential (the refresh grant where it
 * belongs to the token, else the token) and the cutoff. The file is app-private under noBackupFilesDir, and the
 * backup and device-transfer rules exclude every domain. A record stays on the device until the server confirms
 * (2xx) or rejects (401) the credential, or until the cutoff; if the app never runs again, it stays.
 */
object ServerSignOutRetry {
    const val JOB_ID = 0x535358
    private const val FILE = "server-sign-out.json"
    private const val PERIOD_MS = 60 * 60 * 1_000L

    /** Wall clock; the boundary test moves it past the grace period. */
    @VisibleForTesting
    @Volatile internal var clock: () -> Long = System::currentTimeMillis

    @Volatile private var shared: ServerSignOutRecords? = null

    fun records(context: Context): ServerSignOutRecords = shared ?: synchronized(this) {
        shared ?: ServerSignOutRecords(FileStore(context.applicationContext)) { clock() }.also { shared = it }
    }

    /** Stores the retry for [identity]. False when it could not be stored; never throws. */
    fun remember(context: Context, identity: ExactAccountIdentity, api: String, authorization: String): Boolean {
        val records = runCatching { records(context) }.getOrElse { return false }
        return records.remember(ServerSignOutRecords.Record(identity, api, authorization,
            clock() + ServerSignOutRecords.KEEP_MS)) { ensureScheduled(context) }
    }

    fun forget(context: Context, identity: ExactAccountIdentity): Boolean = records(context).drop(identity)

    fun has(context: Context, identity: ExactAccountIdentity): Boolean =
        runCatching { records(context).has(identity) }.getOrDefault(true)

    /** App start: drops expired records locally and reschedules the job while records remain. Never throws. */
    fun start(context: Context) {
        runCatching {
            if (!File(context.noBackupFilesDir, FILE).exists()) return
            records(context).start { ensureScheduled(context) }
        }.onFailure { Logger.log.warning("Could not check pending server sign-outs") }
    }

    /** False when the job could not be scheduled; the next app start tries again. */
    fun ensureScheduled(context: Context): Boolean {
        val app = context.applicationContext
        val jobs = app.getSystemService(JobScheduler::class.java) ?: return false
        if (jobs.getPendingJob(JOB_ID) != null) return true
        val result = jobs.schedule(JobInfo.Builder(JOB_ID, ComponentName(app, ServerSignOutRetryService::class.java))
            .setPeriodic(PERIOD_MS)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setPersisted(true)
            .build())
        return result == JobScheduler.RESULT_SUCCESS
    }

    /** One pass; cancels the job when no record is left. [send] is replaced by the boundary test only. */
    fun runPass(
        context: Context,
        stop: () -> Boolean = { false },
        send: (ServerSignOutRecords.Record) -> Boolean = { send(context, it) },
    ) {
        val records = records(context)
        val manager = AccountManager.get(context)
        records.pass({ presence(manager, it) }, send, stop)
        records.whenEmpty {
            File(context.noBackupFilesDir, FILE).delete()
            context.getSystemService(JobScheduler::class.java)?.cancel(JOB_ID)
        }
    }

    fun presence(manager: AccountManager, identity: ExactAccountIdentity): ServerSignOutRecords.Presence = runCatching {
        if (manager.getAccountsByType(identity.type).any {
                it.name == identity.name && manager.getUserData(it, AccountSettings.KEY_CREATION_ID) == identity.creationId
            }) ServerSignOutRecords.Presence.PRESENT else ServerSignOutRecords.Presence.ABSENT
    }.getOrDefault(ServerSignOutRecords.Presence.UNKNOWN)

    private fun send(context: Context, record: ServerSignOutRecords.Record): Boolean =
        request(record)?.let { send(context, it) } ?: false

    /** The logout request for [record]: its own API base and its one stored credential. */
    fun request(record: ServerSignOutRecords.Record): Request? =
        record.api.toHttpUrlOrNull()?.let { SessionRenewal.logoutRequest(it, record.authorization) }

    /** True when the server ended the session (2xx) or rejected the credential (401); both leave nothing to send. */
    fun send(context: Context, request: Request): Boolean = runCatching {
        HttpClient.Builder(context.applicationContext, interactiveCertificates = false).build().use { http ->
            http.okHttpClient.newBuilder().callTimeout(DepartingSession.REVOKE_WAIT_MS, TimeUnit.MILLISECONDS).build()
                .newCall(request).execute().use { ServerSignOutRecords.terminal(it.code) }
        }
    }.getOrDefault(false)

    private class FileStore(private val context: Context) : ServerSignOutRecords.Store {
        private val file get() = AtomicFile(File(context.noBackupFilesDir, FILE))

        override fun read(): List<ServerSignOutRecords.Record>? {
            val file = file
            if (!file.baseFile.exists()) return emptyList()
            val bytes = runCatching { file.readFully() }.getOrElse { return null }
            return decode(String(bytes, Charsets.UTF_8))
        }

        override fun write(records: List<ServerSignOutRecords.Record>): Boolean = runCatching {
            val file = file
            val stream = file.startWrite()
            try {
                stream.write(encode(records).toByteArray(Charsets.UTF_8))
                file.finishWrite(stream)
            } catch (e: Exception) {
                file.failWrite(stream)
                throw e
            }
        }.isSuccess
    }

    @VisibleForTesting
    internal fun encode(records: List<ServerSignOutRecords.Record>): String = JSONObject().put("v", 1)
        .put("records", JSONArray().apply {
            for (r in records) put(JSONObject().put("type", r.identity.type).put("name", r.identity.name)
                .put("creationId", r.identity.creationId).put("api", r.api)
                .put("authorization", r.authorization).put("until", r.until))
        }).toString()

    /** Unparseable content reads as no records; a malformed entry is skipped and its siblings are kept. */
    @VisibleForTesting
    internal fun decode(text: String): List<ServerSignOutRecords.Record> {
        val array = runCatching { JSONObject(text).getJSONArray("records") }.getOrElse { return emptyList() }
        return (0 until array.length()).mapNotNull { i ->
            runCatching {
                val o = array.getJSONObject(i)
                ServerSignOutRecords.Record(ExactAccountIdentity(o.getString("type"), o.getString("name"),
                    o.getString("creationId")), o.getString("api"), o.getString("authorization"), o.getLong("until"))
            }.getOrNull()
        }
    }
}

/** The records and the pass, without Android types; tests give an in-memory store and a clock. */
class ServerSignOutRecords(private val store: Store, private val clock: () -> Long) {
    data class Record(val identity: ExactAccountIdentity, val api: String, val authorization: String, val until: Long)
    enum class Presence { PRESENT, ABSENT, UNKNOWN }

    interface Store {
        /** All records; null when the stored file could not be read. */
        fun read(): List<Record>?
        fun write(records: List<Record>): Boolean
    }

    private val lock = Any()

    /** Stores [record], replacing a record of the same generation. */
    fun put(record: Record): Boolean = synchronized(lock) {
        val records = store.read() ?: return false
        store.write(records.filter { it.identity != record.identity } + record)
    }

    /**
     * Stores [record], then schedules the job. A scheduler that refuses or throws never undoes the record or the
     * removal it belongs to; the next app start schedules again. False only when the record was not stored.
     */
    fun remember(record: Record, schedule: () -> Boolean): Boolean {
        val stored = runCatching { put(record) }.getOrDefault(false)
        if (!stored) Logger.log.warning("Could not store a server sign-out retry")
        else if (!runCatching(schedule).getOrDefault(false)) Logger.log.warning("The server sign-out retry was not scheduled")
        return stored
    }

    /** App start: drops expired and invalid records and schedules the job while any remain. Never throws. */
    fun start(schedule: () -> Boolean) {
        runCatching { if (prune() && !schedule()) Logger.log.warning("The server sign-out retry was not scheduled") }
            .onFailure { Logger.log.warning("Could not check pending server sign-outs") }
    }

    /** Drops the record of [identity] only. An absent record is no error. */
    fun drop(identity: ExactAccountIdentity): Boolean = synchronized(lock) {
        val records = store.read() ?: return false
        if (records.none { it.identity == identity }) true else store.write(records.filter { it.identity != identity })
    }

    fun has(identity: ExactAccountIdentity): Boolean = synchronized(lock) {
        store.read()?.any { it.identity == identity } ?: true
    }

    /** Drops expired and invalid records without network. True while records remain (or could not be read). */
    fun prune(): Boolean = synchronized(lock) {
        val records = store.read() ?: return true
        val now = clock()
        val kept = records.filter { valid(it, now) }
        if (kept.size != records.size) {
            Logger.log.warning("Dropped ${records.size - kept.size} expired or invalid server sign-out retries")
            store.write(kept)
        }
        kept.isNotEmpty()
    }

    /**
     * One retry pass. Per record: skip while younger than [GRACE_MS] (the immediate attempt owns it); drop when the
     * exact generation is confirmed present (its removal did not happen); keep when presence is unknown; recheck the
     * cutoff right before the send; drop after a terminal answer. Never reads or writes an account's credentials.
     */
    fun pass(presence: (ExactAccountIdentity) -> Presence, send: (Record) -> Boolean, stop: () -> Boolean = { false }) {
        if (!prune()) return
        val records = synchronized(lock) { store.read() } ?: return
        for (record in records) {
            if (stop()) return
            runCatching {
                if (clock() - (record.until - KEEP_MS) < GRACE_MS) return@runCatching
                when (presence(record.identity)) {
                    Presence.PRESENT -> drop(record.identity)
                    Presence.UNKNOWN -> Unit
                    Presence.ABSENT ->
                        if (clock() >= record.until) drop(record.identity)
                        else if (send(record)) drop(record.identity)
                }
            }.onFailure { Logger.log.warning("A server sign-out retry failed: ${it.javaClass.simpleName}") }
        }
    }

    /** Runs [action] under the lock when no record is left, so a concurrent [put] is never cancelled away. */
    fun whenEmpty(action: () -> Unit) = synchronized(lock) {
        if (store.read()?.isEmpty() == true) action()
    }

    companion object {
        const val KEEP_MS = 7 * 24 * 60 * 60 * 1_000L
        const val GRACE_MS = 60_000L

        fun terminal(code: Int) = code in 200..299 || code == 401

        fun valid(record: Record, now: Long): Boolean = with(record) {
            identity.type.isNotBlank() && identity.name.isNotBlank() && identity.creationId.isNotBlank() &&
                api.toHttpUrlOrNull() != null &&
                (authorization.startsWith("Refresh ") || authorization.startsWith("Token ")) &&
                authorization.substringAfter(' ').isNotBlank() &&
                until > now && until <= now + KEEP_MS
        }
    }
}

class ServerSignOutRetryService : JobService() {
    @Volatile private var stopped = false

    override fun onStartJob(params: JobParameters): Boolean {
        stopped = false
        Thread {
            runCatching { ServerSignOutRetry.runPass(this, { stopped }) }
                .onFailure { Logger.log.warning("Server sign-out retry pass failed") }
            jobFinished(params, false)
        }.start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        stopped = true
        return false
    }
}
