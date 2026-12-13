package io.silentsuite.sync.ui.notes

import io.silentsuite.sync.ui.notes.NoteMarkdown.Block
import io.silentsuite.sync.ui.notes.NoteMarkdown.Rendered
import io.silentsuite.sync.ui.notes.NoteMarkdown.SpanKind
import io.silentsuite.sync.ui.notes.NoteMarkdown.Styled
import io.silentsuite.sync.ui.notes.NoteMarkdownRows.Kind
import io.silentsuite.sync.ui.notes.NoteMarkdownRows.Slot
import org.commonmark.ext.gfm.tables.TableBlock
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The reading view's safety rules, each on its own (the shared vectors cover the profile's cases; these add the
 * hostile inputs Android has of its own: intent and content schemes, look-alike letters, the app's own scheme).
 * Each test was run against a break of its rule and failed (notes folder, reading-view-2026-11-20/logs).
 */
class NoteMarkdownSafetyTest {
    private val label: (String) -> String = { alt -> if (alt.isEmpty()) "[image]" else "[image: $alt]" }

    private fun blocks(markdown: String): List<Block> =
        (NoteMarkdown.parse(markdown, label) as Rendered.Blocks).blocks

    /** Every styled text in [blocks], in document order. */
    private fun styled(blocks: List<Block>): List<Styled> = blocks.flatMap { block ->
        when (block) {
            is Block.Heading -> listOf(block.text)
            is Block.Paragraph -> listOf(block.text)
            is Block.Quote -> styled(block.blocks)
            is Block.ListBlock -> block.items.flatMap { styled(it.blocks) }
            is Block.Table -> block.rows.flatten()
            else -> emptyList()
        }
    }

    private fun links(markdown: String): List<String> =
        styled(blocks(markdown)).flatMap { piece -> piece.spans.filter { it.kind == SpanKind.LINK }.map { it.href!! } }

    /** Every string the block model holds: texts, codes, link addresses and alt texts. */
    private fun everything(markdown: String): String {
        val rendered = NoteMarkdown.parse(markdown, label)
        if (rendered is Rendered.Plain) return rendered.text
        val out = StringBuilder()
        fun walk(block: Block) {
            when (block) {
                is Block.Code -> out.append(block.text).append('\n')
                is Block.Html -> out.append(block.text).append('\n')
                is Block.Quote -> block.blocks.forEach(::walk)
                is Block.ListBlock -> block.items.forEach { item -> out.append(item.number).append('\n'); item.blocks.forEach(::walk) }
                else -> Unit
            }
        }
        (rendered as Rendered.Blocks).blocks.forEach(::walk)
        for (piece in styled(rendered.blocks)) {
            out.append(piece.text).append('\n')
            for (span in piece.spans) out.append(span.href).append(' ').append(span.alt).append('\n')
        }
        return out.toString()
    }

    @Test fun `only http, https and mailto targets are live`() {
        val live = listOf("http://example.com/", "https://example.com/a?b=c#d", "mailto:a@example.com", "HTTPS://Example.com/Path",
            "MailTo:a@example.com", "hTtP://x")
        for (target in live) assertEquals(target, target, NoteLinks.target(target))
        val dead = listOf("javascript:alert(1)", "JAVASCRIPT:alert(1)", "vbscript:msgbox", "data:text/html,x", "file:///etc/passwd",
            "intent://scan/#Intent;scheme=zxing;end", "content://com.android.contacts/contacts", "irc://irc.example/room",
            "xmpp:user@example.com", "silentsuite://signup-complete", "market://details?id=x", "tel:123", "sms:123", "geo:0,0",
            "ftp://example.com/", "ws://example.com/", "about:blank", "chrome://settings", "android-app://io.silentsuite.android",
            "/settings", "settings", "//example.com/p", "#top", "?q=1", "", " https://example.com/", "\thttps://example.com/",
            "https%3A//example.com/", "mailto%3Aa@example.com", "http:/example.com", "https:example.com", "https:", "mailto",
            "\u0000https://example.com/", "\u202Ehttps://example.com/")
        for (target in dead) assertNull(target, NoteLinks.target(target))
    }

    @Test fun `a look-alike letter never makes a scheme live`() {
        // U+017F (long s) folds to s, U+0130 and U+0131 to i, U+212A (Kelvin) to k under Unicode case folding.
        for (target in listOf("http\u017F://evil.example/", "HTTP\u017F://evil.example/", "ma\u0130lto:a@evil.example", "ma\u0131lto:a@evil.example")) {
            assertNull(target, NoteLinks.target(target))
        }
        assertEquals(emptyList<String>(), links("[bank](http\u017F://evil.example/) and <http\u017F://evil.example/>"))
    }

    @Test fun `every link form follows the scheme rule, and bare addresses stay text`() {
        val markdown = """
            [a](javascript:alert(1)) [b](<intent://x#Intent;end>) [c][r] <content://x/y> <file:///etc/passwd>
            [d](https://ok.example/d) <https://ok.example/e> <a@ok.example> [f][s]
            https://bare.example/ www.bare.example mailto:bare@example.com

            [r]: data:text/html,x
            [s]: mailto:f@ok.example
        """.trimIndent()
        assertEquals(listOf("https://ok.example/d", "https://ok.example/e", "mailto:a@ok.example", "mailto:f@ok.example"), links(markdown))
        val text = styled(blocks(markdown)).joinToString("\n") { it.text }
        for (shown in listOf("a", "b", "c", "content://x/y", "file:///etc/passwd", "https://bare.example/", "www.bare.example", "mailto:bare@example.com")) {
            assertTrue(shown, text.contains(shown))
        }
    }

