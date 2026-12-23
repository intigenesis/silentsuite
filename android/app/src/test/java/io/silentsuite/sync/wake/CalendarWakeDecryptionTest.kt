/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.wake

import com.google.crypto.tink.apps.fixed_webpush.WebPushHybridDecrypt
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

/** The push connector reads the encryption the server produces: RFC 8291, Appendix A. */
class CalendarWakeDecryptionTest {
    private fun bytes(value: String) = Base64.getUrlDecoder().decode(value)

    private val message = bytes("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8w" +
        "EqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")
    private val decrypt = WebPushHybridDecrypt.Builder()
        .withAuthSecret(bytes("BTBZMqHH6r4Tts7J_aSIgg"))
        .withRecipientPublicKey(bytes("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"))
        .withRecipientPrivateKey(bytes("q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94"))
        .build()

    @Test fun theStandardsExampleDecryptsAndAChangedMessageDoesNot() {
        assertEquals("When I grow up, I want to be a watermelon", String(decrypt.decrypt(message, null)))
        message[message.size - 1] = (message.last().toInt() xor 1).toByte()
        assertTrue(runCatching { decrypt.decrypt(message, null) }.isFailure)
    }
}
