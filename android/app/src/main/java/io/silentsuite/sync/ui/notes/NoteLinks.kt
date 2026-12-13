package io.silentsuite.sync.ui.notes

/**
 * Which link targets in a note body are live, and the address a live one opens, by the Notes Markdown profile
 * (docs/contributing/notes-markdown.md, "Links"). No Android classes, so the JVM tests run it as it ships.
 */
internal object NoteLinks {
    /**
     * The longest address a link may open, after [normalize]; a longer one shows as its text. The link question lays
     * the whole address out on the main thread, and opening it sends it in an Intent through a binder call, which
     * fails past 1 MB. Real web and mail addresses are far shorter.
     */
    const val MAX_ADDRESS = 8_192

    /**
     * The most characters of a site the link question shows. A longer one shows its end, the part that names who owns
     * it: a host made of many labels that start like a known site would otherwise wrap its own end out of sight.
     */
    const val MAX_SITE_SHOWN = 64

    /** [site] as the link question shows it: whole up to [MAX_SITE_SHOWN] characters, else its end after "...". */
    fun siteShown(site: String): String =
        if (site.length <= MAX_SITE_SHOWN) site else "..." + site.takeLast(MAX_SITE_SHOWN - 3)

    /**
     * The address a link with [destination] opens, or null when the link is shown as its text only. Live means the
     * target, as the parser hands it over (entities and backslash escapes decoded, percent escapes not), starts with
     * `http://`, `https://` or `mailto:`, ignoring ASCII case only. A look-alike such as U+017F (long s) is not the
     * letter s here, though Unicode case folding would make it one. `https:x` and `https:/x` are not live, and neither
     * is an address longer than [MAX_ADDRESS] once normalized.
     */
    fun target(destination: String?): String? {
        if (destination == null) return null
        if (!startsWithAscii(destination, "http://") && !startsWithAscii(destination, "https://") &&
            !startsWithAscii(destination, "mailto:")) return null
        // Encoding never shortens an address, so a longer destination is over the cap without the work of encoding it:
        // a note can name one long target through a reference thousands of times.
        if (destination.length > MAX_ADDRESS) return null
        return normalize(destination).takeIf { it.length <= MAX_ADDRESS }
    }

    private fun startsWithAscii(text: String, prefix: String): Boolean {
        if (text.length < prefix.length) return false
        for (index in prefix.indices) {
            var char = text[index]
            if (char in 'A'..'Z') char += 'a' - 'A'
            if (char != prefix[index]) return false
        }
        return true
    }

    /**
     * [value] with every character that cannot appear in a URL percent-encoded as UTF-8, and a lone surrogate as
     * U+FFFD, the way the web's renderer does (micromark's normalizeUri, which react-markdown applies to every link):
     * kept are an existing `%` followed by two ASCII letters or digits, and the ASCII characters
     * `!#$&'()*+,-./0-9:;=?@A-Z_a-z~`. So a bidi control or a look-alike letter in the address shows as `%XX` escapes
     * in the dialog, and the address opened is the one shown. The scheme and its case are never changed.
     */
    fun normalize(value: String): String {
        val out = StringBuilder(value.length)
        var index = 0
        while (index < value.length) {
            val char = value[index]
            when {
                char == '%' && asciiAlphanumeric(value, index + 1) && asciiAlphanumeric(value, index + 2) -> {
                    out.append(value, index, index + 3)
                    index += 3
                }
                char.code < 128 -> {
                    if (allowed(char)) out.append(char) else encode(out, char.toString())
                    index += 1
                }
                char.isHighSurrogate() && index + 1 < value.length && value[index + 1].isLowSurrogate() -> {
                    encode(out, value.substring(index, index + 2))
                    index += 2
                }
                char.isSurrogate() -> {
                    encode(out, "\uFFFD")
                    index += 1
                }
                else -> {
                    encode(out, char.toString())
                    index += 1
                }
            }
        }
        return out.toString()
    }