    @Test fun `a live address is encoded where it cannot appear in a URL, and its scheme and case are kept`() {
        assertEquals("https://example.com/a%E2%80%AEb", NoteLinks.normalize("https://example.com/a\u202Eb"))
        assertEquals("https://example.com/a%20b", NoteLinks.normalize("https://example.com/a b"))
        assertEquals("https://example.com/caf%C3%A9", NoteLinks.normalize("https://example.com/caf\u00E9"))
        assertEquals("https://p%D0%B0ypal.example/", NoteLinks.normalize("https://p\u0430ypal.example/"))
        assertEquals("https://example.com/%F0%9F%98%80", NoteLinks.normalize("https://example.com/\uD83D\uDE00"))
        assertEquals("https://example.com/%EF%BF%BD", NoteLinks.normalize("https://example.com/\uD800"))
        assertEquals("https://example.com/%41%zz%25", NoteLinks.normalize("https://example.com/%41%zz%"))
        assertEquals("https://example.com/%22%3C%3E%5B%5C%5D%5E%60%7B%7C%7D%00%09%7F",
            NoteLinks.normalize("https://example.com/\"<>[\\]^`{|}\u0000\t\u007F"))
        val kept = "HTTPS://Example.com/Path!#\$&'()*+,-./0123456789:;=?@AZ_az~"
        assertEquals(kept, NoteLinks.normalize(kept))
        // Through the parser: the address a tap opens is the encoded one, never the raw text.
        assertEquals(listOf("https://example.com/%E2%80%AEtxt.exe"), links("[x](<https://example.com/\u202Etxt.exe>)"))
    }

    @Test fun `an image keeps its alt text and never its address`() {
        val markdown = """
            ![a](https://tracker.example/1.png) ![b](https://tracker.example/2.png "title") ![c][img] ![](https://tracker.example/4.png)
            [![d](https://tracker.example/5.png)](https://ok.example/) ![e ![f](https://tracker.example/6.png)](https://tracker.example/7.png)
            ![*g*](<https://tracker.example/8.png>)

            [img]: https://tracker.example/3.png
        """.trimIndent()
        val all = everything(markdown)
        assertFalse(all, all.contains("tracker.example"))
        val images = styled(blocks(markdown)).flatMap { piece -> piece.spans.filter { it.kind == SpanKind.IMAGE } }
        assertEquals(listOf("a", "b", "c", "", "d", "e f", "g"), images.map { it.alt })
        assertTrue("no image span carries an address", images.all { it.href == null })
        assertEquals(listOf("https://ok.example/"), links(markdown))
    }

    @Test fun `raw HTML shows as its literal text and makes nothing`() {
        val markdown = """
            <script>alert(1)</script>

            <iframe src="https://tracker.example/f"></iframe>

            text <img src="https://tracker.example/p.png"> <a href="https://ok.example/">raw</a> <style>x</style> <!-- c --> end

            <div>
            **bold** [link](https://ok.example/inside)
            </div>
        """.trimIndent()
        val parsed = blocks(markdown)
        assertEquals(listOf("html", "html", "paragraph", "html"), parsed.map { if (it is Block.Html) "html" else "paragraph" })
        assertEquals("<script>alert(1)</script>", (parsed[0] as Block.Html).text)
        assertEquals("<div>\n**bold** [link](https://ok.example/inside)\n</div>", (parsed[3] as Block.Html).text)
        val paragraph = (parsed[2] as Block.Paragraph).text
        assertEquals("text <img src=\"https://tracker.example/p.png\"> <a href=\"https://ok.example/\">raw</a> <style>x</style> <!-- c --> end", paragraph.text)
        assertEquals("no span of any kind", emptyList<NoteMarkdown.Span>(), paragraph.spans)
        assertEquals(emptyList<String>(), links(markdown))
    }

    @Test fun `a parse that fails shows the body as plain text`() {
        val body = "# Title\n\nbody with \u0000 a nul"
        for (failure in listOf<() -> Nothing>({ throw StackOverflowError() }, { throw IllegalStateException("x") },
            { throw NoClassDefFoundError("x") })) {
            val rendered = NoteMarkdown.parseWith(body, label) { failure() }
            assertTrue(rendered is Rendered.Plain)
            assertEquals("# Title\n\nbody with \uFFFD a nul", (rendered as Rendered.Plain).text)
            val rows = NoteMarkdownRows.rows(rendered)
            assertEquals(listOf(Kind.PLAIN), rows.map { it.kind })
            assertEquals("# Title\n\nbody with \uFFFD a nul", NoteMarkdownRows.visibleText(rows))
        }
    }

    @Test fun `a note that takes more memory than there is shows as plain text with a line saying so`() {
        val body = "# Title\n\n- item"
        val parsed = NoteMarkdown.parse(body, label)
        // Out of memory while parsing, and while laying out the rows of a parse that worked.
        val fromParse = NoteMarkdownRows.rows(NoteMarkdown.parseWith(body, label) { throw OutOfMemoryError() })
        val fromRows = NoteMarkdownRows.rowsOrPlain(parsed, body) { throw OutOfMemoryError() }
        for (rows in listOf(fromParse, fromRows)) {
            assertEquals(listOf(Kind.TOO_LARGE, Kind.PLAIN), rows.map { it.kind })
            assertEquals(body, NoteMarkdownRows.visibleText(rows.drop(1)))
        }
    }

    @Test fun `a note that is large for the app's memory shows as plain text without being parsed`() {
        // A memory of 1 MiB allows 32,768 characters and 2,048 units: two for a line with text, one for a line without,
        // one for an element.
        val memory = 1L shl 20
        fun parsed(body: String) = NoteMarkdown.parseWith(body, label, memory) { NoteMarkdown.parser.parse(it) }
        fun refused(body: String): Rendered.Plain =
            NoteMarkdown.parseWith(body, label, memory) { throw AssertionError("parsed") } as Rendered.Plain
        for ((fits, over) in listOf(
            "a\n\n".repeat(682) to "a\n\n".repeat(683),
            "> a\r\n>\r\n".repeat(409) to "> a\r\n>\r\n".repeat(410),
            "\r".repeat(2_048) to "\r".repeat(2_049),
            // Blank lines inside a code block, which the parser keeps one by one.
            "    a\n" + "\n".repeat(2_044) + "    a" to "    a\n" + "\n".repeat(2_045) + "    a",
            "*".repeat(2_046) to "*".repeat(2_047),
            "x".repeat(32_768) to "x".repeat(32_769),
        )) {
            assertTrue(parsed(fits) is Rendered.Blocks)
            val rendered = refused(over)
            assertTrue(rendered.tooLarge)
            assertEquals(over, rendered.text)
        }
        // [NoteMarkdown.parse] goes by this process's own memory.
        val own = (Runtime.getRuntime().maxMemory() / 512).toInt()
        assertTrue(NoteMarkdown.parse("*".repeat(own - 2), label) is Rendered.Blocks)
        assertTrue((NoteMarkdown.parse("*".repeat(own), label) as Rendered.Plain).tooLarge)
    }

