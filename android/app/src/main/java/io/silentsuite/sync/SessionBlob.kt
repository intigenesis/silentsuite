/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync

import java.io.ByteArrayOutputStream
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.IvParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Reads and replaces the access token inside a session saved by the Etebase SDK's
 * `Account.save(null)`, so a renewed token lives in the one stored session every reader restores.
 *
 * The saved form is base64url(msgpack `{version, encryptedData}`), where `encryptedData` is
 * nonce(24) || XChaCha20-Poly1305(msgpack account data) with the version byte as associated data,
 * under the SDK's fixed storage key. Only the `authToken` value is replaced; every other byte of
 * the account data is kept as the SDK wrote it.
 */
internal object SessionBlob {
    /**
     * The SDK's storage key for `save(null)`: libsodium crypto_kdf subkey 1, context "Stor    ", of
     * the all-zero default key (BLAKE2b, which Android has no platform API for). Public, not secret.
     */
    private val STORAGE_KEY = hex("71a3c1a5711f42d2deeb10a45d19c25590cb18de20edbc7cff53f505b522f3fd")
    private val random = SecureRandom()

    /** The session's access token, or null when it can't be read. */
    fun token(session: String): String? = runCatching {
        val opened = open(session)
        val range = MsgpackRange.mapValue(opened.plain, "authToken") ?: return null
        MsgpackRange.string(opened.plain, range)
    }.getOrNull()

    /** [session] with its access token [expected] replaced by [token], or null if it doesn't hold [expected]. */
    fun withToken(session: String, expected: String, token: String): String? = runCatching {
        val opened = open(session)
        val range = MsgpackRange.mapValue(opened.plain, "authToken") ?: return null
        if (MsgpackRange.string(opened.plain, range) != expected) return null
        val plain = splice(opened.plain, range, MsgpackRange.str(token))
        val outer = splice(opened.outer, opened.data, MsgpackRange.bin(seal(plain, opened.version)))
        Base64.getUrlEncoder().withoutPadding().encodeToString(outer)
    }.getOrNull()

    private class Opened(val outer: ByteArray, val version: Byte, val data: IntRange, val plain: ByteArray)

    private fun open(session: String): Opened {
        val outer = Base64.getUrlDecoder().decode(session)
        val versionRange = requireNotNull(MsgpackRange.mapValue(outer, "version"))
        require(versionRange.first == versionRange.last && outer[versionRange.first] in 0..0x7f)
        val version = outer[versionRange.first]
        val data = requireNotNull(MsgpackRange.mapValue(outer, "encryptedData"))
        val sealed = MsgpackRange.binary(outer, data)
        require(sealed.size > 24 + 16)
        val subkey = hchacha20(STORAGE_KEY, sealed.copyOfRange(0, 16))
        val plain = chacha(Cipher.DECRYPT_MODE, subkey, sealed.copyOfRange(16, 24), version)
            .doFinal(sealed, 24, sealed.size - 24)
        return Opened(outer, version, data, plain)
    }

    internal fun seal(plain: ByteArray, version: Byte): ByteArray {
        val nonce = ByteArray(24).also(random::nextBytes)
        val subkey = hchacha20(STORAGE_KEY, nonce.copyOfRange(0, 16))
        return nonce + chacha(Cipher.ENCRYPT_MODE, subkey, nonce.copyOfRange(16, 24), version).doFinal(plain)
    }

    /** IETF ChaCha20-Poly1305 with the XChaCha20 nonce tail; Android and JDK name it differently. */
    private fun chacha(mode: Int, key: ByteArray, tail: ByteArray, version: Byte): Cipher {
        val cipher = runCatching { Cipher.getInstance("ChaCha20/Poly1305/NoPadding") }
            .getOrElse { Cipher.getInstance("ChaCha20-Poly1305") }
        cipher.init(mode, SecretKeySpec(key, "ChaCha20"), IvParameterSpec(ByteArray(4) + tail))
        cipher.updateAAD(byteArrayOf(version))
        return cipher
    }

