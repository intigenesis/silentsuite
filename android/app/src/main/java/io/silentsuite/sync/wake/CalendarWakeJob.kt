/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import io.silentsuite.sync.log.Logger

/**
 * Makes the server match one record. It is the only sender of registration calls, one at a time. After a
 * timeout the server may still handle an earlier call later, so no step relies on the server's order.
 */
internal class CalendarWakeReconciler(
    private val store: CalendarWakeStore,
    private val clock: () -> Long = System::currentTimeMillis,
    private val dropped: (String) -> Unit = {},
) {
    enum class Outcome { DONE, RETRY }
    private enum class Cleanup { FINISHED, RETRY, STOP }

    fun run(creationId: String, api: CalendarWakeApi, allowed: () -> Boolean, stop: () -> Boolean = { false }): Outcome {
        when (cleanUp(creationId, api, stop)) {
            Cleanup.RETRY -> return Outcome.RETRY
            Cleanup.STOP -> return Outcome.DONE
            Cleanup.FINISHED -> Unit
        }
        var asked = false
        repeat(MAX_CALLS) {
            if (stop()) return Outcome.RETRY
            val record = store.get(creationId) ?: return Outcome.DONE
            val enrollment = record.enrollment ?: return Outcome.DONE
            if (enrollment.endpoint == null || record.waitForSync || record.calendars.isEmpty() || !allowed())
                return Outcome.DONE
            val challenge = enrollment.challenge
            val sending = challenge == null && store.due(record)
            val reply = when {
                challenge != null -> api.confirm(enrollment.id, challenge)
                sending -> {
                    // Turned off, or the calendars changed since this record was read: look again.
                    if (!store.markSent(creationId, enrollment.id, record.calendars)) return@repeat
                    asked = true
                    api.put(enrollment, record.calendars)
                }
                record.phase == WakePhase.ACTIVE -> return Outcome.DONE
                // The challenge comes as a push and starts this job again. Looking later finds a lost one.
                asked -> return Outcome.RETRY
                else -> {
                    asked = true
                    api.state()
                }
            }
            when (reply) {
                is WakeReply.State -> when {
                    reply.id != enrollment.id -> store.resend(creationId, enrollment.id, challenge)
                    challenge != null && !reply.active -> store.resend(creationId, enrollment.id, challenge)
                    sending -> store.acknowledged(creationId, enrollment.id,
                        record.calendars, reply.active, reply.problem, record.discards)
                    else -> store.observed(creationId, enrollment.id, reply.active, reply.problem)
                }
                WakeReply.NotConfirmed -> store.resend(creationId, enrollment.id, challenge)
                WakeReply.Conflict -> store.replaceId(creationId, enrollment.id)
                WakeReply.EndpointRefused -> {
                    store.wrongServer(creationId, enrollment.id)?.let(dropped)
                    // The given-up registration still needs removing.
                    return Outcome.RETRY
                }
                WakeReply.Unavailable -> {
                    store.postpone(creationId, enrollment.id, WakeProblem.NOT_AVAILABLE)
                    return Outcome.DONE
                }
                WakeReply.Limited, WakeReply.Rejected -> {
                    store.postpone(creationId, enrollment.id, null)
                    return Outcome.DONE
                }
                WakeReply.Unauthorized -> return Outcome.DONE
                WakeReply.Failed, WakeReply.Deleted -> return Outcome.RETRY
            }
        }
        return Outcome.RETRY
    }

    /**
     * Deletes exactly the registration the server reports, unless it is the current one. Finished only when
     * the server says nothing else remains: a DELETE answer alone does not show that.
     */
    private fun cleanUp(creationId: String, api: CalendarWakeApi, stop: () -> Boolean): Cleanup {
        repeat(MAX_ROUNDS) {
            if (stop()) return Cleanup.RETRY
            val record = store.get(creationId) ?: return Cleanup.STOP
            val until = record.cleanupUntil ?: return Cleanup.FINISHED
            if (clock() >= until) {
                store.cleaned(creationId, record.discards)
                return@repeat
            }
            when (val reply = api.state()) {
                is WakeReply.State -> {
                    // Read again: the user may have turned it on or off during the call.
                    val current = store.get(creationId) ?: return Cleanup.STOP
                    if (reply.id == null || reply.id == current.enrollment?.id) store.cleaned(creationId, record.discards)
                    else when (api.delete(reply.id)) {
                        WakeReply.Deleted -> Unit
                        WakeReply.Unauthorized -> return ended(creationId, record.discards)
                        else -> return Cleanup.RETRY
                    }
                }
                WakeReply.Unauthorized -> return ended(creationId, record.discards)
                // Includes a server without the feature: it may come back with its old rows.
                else -> return Cleanup.RETRY
            }
        }
        return if (store.get(creationId)?.cleanupUntil == null) Cleanup.FINISHED else Cleanup.RETRY
    }

    /** The session is over, and its registration with it. */
    private fun ended(creationId: String, discards: Long): Cleanup {
        store.cleaned(creationId, discards)
        return Cleanup.STOP
    }

    private companion object {
        const val MAX_ROUNDS = 3
        const val MAX_CALLS = 6
    }
}

internal object CalendarWakeJob {
    const val JOB_ID = 0x535359
    private const val BACKOFF_MS = 30_000L
    private val pass = Any()

    /** Replaces a waiting or running job, so new work never waits for an old backoff. */
    fun schedule(context: Context) {
        val app = context.applicationContext
        val jobs = app.getSystemService(JobScheduler::class.java) ?: return
        val result = jobs.schedule(JobInfo.Builder(JOB_ID, ComponentName(app, CalendarWakeJobService::class.java))
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
            .setBackoffCriteria(BACKOFF_MS, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
            .setPersisted(true)
            .build())
        if (result != JobScheduler.RESULT_SUCCESS) Logger.log.warning("Calendar wake registration was not scheduled")
    }

    /** True when something is left to retry. A replaced job may still be in a call, hence the lock. */
    fun runPass(context: Context, stop: () -> Boolean = { false }): Boolean = synchronized(pass) {
        val store = CalendarWake.store(context)
        var retry = false
        for (record in store.records()) {
            if (stop()) return true
            if (record.enrollment == null && record.cleanupUntil == null) continue
            val account = CalendarWake.account(context, record.account) ?: continue
            val creationId = record.account.creationId
            val reconciler = CalendarWakeReconciler(store) { instance ->
                CalendarWake.onWorker("removal") { CalendarWake.removeRegistration(context.applicationContext, instance) }
            }
            val outcome = runCatching {
                CalendarWakeHttp.open(context, account, creationId) { api ->
                    reconciler.run(creationId, api, { CalendarWake.allows(context, account, creationId) }, stop)
                }
            }.onFailure { Logger.log.warning("Calendar wake registration failed: ${it.javaClass.simpleName}") }
                .getOrDefault(CalendarWakeReconciler.Outcome.RETRY)
            if (outcome == CalendarWakeReconciler.Outcome.RETRY) retry = true
        }
        retry
    }
}

class CalendarWakeJobService : JobService() {
    /** Per run: a replacement can start before the job it replaced has returned. */
    @Volatile private var running: JobParameters? = null

    override fun onStartJob(params: JobParameters): Boolean {
        running = params
        Thread({
            val retry = runCatching { CalendarWakeJob.runPass(this) { running !== params } }.getOrDefault(true)
            jobFinished(params, retry)
        }, "calendar-wake-job").start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        running = null
        return true
    }
}