    @Test fun `a long table past the cell bound shows as plain text instead of failing`() {
        // The body's bound catches it before the parser runs.
        val body = "| a | b |\n|---|---|\n" + "|1|2|\n".repeat(500_001)
        val rendered = NoteMarkdown.parse(body, label)
        assertTrue(rendered is Rendered.Plain)
        assertEquals(body, (rendered as Rendered.Plain).text)
    }

    @Test fun `the parser itself refuses a single table past the cell cap`() {
        // The second line behind the body's bound: commonmark-java's own per-table cap, set to the same number.
        fun table(rows: Int) = "|a|b|\n|-|-|\n" + "|1|2|\n".repeat(rows)
        fun isTable(markdown: String) = runCatching { NoteMarkdown.parser.parse(markdown).firstChild is TableBlock }.getOrDefault(false)
        assertTrue("2 x 50,000 cells, the cap exactly", isTable(table(NoteMarkdown.MAX_TABLE_CELLS / 2 - 1)))
        assertFalse("one row more", isTable(table(NoteMarkdown.MAX_TABLE_CELLS / 2)))
    }

    @Test fun `deep nesting renders 100 levels and degrades past the cap without failing`() {
        fun depth(blocks: List<Block>): Int = blocks.maxOfOrNull { block ->
            when (block) {
                is Block.Quote -> 1 + depth(block.blocks)
                is Block.ListBlock -> 1 + block.items.maxOf { depth(it.blocks) }
                else -> 0
            }
        } ?: 0
        assertEquals(100, depth(blocks("- ".repeat(100) + "deep")))
        assertEquals(100, depth(blocks("> ".repeat(100) + "deep")))
        assertEquals(100, depth(blocks((0 until 100).joinToString("") { "  ".repeat(it) + "- item $it\n" })))
        val deep = blocks("- ".repeat(10_000) + "deep")
        assertEquals(NoteMarkdown.MAX_OPEN_BLOCKS / 2, depth(deep))
        assertTrue(NoteMarkdownRows.visibleText(NoteMarkdownRows.rows(Rendered.Blocks(deep))).contains("deep"))
        // A quote takes one open block, so quotes go twice as deep as lists before the rest is paragraph text.
        val quotes = blocks("> ".repeat(10_000) + "deep")
        assertEquals(NoteMarkdown.MAX_OPEN_BLOCKS, depth(quotes))
        assertTrue(NoteMarkdownRows.visibleText(NoteMarkdownRows.rows(Rendered.Blocks(quotes))).contains("deep"))
        // Inline nesting stays text past the library's cap of 100.
        val stars = blocks("*".repeat(16_000) + "a" + "*".repeat(16_000))
        assertTrue(NoteMarkdownRows.visibleText(NoteMarkdownRows.rows(Rendered.Blocks(stars))).contains("a"))
    }

    @Test fun `emphasis nested over the same text is kept once`() {
        // 200 delimiters a side: the library nests emphasis 100 deep around each letter; one span of each kind is left.
        val group = "*".repeat(200) + "a" + "*".repeat(200)
        val paragraph = blocks(List(2_000) { group }.joinToString(" ")).single() as Block.Paragraph
        assertTrue(paragraph.text.spans.size >= 2_000 && paragraph.text.spans.size <= 2 * 2_000)
        assertEquals(paragraph.text.spans.size, paragraph.text.spans.distinct().size)
    }

    @Test(timeout = 20_000) fun `a row carries at most its budget of spans, and the rest of its text shows plain`() {
        // 1,900 spans in one 3,800-character row: the first 1,000 stay, so the links at its end show as text.
        val body = List(1_500) { "*a* " }.joinToString("") + List(400) { "[b](https://e.example/$it) " }.joinToString("")
        val rows = NoteMarkdownRows.rows(NoteMarkdown.parse(body, label))
        assertEquals(1, rows.size)
        val spans = rows.single().text!!.spans
        assertEquals(NoteMarkdownRows.MAX_ROW_SPANS, spans.size)
        assertTrue(spans.all { it.kind == SpanKind.EMPHASIS })
        // Each row of a long text keeps its own budget, and the spans of every row stay.
        val long = List(40_000) { "*abcd* " }.joinToString("")
        val many = NoteMarkdownRows.rows(NoteMarkdown.parse(long, label))
        assertTrue(many.size > 1 && many.all { it.text!!.spans.size <= NoteMarkdownRows.MAX_ROW_SPANS })
        assertEquals(40_000, many.sumOf { it.text!!.spans.size })
    }

    @Test fun `a table whose cells carry more spans than a row's budget shows as text rows`() {
        val cell = List(30) { "*x*" }.joinToString(" ")
        fun table(rows: Int) = "| a | b |\n|---|---|\n" + List(rows) { "| $cell | $cell |" }.joinToString("\n")
        val fits = NoteMarkdownRows.MAX_ROW_SPANS / 60
        assertEquals(listOf(Kind.TABLE), NoteMarkdownRows.rows(NoteMarkdown.parse(table(fits), label)).map { it.kind })
        assertTrue(NoteMarkdownRows.rows(NoteMarkdown.parse(table(fits + 1), label)).all { it.kind == Kind.TEXT })
    }

