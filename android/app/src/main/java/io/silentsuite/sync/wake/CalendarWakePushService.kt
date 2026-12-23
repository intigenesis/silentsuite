/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import org.json.JSONObject
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

internal data class WakeMessage(val verify: Boolean, val registration: String, val challenge: String) {
    companion object {
        private const val MAX_BYTES = 4096
        private val CHALLENGE = Regex("[A-Za-z0-9_-]{43}")

        /** Null for anything but the two known messages. "wake" is padded so both have the same size. */
        fun parse(content: ByteArray): WakeMessage? = runCatching {
            require(content.size <= MAX_BYTES)
            val json = JSONObject(content.decodeToString(throwOnInvalidSequence = true))
            require(isWakeVersion(json.opt("v")))
            val verify = when (json.getString("k")) {
                "verify" -> true
                "wake  " -> false
                else -> return null
            }
            val registration = json.getString("r")
            val challenge = json.getString("c")
            require(CalendarWakeStore.validId(registration) && (!verify || CHALLENGE.matches(challenge)))
            WakeMessage(verify, registration, challenge)
        }.getOrNull()
    }
}

/** Callbacks can come on the main thread, so all of them continue on the shared worker. */
class CalendarWakePushService : PushService() {
    override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
        val app = applicationContext
        CalendarWake.onWorker("address") {
            when (CalendarWake.store(app).endpoint(instance, endpoint.url, endpoint.pubKeySet?.pubKey,
                endpoint.pubKeySet?.auth, endpoint.temporary)) {
                WakeEndpoint.SAVED -> CalendarWakeJob.schedule(app)
                WakeEndpoint.IGNORED -> Unit
                WakeEndpoint.UNKNOWN -> CalendarWake.removeRegistration(app, instance)
                WakeEndpoint.WRONG_SERVER -> {
                    CalendarWake.removeRegistration(app, instance)
                    CalendarWakeJob.schedule(app)
                }
            }
        }
    }

    override fun onMessage(message: PushMessage, instance: String) {
        val app = applicationContext
        if (!message.decrypted) return
        val parsed = WakeMessage.parse(message.content) ?: return
        CalendarWake.onWorker("message") {
            when (val delivery = CalendarWake.store(app).deliver(instance, parsed)) {
                is WakeDelivery.Sync -> CalendarWake.account(app, delivery.account)
                    ?.let { CalendarWakeRequest.submit(app, it, delivery.account.creationId) }
                WakeDelivery.Reconcile -> CalendarWakeJob.schedule(app)
                WakeDelivery.Ignored -> Unit
                WakeDelivery.Unknown -> CalendarWake.removeRegistration(app, instance)
            }
        }
    }

    override fun onRegistrationFailed(reason: FailedReason, instance: String) {
        val app = applicationContext
        CalendarWake.onWorker("answer") { CalendarWake.store(app).registrationFailed(instance) }
    }

    override fun onUnregistered(instance: String) {
        val app = applicationContext
        CalendarWake.onWorker("removal") {
            if (CalendarWake.store(app).unregistered(instance)) CalendarWakeJob.schedule(app)
            CalendarWake.applyComponentState(app)
        }
    }
}