    /** HChaCha20 (draft-irtf-cfrg-xchacha, section 2.2). */
    internal fun hchacha20(key: ByteArray, nonce: ByteArray): ByteArray {
        require(key.size == 32 && nonce.size == 16)
        fun le(b: ByteArray, i: Int) = (b[i].toInt() and 0xff) or ((b[i + 1].toInt() and 0xff) shl 8) or
            ((b[i + 2].toInt() and 0xff) shl 16) or ((b[i + 3].toInt() and 0xff) shl 24)
        val s = IntArray(16)
        s[0] = 0x61707865; s[1] = 0x3320646e; s[2] = 0x79622d32; s[3] = 0x6b206574
        for (i in 0 until 8) s[4 + i] = le(key, 4 * i)
        for (i in 0 until 4) s[12 + i] = le(nonce, 4 * i)
        fun qr(a: Int, b: Int, c: Int, d: Int) {
            s[a] += s[b]; s[d] = (s[d] xor s[a]).rotateLeft(16)
            s[c] += s[d]; s[b] = (s[b] xor s[c]).rotateLeft(12)
            s[a] += s[b]; s[d] = (s[d] xor s[a]).rotateLeft(8)
            s[c] += s[d]; s[b] = (s[b] xor s[c]).rotateLeft(7)
        }
        repeat(10) {
            qr(0, 4, 8, 12); qr(1, 5, 9, 13); qr(2, 6, 10, 14); qr(3, 7, 11, 15)
            qr(0, 5, 10, 15); qr(1, 6, 11, 12); qr(2, 7, 8, 13); qr(3, 4, 9, 14)
        }
        val out = ByteArray(32)
        intArrayOf(s[0], s[1], s[2], s[3], s[12], s[13], s[14], s[15]).forEachIndexed { i, word ->
            for (j in 0 until 4) out[4 * i + j] = (word ushr (8 * j)).toByte()
        }
        return out
    }

    private fun splice(bytes: ByteArray, range: IntRange, value: ByteArray) =
        bytes.copyOfRange(0, range.first) + value + bytes.copyOfRange(range.last + 1, bytes.size)

    private fun hex(value: String) = ByteArray(value.length / 2) { value.substring(2 * it, 2 * it + 2).toInt(16).toByte() }
}

/** Locates values in msgpack bytes without decoding them, so unknown fields survive a rewrite. */
internal object MsgpackRange {
    /** Byte range of the value stored under [key] in the top-level map, or null. */
    fun mapValue(b: ByteArray, key: String): IntRange? {
        val t = b[0].toInt() and 0xff
        val (count, start) = when (t) {
            in 0x80..0x8f -> (t and 0x0f) to 1
            0xde -> u(b, 1, 2).toInt() to 3
            0xdf -> u(b, 1, 4).toInt() to 5
            else -> throw IllegalArgumentException("not a map")
        }
        var i = start
        repeat(count) {
            val keyEnd = skip(b, i)
            val name = runCatching { string(b, i until keyEnd) }.getOrNull()
            val valueEnd = skip(b, keyEnd)
            if (name == key) return keyEnd until valueEnd
            i = valueEnd
        }
        require(i == b.size) { "trailing bytes" }
        return null
    }

    fun string(b: ByteArray, range: IntRange): String {
        val (offset, length) = header(b, range.first, str = true)
        require(range.first + offset + length == range.last + 1)
        return String(b, range.first + offset, length, Charsets.UTF_8)
    }

    fun binary(b: ByteArray, range: IntRange): ByteArray {
        val (offset, length) = header(b, range.first, str = false)
        require(range.first + offset + length == range.last + 1)
        return b.copyOfRange(range.first + offset, range.first + offset + length)
    }