    @Test(timeout = 20_000) fun `cutting a long text without breaks into rows takes linear time`() {
        // 64 million characters (about the store's 64 MiB cap) with no line break or space: each cut searches back only
        // to half a row.
        val text = "x".repeat(64_000_000)
        val rows = NoteMarkdownRows.rows(Rendered.Blocks(listOf(Block.Paragraph(Styled(text, emptyList())))))
        assertEquals(16_000, rows.size)
        assertTrue(rows.all { it.text!!.text.length == NoteMarkdownRows.MAX_ROW_CHARS })
    }

    @Test(timeout = 20_000) fun `cutting a text with a million spans into rows takes linear time`() {
        // Each cut looks at the spans open where it starts and those that start in it, not at every span.
        val text = "xxxxxxx ".repeat(8_000_000)
        val spans = List(1_000_000) { NoteMarkdown.Span(SpanKind.STRONG, 64 * it, 64 * it + 7) }
        val rows = NoteMarkdownRows.rows(Rendered.Blocks(listOf(Block.Paragraph(Styled(text, spans)))))
        assertEquals(16_000, rows.size)
        assertEquals(1_000_000, rows.sumOf { it.text!!.spans.size })
    }

    @Test fun `a long text is split into rows at a line break or a space, never inside a surrogate pair`() {
        val words = "word ".repeat(200_000) + "[end](https://ok.example/)"
        val rows = NoteMarkdownRows.rows(NoteMarkdown.parse(words, label))
        assertTrue(rows.size > 200)
        assertTrue(rows.all { (it.text?.text?.length ?: 0) <= NoteMarkdownRows.MAX_ROW_CHARS })
        assertEquals(words.replace("[end](https://ok.example/)", "end"), rows.joinToString("") { it.text!!.text })
        assertEquals("the link stays live in its row", listOf("https://ok.example/"),
            rows.flatMap { row -> row.text!!.spans.filter { it.kind == SpanKind.LINK }.map { it.href } })
        val emoji = "\uD83D\uDE00".repeat(5_000)
        val pieces = NoteMarkdownRows.split(emoji)
        assertEquals(emoji, pieces.joinToString(""))
        assertTrue(pieces.all { !it.first().isLowSurrogate() && !it.last().isHighSurrogate() })
        val code = "```\n" + (0 until 2_000).joinToString("\n") { "line $it of the code" } + "\n```"
        val codeRows = NoteMarkdownRows.rows(NoteMarkdown.parse(code, label))
        assertTrue(codeRows.size > 1 && codeRows.all { it.kind == Kind.CODE && it.code!!.length <= NoteMarkdownRows.MAX_ROW_CHARS })
        // Cut at a line break, which ends the row: no blank line at the seams, and nothing lost.
        assertEquals((0 until 2_000).joinToString("\n") { "line $it of the code" }, codeRows.joinToString("\n") { it.code!! })
        assertTrue(codeRows.none { it.code!!.startsWith("\n") || it.code!!.endsWith("\n") })
    }

    @Test fun `a table past the grid limit shows as text rows with its links`() {
        val rowsOfTable = (0 until 201).joinToString("\n") { "| $it | [l$it](https://ok.example/$it) |" }
        val body = "| n | link |\n|---|---|\n$rowsOfTable"
        val rows = NoteMarkdownRows.rows(NoteMarkdown.parse(body, label))
        assertEquals(202, rows.size)
        assertTrue(rows.all { it.kind == Kind.TEXT })
        assertEquals("n | link", rows[0].text!!.text)
        assertEquals("0 | l0", rows[1].text!!.text)
        assertEquals("https://ok.example/0", rows[1].text!!.spans.single().href)
        val small = NoteMarkdownRows.rows(NoteMarkdown.parse("| a | b |\n|---|---|\n| 1 | 2 |", label))
        assertEquals(listOf(Kind.TABLE), small.map { it.kind })
        // Few cells, each under a row's length, but too much text in all to lay out at once: text rows too.
        fun wordy(cellChars: Int) = "| a | b |\n|---|---|\n" + (0 until 10).joinToString("") { "| ${"x".repeat(cellChars)} | ${"y".repeat(cellChars)} |\n" }
        assertEquals(listOf(Kind.TABLE), NoteMarkdownRows.rows(NoteMarkdown.parse(wordy(400), label)).map { it.kind })
        val heavy = NoteMarkdownRows.rows(NoteMarkdown.parse(wordy(600), label))
        assertEquals(11, heavy.size)
        assertTrue(heavy.all { it.kind == Kind.TEXT })
        // A grid row offers its links to a screen reader as actions, at most 32 to a view: more show as text rows.
        fun linked(links: Int) = "|" + "h|".repeat(links) + "\n|" + "-|".repeat(links) + "\n|" +
            (0 until links).joinToString("|") { "[l$it](https://ok.example/$it)" } + "|"
        assertEquals(listOf(Kind.TABLE), NoteMarkdownRows.rows(NoteMarkdown.parse(linked(NoteMarkdownRows.MAX_GRID_ROW_LINKS), label)).map { it.kind })
        assertTrue(NoteMarkdownRows.rows(NoteMarkdown.parse(linked(NoteMarkdownRows.MAX_GRID_ROW_LINKS + 1), label)).all { it.kind == Kind.TEXT })
    }

    @Test fun `a long site shows its end, the part that names who owns it`() {
        val labels = (1..40).joinToString(".") { "login$it" }
        val site = NoteLinks.site("https://accounts.bank.example.com.$labels.evil.example/")!!
        assertTrue(site.length > NoteLinks.MAX_SITE_SHOWN)
        val shown = NoteLinks.siteShown(site)
        assertEquals(NoteLinks.MAX_SITE_SHOWN, shown.length)
        assertTrue(shown, shown.startsWith("...") && shown.endsWith(".evil.example"))
        assertEquals("a short site shows whole", "bank.example", NoteLinks.siteShown("bank.example"))
    }