    /**
     * The site a web [address] from [target] reaches, as a browser parses it, for the link question; null for a mail
     * address or when there is no host. The host comes after any further slashes (a browser reads `https:///x` as
     * `https://x`) and any user name, without the port, with percent escapes decoded and in lowercase. A host with
     * anything outside printable ASCII shows as the address carries it, those characters as `%XX`: so a look-alike
     * letter cannot pass for the real one, and no conversion here can name a different site than the browser's (IDNA
     * versions disagree: java.net.IDN turns a sharp s, U+00DF, into `ss`; a browser keeps it).
     */
    fun site(address: String): String? {
        val rest = when {
            startsWithAscii(address, "https://") -> address.substring("https://".length)
            startsWithAscii(address, "http://") -> address.substring("http://".length)
            else -> return null
        }
        var from = 0
        while (from < rest.length && rest[from] == '/') from += 1
        var end = from
        while (end < rest.length && rest[end] != '/' && rest[end] != '?' && rest[end] != '#') end += 1
        val authority = rest.substring(from, end).let { it.substring(it.lastIndexOf('@') + 1) }
        val host = if (authority.startsWith("[")) authority.substringBefore(']') + "]".takeIf { ']' in authority }.orEmpty()
            else authority.substringBefore(':')
        val decoded = percentDecode(host)
        if (decoded.isEmpty()) return null
        if (decoded.any { it.code <= 0x20 || it.code >= 0x7f }) return escaped(host)
        return decoded.lowercase(java.util.Locale.ROOT)
    }

    /** [host] as written, its ASCII letters in lowercase and each escape's hex digits in uppercase. */
    private fun escaped(host: String): String {
        val out = StringBuilder(host.length)
        var index = 0
        while (index < host.length) {
            if (host[index] == '%' && index + 2 < host.length && hex(host[index + 1]) >= 0 && hex(host[index + 2]) >= 0) {
                out.append('%').append(host[index + 1].uppercaseChar()).append(host[index + 2].uppercaseChar())
                index += 3
            } else {
                out.append(host[index].lowercaseChar())
                index += 1
            }
        }
        return out.toString()
    }

    /** [value] with each `%` and two hex digits decoded as UTF-8 bytes; malformed UTF-8 decodes to U+FFFD. */
    private fun percentDecode(value: String): String {
        val bytes = java.io.ByteArrayOutputStream(value.length)
        var index = 0
        while (index < value.length) {
            val high = if (value[index] == '%' && index + 2 < value.length) hex(value[index + 1]) else -1
            val low = if (high >= 0) hex(value[index + 2]) else -1
            if (low >= 0) {
                bytes.write(high * 16 + low)
                index += 3
            } else {
                val bytesOfChar = value[index].toString().toByteArray(Charsets.UTF_8)
                bytes.write(bytesOfChar, 0, bytesOfChar.size)
                index += 1
            }
        }
        return String(bytes.toByteArray(), Charsets.UTF_8)
    }

    private fun hex(char: Char): Int = when (char) {
        in '0'..'9' -> char - '0'
        in 'a'..'f' -> char - 'a' + 10
        in 'A'..'F' -> char - 'A' + 10
        else -> -1
    }

    private fun asciiAlphanumeric(value: String, index: Int): Boolean {
        if (index >= value.length) return false
        val char = value[index]
        return char in '0'..'9' || char in 'A'..'Z' || char in 'a'..'z'
    }

    private fun allowed(char: Char): Boolean =
        char == '!' || char == '#' || char == '$' || char in '&'..';' || char == '=' || char in '?'..'Z' || char == '_' ||
            char in 'a'..'z' || char == '~'

    private fun encode(out: StringBuilder, text: String) {
        for (byte in text.toByteArray(Charsets.UTF_8)) {
            val value = byte.toInt() and 0xff
            out.append('%').append(HEX[value shr 4]).append(HEX[value and 0xf])
        }
    }

    private const val HEX = "0123456789ABCDEF"
}