    fun str(value: String): ByteArray {
        val bytes = value.toByteArray(Charsets.UTF_8)
        val n = bytes.size
        val head = when {
            n < 32 -> byteArrayOf((0xa0 or n).toByte())
            n < 0x100 -> byteArrayOf(0xd9.toByte(), n.toByte())
            n < 0x10000 -> byteArrayOf(0xda.toByte(), (n shr 8).toByte(), n.toByte())
            else -> byteArrayOf(0xdb.toByte(), (n shr 24).toByte(), (n shr 16).toByte(), (n shr 8).toByte(), n.toByte())
        }
        return head + bytes
    }

    fun bin(value: ByteArray): ByteArray {
        val n = value.size
        val out = ByteArrayOutputStream()
        when {
            n < 0x100 -> out.write(byteArrayOf(0xc4.toByte(), n.toByte()))
            n < 0x10000 -> out.write(byteArrayOf(0xc5.toByte(), (n shr 8).toByte(), n.toByte()))
            else -> out.write(byteArrayOf(0xc6.toByte(), (n shr 24).toByte(), (n shr 16).toByte(), (n shr 8).toByte(), n.toByte()))
        }
        out.write(value)
        return out.toByteArray()
    }

    /** (header size, payload length) of the str or bin at [i]. */
    private fun header(b: ByteArray, i: Int, str: Boolean): Pair<Int, Int> {
        val t = b[i].toInt() and 0xff
        val result = when {
            str && t in 0xa0..0xbf -> 1 to (t and 0x1f)
            str && t == 0xd9 || !str && t == 0xc4 -> 2 to u(b, i + 1, 1).toInt()
            str && t == 0xda || !str && t == 0xc5 -> 3 to u(b, i + 1, 2).toInt()
            str && t == 0xdb || !str && t == 0xc6 -> 5 to u(b, i + 1, 4).toInt()
            else -> throw IllegalArgumentException("unexpected type")
        }
        require(result.second >= 0)
        return result
    }

    private fun u(b: ByteArray, i: Int, n: Int): Long {
        require(i + n <= b.size)
        var v = 0L
        for (k in 0 until n) v = (v shl 8) or (b[i + k].toLong() and 0xff)
        return v
    }

    /** The end (exclusive) of the value starting at [i]. */
    private fun skip(b: ByteArray, i: Int): Int {
        require(i < b.size)
        val t = b[i].toInt() and 0xff
        val end = when {
            t <= 0x7f || t >= 0xe0 || t == 0xc0 || t == 0xc2 || t == 0xc3 -> i + 1
            t in 0x80..0x8f -> skipMany(b, i + 1, 2 * (t and 0x0f))
            t in 0x90..0x9f -> skipMany(b, i + 1, t and 0x0f)
            t in 0xa0..0xbf || t == 0xd9 || t == 0xda || t == 0xdb ->
                header(b, i, str = true).let { (h, n) -> i + h + n }
            t == 0xc4 || t == 0xc5 || t == 0xc6 -> header(b, i, str = false).let { (h, n) -> i + h + n }
            t == 0xcc || t == 0xd0 -> i + 2
            t == 0xcd || t == 0xd1 -> i + 3
            t == 0xce || t == 0xd2 || t == 0xca -> i + 5
            t == 0xcf || t == 0xd3 || t == 0xcb -> i + 9
            t == 0xdc -> skipMany(b, i + 3, u(b, i + 1, 2).toInt())
            t == 0xdd -> skipMany(b, i + 5, u(b, i + 1, 4).toInt())
            t == 0xde -> skipMany(b, i + 3, 2 * u(b, i + 1, 2).toInt())
            t == 0xdf -> skipMany(b, i + 5, 2 * u(b, i + 1, 4).toInt())
            else -> throw IllegalArgumentException("unsupported type")
        }
        require(end <= b.size)
        return end
    }

    private fun skipMany(b: ByteArray, start: Int, count: Int): Int {
        require(count >= 0)
        var i = start
        repeat(count) { i = skip(b, i) }
        return i
    }
}