    @Test fun `the link question names the site a browser reaches, other letters escaped as in the address`() {
        assertEquals("evil.example", NoteLinks.site("https://bank.example@evil.example/login"))
        assertEquals("evil.example", NoteLinks.site("https:///evil.example/x"))
        assertEquals("evil.example", NoteLinks.site("HTTPS://Evil.Example:8443/x?y#z"))
        assertEquals("evil.example", NoteLinks.site("https://%65vil.example/"))
        assertEquals("[::1]", NoteLinks.site("http://[::1]:8080/"))
        // A look-alike letter: the site shows it escaped, as the address does, never as letters that pass for others.
        val lookAlike = NoteLinks.target("https://p" + 0x430.toChar() + "ypal.example/")!!
        assertEquals("https://p%D0%B0ypal.example/", lookAlike)
        assertEquals("p%D0%B0ypal.example", NoteLinks.site(lookAlike))
        assertEquals("m%C3%BCnchen.example", NoteLinks.site(NoteLinks.target("https://m" + 0xFC.toChar() + "nchen.example")!!))
        // IDNA2003 (java.net.IDN) turns sharp s into "ss", a different site from the one a browser opens: no conversion.
        assertEquals("fa%C3%9F.de", NoteLinks.site(NoteLinks.target("https://fa" + 0xDF.toChar() + ".de/")!!))
        assertEquals("fa%C3%9F.de", NoteLinks.site("https://FA%c3%9f.de/"))
        assertEquals("evil%E2%80%AEelpmaxe.example", NoteLinks.site(NoteLinks.target("https://evil" + 0x202E.toChar() + "elpmaxe.example")!!))
        assertEquals("evil%09.example", NoteLinks.site("https://evil%09.example/"))
        assertNull(NoteLinks.site("https://"))
        assertNull(NoteLinks.site("https:///?q"))
        assertNull(NoteLinks.site("mailto:a@example.com"))
    }

    @Test fun `a table row reads as one, every cell after its column's name`() {
        val pair = { name: String, value: String -> "$name: $value" }
        val names = listOf("Day", "Distance", "Notes")
        assertEquals("Day, Distance, Notes", NoteMarkdownRows.tableRowSpeech(names, names, header = true, pair))
        assertEquals("Day: Sat, Notes: long climb", NoteMarkdownRows.tableRowSpeech(names, listOf("Sat", "", "long climb"), header = false, pair))
        // A column without a name, and a cell past the header's width, read as their text.
        assertEquals("Sat, Distance: 14 km, extra", NoteMarkdownRows.tableRowSpeech(listOf("", "Distance"), listOf("Sat", "14 km", "extra"), header = false, pair))
        // A long column name is said once, in the header row, not again before every cell.
        val atCap = "n".repeat(NoteMarkdownRows.MAX_SPOKEN_NAME)
        val pastCap = "n".repeat(NoteMarkdownRows.MAX_SPOKEN_NAME + 1)
        assertEquals("$atCap: v", NoteMarkdownRows.tableRowSpeech(listOf(atCap), listOf("v"), header = false, pair))
        assertEquals("v", NoteMarkdownRows.tableRowSpeech(listOf(pastCap), listOf("v"), header = false, pair))
    }

    @Test fun `a table row's link labels name their site first and are never equal`() {
        val label = { text: String, target: String -> "Link to $target: $text" }
        fun cells(markdown: String) = (blocks(markdown).single() as Block.Table).rows.last()
        fun labels(row: String) = NoteMarkdownRows.tableLinkLabels(cells("| a |\n|---|\n| $row |"), label).map { it.first }
        // Equal text, different sites: each label names its own, so a look-alike cannot hide behind the other.
        assertEquals(listOf("Link to bank.example: Pay" to "https://bank.example/pay", "Link to attacker.example: Pay" to "https://attacker.example/pay"),
            NoteMarkdownRows.tableLinkLabels(cells("| a | b |\n|---|---|\n| [Pay](https://bank.example/pay) | [Pay](https://attacker.example/pay) |"), label))
        // Equal text and site: a count keeps them apart. Blank text: the address. Mail: the address as the target.
        assertEquals(listOf("Link to bank.example: Pay", "Link to bank.example: Pay (2)", "Link to bank.example: https://bank.example/x", "Link to mailto:a@example.com: mail"),
            labels("[Pay](https://bank.example/a) [Pay](https://bank.example/b) [ ](https://bank.example/x) [mail](mailto:a@example.com)"))
        // Text that copies a count only makes the next count: all stay apart.
        assertEquals(listOf("Link to bank.example: Pay", "Link to bank.example: Pay (2)", "Link to bank.example: Pay (2) (2)"),
            labels("[Pay](https://bank.example/a) [Pay](https://bank.example/b) [Pay (2)](https://bank.example/c)"))
        // Each part keeps at most MAX_LABEL_PART characters: the text its start, the site its end, which names its owner,
        // so a long name cannot push the real one out of the label or make a huge one.
        val cap = NoteMarkdownRows.MAX_LABEL_PART
        val long = labels("[${"t".repeat(cap + 50)}](https://bank.example.${"a".repeat(5_000)}.attacker.example/p)").single()
        assertEquals("Link to ...${"a".repeat(cap - 3 - ".attacker.example".length)}.attacker.example: ${"t".repeat(cap - 3)}...", long)
        assertEquals("Link to bank.example: ${"t".repeat(cap)}", labels("[${"t".repeat(cap)}](https://bank.example/p)").single())
        // A blank link's address is cut too; a cut never splits a surrogate pair.
        assertTrue(labels("[ ](https://bank.example/${"p".repeat(5_000)})").single().length <= "Link to : ".length + 2 * cap)
        val face = String(Character.toChars(0x1F600))
        assertEquals("Link to bank.example: ${"x".repeat(cap - 4)}...", labels("[${"x".repeat(cap - 4)}$face${"y".repeat(10)}](https://bank.example/p)").single())
        assertEquals("..." + "b".repeat(cap - 4), NoteMarkdownRows.tail("a".repeat(200) + face + "b".repeat(cap - 4)))
        // A mail address names its first recipient, keeping its end (the domain) when cut; "..." says more follows,
        // other recipients or a query, which could send the mail to someone else too.
        assertEquals("Link to mailto:attacker@evil.example...: Contact support",
            labels("[Contact support](mailto:attacker@evil.example?subject=${"x".repeat(80)}support@bank.example)").single())
        assertEquals("Link to mailto:support@bank.example...: help", labels("[help](mailto:support@bank.example?bcc=attacker@evil.example)").single())
        assertEquals("Link to mailto:a@x.example...: m", labels("[m](mailto:a@x.example,b@y.example)").single())
        // Recipients part at a semicolon too, and at either written as an escape, which a mail app decodes.
        for (part in listOf(";", "%2C", "%2c", "%3B")) {
            assertEquals(part, "Link to mailto:attacker@evil.example...: m",
                labels("[m](mailto:attacker@evil.example${part}support.${"h".repeat(90)}@bank.example)").single())
        }
        assertEquals("Link to mailto:...: m", labels("[m](mailto:?to=attacker@evil.example)").single())
        val spoof = "mailto:support.bank.example." + "h".repeat(150) + "@evil.example"
        assertEquals("Link to ...${spoof.takeLast(cap - 3)}: m", labels("[m]($spoof)").single())
        assertTrue(spoof.takeLast(cap - 3).endsWith("@evil.example"))
    }

