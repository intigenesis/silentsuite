/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.ExactAccountIdentity
import java.security.SecureRandom
import java.util.Base64

/**
 * The single-use admission of the background sync probe (debug builds only).
 *
 * A token admits exactly one operation, handing the shared session of one exact account row to
 * the headless probe document loaded in one probe profile during one host run. It is revoked when
 * used, on timeout, and whenever the host revokes it (a web activity starting, sign-out, account
 * replacement, teardown). Main thread only.
 */
internal class SyncProbeAdmission(private val clock: () -> Long, private val random: SecureRandom = SecureRandom()) {
    data class Binding(val profile: String, val row: ExactAccountIdentity, val run: Long)

    private class Issued(val token: String, val binding: Binding, val at: Long)
    private var issued: Issued? = null

    fun issue(binding: Binding): String {
        val bytes = ByteArray(32).also(random::nextBytes)
        val token = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        issued = Issued(token, binding, clock())
        return token
    }

    /**
     * True once, for the issued token, presented within [TTL_MS] by the same binding while
     * [rowCurrent] confirms the row still exists with the same creation ID. Any call ends the token.
     */
    fun claim(token: String?, binding: Binding, rowCurrent: (ExactAccountIdentity) -> Boolean): Boolean {
        val held = issued ?: return false
        issued = null
        if (token == null || !constantTimeEquals(token, held.token)) return false
        if (clock() - held.at !in 0..TTL_MS) return false
        return held.binding == binding && rowCurrent(binding.row)
    }

    fun revoke() { issued = null }

    val pending: Boolean get() = issued != null

    private fun constantTimeEquals(a: String, b: String): Boolean =
        java.security.MessageDigest.isEqual(a.toByteArray(Charsets.US_ASCII), b.toByteArray(Charsets.US_ASCII))

    companion object {
        /** Long enough for a cold WebView to load the probe document. */
        const val TTL_MS = 30_000L
    }
}