    @Test fun `a link whose address is longer than the cap shows as its text`() {
        val base = "https://e.example/"
        val atCap = base + "a".repeat(NoteLinks.MAX_ADDRESS - base.length)
        assertEquals(atCap, NoteLinks.target(atCap))
        assertNull(NoteLinks.target(atCap + "a"))
        // The cap counts the address as opened, after percent-encoding: an e with an acute accent is 6 characters.
        val accent = String(Character.toChars(0xE9))
        val fits = (NoteLinks.MAX_ADDRESS - base.length) / 6
        assertEquals(base + "%C3%A9".repeat(fits), NoteLinks.target(base + accent.repeat(fits)))
        assertNull(NoteLinks.target(base + accent.repeat(fits + 1)))
        // In a note: the text stays, with no link and no address anywhere.
        val rendered = NoteMarkdown.parse("[Invoice](${atCap}b)", label) as NoteMarkdown.Rendered.Blocks
        val paragraph = rendered.blocks.single() as Block.Paragraph
        assertEquals("Invoice", paragraph.text.text)
        assertTrue(paragraph.text.spans.none { it.href != null })
    }

    @Test(timeout = 20_000) fun `a reference to an address over the cap is not encoded again for every use`() {
        // 300,000 characters of address, named 50,000 times: encoding it on each use would be 15 billion characters.
        val body = "[r]: https://e.example/${"a".repeat(300_000)}\n\n" + "[x][r] ".repeat(50_000)
        val rendered = NoteMarkdown.parse(body, label) as Rendered.Blocks
        val paragraph = rendered.blocks.single() as Block.Paragraph
        assertTrue(paragraph.text.spans.none { it.href != null })
    }

    @Test(timeout = 20_000) fun `a reference that grows past the cap when encoded is encoded once`() {
        // Under the cap as written, 9 times longer once each letter is percent-encoded: refused, and that answer kept.
        val letter = String(Character.toChars(0x4E00))
        val destination = "https://e.example/" + letter.repeat(8_100)
        assertTrue(destination.length < NoteLinks.MAX_ADDRESS)
        assertNull(NoteLinks.target(destination))
        val body = "[r]: $destination\n\n" + "[x][r] ".repeat(100_000)
        val rendered = NoteMarkdown.parse(body, label) as Rendered.Blocks
        val paragraph = rendered.blocks.single() as Block.Paragraph
        assertTrue(paragraph.text.spans.none { it.href != null })
    }

    @Test fun `a link's address counts toward a table's grid budget`() {
        // Each row: a two-letter link to a 200-character address; the header cell is one letter.
        val address = "https://example.com/" + "p".repeat(180)
        fun table(rows: Int) = "| h |\n|---|\n" + (1..rows).joinToString("\n") { "| [ab]($address) |" }
        fun kinds(rows: Int) = NoteMarkdownRows.rows(NoteMarkdown.parse(table(rows), label)).map { it.kind }.distinct()
        val perRow = 2 + address.length
        val fits = (NoteMarkdownRows.MAX_GRID_CHARS - 1) / perRow
        // Text alone is far under the budget either way; with each address counted in full, one more row is over.
        assertEquals(listOf(Kind.TABLE), kinds(fits))
        assertEquals(listOf(Kind.TEXT), kinds(fits + 1))
        // Two addresses of the most a link may open: together over the budget, so their labels are not worked out on every bind.
        val longest = "https://e.example/" + "a".repeat(NoteLinks.MAX_ADDRESS - "https://e.example/".length)
        assertEquals(listOf(Kind.TEXT), NoteMarkdownRows.rows(NoteMarkdown.parse(
            "| h | i |\n|---|---|\n| [x]($longest) | [y]($longest) |", label)).map { it.kind }.distinct())
        // One long address used by many links, through a reference: each use counts, so the table shows as text.
        fun referenced(length: Int) = "[r]: https://e.example/${"a".repeat(length)}\n\n| h |\n|---|\n" +
            (1..40).joinToString("\n") { "| " + "[x][r] ".repeat(30).trim() + " |" }
        assertEquals(listOf(Kind.TEXT), NoteMarkdownRows.rows(NoteMarkdown.parse(referenced(5_000), label)).map { it.kind }.distinct())
        // An address over that cap makes no link at all, so the table is a grid of text with nothing to open.
        val over = NoteMarkdownRows.rows(NoteMarkdown.parse(referenced(20_000), label))
        assertEquals(listOf(Kind.TABLE), over.map { it.kind })
        assertTrue(over.single().table!!.rows.flatten().all { cell -> cell.spans.none { it.href != null } })
    }

    @Test fun `a nested list item states its level, a top-level one does not`() {
        val rows = NoteMarkdownRows.rows(NoteMarkdown.parse("- one\n  - two\n    - three\n\n1. a\n   1. b\n\n- [ ] t\n  - [x] u\n\n  more", label))
        assertEquals(listOf("one", "two", "three", "1. a", "1. b", "t", "u", "more"), rows.map { it.text!!.text })
        assertEquals(listOf(null, 2, 3, null, 2, null, 2, null), rows.map { NoteMarkdownRows.itemLevel(it) })
        // A nested item that starts with a quote, a code block or a table states its level on that row too.
        val firsts = NoteMarkdownRows.rows(NoteMarkdown.parse("- a\n  - > quoted\n  - ```\n    code\n    ```\n  - | k |\n    |---|\n    | v |", label))
        assertEquals(listOf(Kind.TEXT, Kind.TEXT, Kind.CODE, Kind.TABLE), firsts.map { it.kind })
        assertEquals(listOf(null, 2, 2, 2), firsts.map { NoteMarkdownRows.itemLevel(it) })
    }

    @Test fun `tables that could make too many cells show the body as plain text`() {
        // GFM pads every row to the header's width: 999 columns over 999 one-cell rows is 7 KB and a million cells.
        fun table(columns: Int, rows: Int) = "|" + "a|".repeat(columns) + "\n|" + "-|".repeat(columns) + "\n" + "x|\n".repeat(rows) + "\n"
        val wide = table(999, 999)
        assertTrue(wide.length < 8_000)
        assertTrue(NoteMarkdown.parse(wide, label) is Rendered.Plain)
        // Many tables, each under the per-table cap, together far over the body's.
        val many = table(315, 314).repeat(30)
        assertTrue(NoteMarkdown.tableCellsAtMost(many) > NoteMarkdown.MAX_TABLE_CELLS)
        assertTrue(NoteMarkdown.parse(many, label) is Rendered.Plain)
        // The same inside a quote.
        assertTrue(NoteMarkdown.parse(wide.lines().joinToString("\n") { "> $it" }, label) is Rendered.Plain)
        // A line may also end in a lone CR or in CR LF, as CommonMark's do; the count sees the lines the parser sees.
        for (lineEnd in listOf("\r", "\r\n")) {
            val ends = many.replace("\n", lineEnd)
            assertTrue(lineEnd, NoteMarkdown.tableCellsAtMost(ends) > NoteMarkdown.MAX_TABLE_CELLS)
            assertTrue(lineEnd, NoteMarkdown.parse(ends, label) is Rendered.Plain)
            assertEquals(lineEnd, NoteMarkdown.tableCellsAtMost(table(3, 4)), NoteMarkdown.tableCellsAtMost(table(3, 4).replace("\n", lineEnd)))
        }
        // The web review's 6 KB body: 500 columns over 2,000 rows that hold no pipe at all, a million padded cells.
        val web = "|a".repeat(500) + "|\n" + "|-".repeat(500) + "|\n" + "x\n".repeat(2_000)
        assertTrue(web.length < 7_000)
        assertTrue(NoteMarkdown.tableCellsAtMost(web) > NoteMarkdown.MAX_TABLE_CELLS)
        assertTrue(NoteMarkdown.parse(web, label) is Rendered.Plain)
        val mixed = "| a | b |\r|:--|--:|\r\n| 1 | 2 |\n\r\n| c |\r|---|\r| 3 |"
        assertEquals(9L, NoteMarkdown.tableCellsAtMost(mixed))
        // An ordinary table, and a long narrow one, still render.
        assertEquals(6L, NoteMarkdown.tableCellsAtMost("| a | b |\n|:--|--:|\n| 1 | 2 |"))
        assertEquals(0L, NoteMarkdown.tableCellsAtMost("a\n---\nb\n\n- x\n- y"))
        val long = "| n | v |\n|---|---|\n" + (0 until 1_000).joinToString("") { "| $it | v |\n" }
        assertTrue(NoteMarkdown.parse(long, label) is Rendered.Blocks)
        // Many small tables in one run of lines, a heading between them and no blank line: 63 days of 4 columns and
        // 10 rows are 2,772 cells, so the count stays near the real cells (each line counts its own table's width,
        // not every table's) and the note formats. Counting every table through the whole run gave 104,580.
        val days = (1..63).joinToString("\n") { day ->
            "## Day $day\n| a | b | c | d |\n|---|---|---|---|\n" + (1..10).joinToString("\n") { "| 1 | 2 | 3 | 4 |" }
        }
        assertTrue(NoteMarkdown.tableCellsAtMost(days) in 2_772L..4_000L)
        assertTrue(NoteMarkdown.parse(days, label) is Rendered.Blocks)
    }

    @Test fun `links to one target share one address`() {
        // Long, and still under the most a link may open.
        val target = "https://ok.example/" + "p".repeat(8_000)
        val parsed = blocks("[a][r] [b][r] [c](<$target>)\n\n[r]: $target")
        val hrefs = styled(parsed).flatMap { piece -> piece.spans.filter { it.kind == SpanKind.LINK }.map { it.href!! } }
        assertEquals(listOf(target, target, target), hrefs)
        assertTrue("one string for the three links", hrefs[0] === hrefs[1] && hrefs[1] === hrefs[2])
    }

    @Test fun `an empty ordered item keeps its number, and an outer number comes before a deeper bullet`() {
        val empty = NoteMarkdownRows.rows(NoteMarkdown.parse("1. a\n2.\n3. c", label))
        assertEquals(listOf("1. a", "2. ", "3. c"), empty.map { it.text!!.text })
        val nested = NoteMarkdownRows.rows(NoteMarkdown.parse("1. - x\n\n- 1. y\n\n1. 2. z", label))
        assertEquals(listOf(
            Triple(listOf(Slot.NUMBER), "1.", null),
            Triple(listOf(Slot.BLANK, Slot.BULLET), "x", null),
            Triple(listOf(Slot.BULLET, Slot.NUMBER), "1. y", null),
            Triple(listOf(Slot.BLANK, Slot.NUMBER), "1. 2. z", null),
        ), nested.map { Triple(it.slots, it.text?.text, it.checked) })
        val task = NoteMarkdownRows.rows(NoteMarkdown.parse("1. - [x] done", label))
        assertEquals(listOf(listOf(Slot.NUMBER) to "1.", listOf(Slot.BLANK, Slot.CHECKED) to "done"), task.map { it.slots to it.text!!.text })
        assertEquals(listOf(null, true), task.map { it.checked })
    }

    @Test fun `only the first piece of a long heading is a heading`() {
        val rows = NoteMarkdownRows.rows(NoteMarkdown.parse("# " + "word ".repeat(2_000), label))
        assertTrue(rows.size > 1)
        assertEquals(Kind.HEADING, rows.first().kind)
        assertTrue(rows.drop(1).all { it.kind == Kind.TEXT })
    }

    @Test fun `a table with a cell longer than a row shows as text rows, split`() {
        val rows = NoteMarkdownRows.rows(NoteMarkdown.parse("| a | b |\n|---|---|\n| " + "word ".repeat(1_000) + "| 2 |", label))
        assertTrue(rows.none { it.kind == Kind.TABLE })
        assertTrue(rows.all { (it.text?.text?.length ?: 0) <= NoteMarkdownRows.MAX_ROW_CHARS })
    }

    @Test fun `a failure laying out the rows shows the body as plain text`() {
        val body = "# Title\n\n- item"
        val parsed = NoteMarkdown.parse(body, label)
        for (failure in listOf<() -> Nothing>({ throw StackOverflowError() }, { throw IndexOutOfBoundsException() })) {
            val rows = NoteMarkdownRows.rowsOrPlain(parsed, body) { failure() }
            assertEquals(listOf(Kind.PLAIN), rows.map { it.kind })
            assertEquals(body, NoteMarkdownRows.visibleText(rows))
        }
        assertEquals(NoteMarkdownRows.rows(parsed), NoteMarkdownRows.rowsOrPlain(parsed, body))
    }

    @Test fun `list rows carry their markers, numbers and task states`() {
        val rows = NoteMarkdownRows.rows(NoteMarkdown.parse("- a\n  - b\n\n  more\n\n3. x\n4. y\n\n- [x] done\n- [ ] todo\n\n- - z\n\n> - q", label))
        val shown = rows.map { Triple(it.slots, it.text?.text, it.checked) }
        assertEquals(listOf(
            Triple(listOf(Slot.BULLET), "a", null),
            Triple(listOf(Slot.BLANK, Slot.BULLET), "b", null),
            Triple(listOf(Slot.BLANK), "more", null),
            Triple(listOf(Slot.NUMBER), "3. x", null),
            Triple(listOf(Slot.NUMBER), "4. y", null),
            Triple(listOf(Slot.CHECKED), "done", true),
            Triple(listOf(Slot.UNCHECKED), "todo", false),
            Triple(listOf(Slot.BULLET, Slot.BULLET), "z", null),
            Triple(listOf(Slot.QUOTE, Slot.BULLET), "q", null),
        ), shown)
        assertEquals("3. ", rows[3].hang)
        assertTrue(rows[3].numbered)
        assertEquals(listOf(1, 2, 1, 1, 1, 1, 1, 2, 1), rows.map { it.listDepth })
        // A code block that starts an ordered item: the number on a row of its own, then the code.
        val code = NoteMarkdownRows.rows(NoteMarkdown.parse("1. ```\n   code\n   ```", label))
        assertEquals(listOf(Kind.TEXT to "1.", Kind.CODE to "code"), code.map { it.kind to (it.text?.text ?: it.code) })
    }

    @Test fun `an ordered item's number stands in its item's place, where a bullet would`() {
        val body = """
            |- a
            |
            |1. b
            |
            |   more
            |
            |> 1. q
            |
            |1. > r
            |
            |1. ```
            |   code
            |   ```
        """.trimMargin()
        val rows = NoteMarkdownRows.rows(NoteMarkdown.parse(body, label))
        assertEquals(listOf(
            Triple(listOf(Slot.BULLET), "a", false),
            // The number leads the text in the item's own place, so "b" starts where "a" does.
            Triple(listOf(Slot.NUMBER), "1. b", true),
            // A later row of the item keeps the place and lines up after the number.
            Triple(listOf(Slot.BLANK), "more", false),
            Triple(listOf(Slot.QUOTE, Slot.NUMBER), "1. q", true),
            // A quote between the item's place and the text: the number stays after the bar, in the text.
            Triple(listOf(Slot.BLANK, Slot.QUOTE), "1. r", true),
            // A code block's number on a row of its own, in the same place.
            Triple(listOf(Slot.NUMBER), "2.", true),
        ), rows.filter { it.kind == Kind.TEXT }.map { Triple(it.slots, it.text!!.text, it.numbered) })
        assertEquals(listOf("", "1. ", "1. ", "1. ", "1. ", "2. "), rows.filter { it.kind == Kind.TEXT }.map { it.hang })
        assertEquals(listOf(false, true, true, true, false, true), rows.filter { it.kind == Kind.TEXT }.map { it.numberInPlace })
        assertEquals(listOf(Slot.BLANK), rows.single { it.kind == Kind.CODE }.slots)
    }

    @Test fun `an ordered task item keeps its checkbox, with the number after it`() {
        val rows = NoteMarkdownRows.rows(NoteMarkdown.parse("1. [x] Buy milk\n\n   more\n2. [ ] Bread\n3. - [x] nested", label))
        assertEquals(listOf(
            Triple(listOf(Slot.CHECKED), "1. Buy milk", true),
            Triple(listOf(Slot.BLANK), "more", null),
            Triple(listOf(Slot.UNCHECKED), "2. Bread", false),
            // An ordered item whose first block is a task list: its number on a row of its own, in its place.
            Triple(listOf(Slot.NUMBER), "3.", null),
            Triple(listOf(Slot.BLANK, Slot.CHECKED), "nested", true),
        ), rows.map { Triple(it.slots, it.text?.text, it.checked) })
        // The number stays text after the checkbox, so the item's later rows hang by all of it.
        assertEquals(listOf(false, false, false, true, false), rows.map { it.numberInPlace })
        assertEquals("1. ", rows[1].hang)
    }
}
