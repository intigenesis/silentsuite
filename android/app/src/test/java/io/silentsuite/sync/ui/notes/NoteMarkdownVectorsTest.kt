package io.silentsuite.sync.ui.notes

import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import io.silentsuite.sync.ui.notes.NoteMarkdown.Block
import io.silentsuite.sync.ui.notes.NoteMarkdown.Rendered
import io.silentsuite.sync.ui.notes.NoteMarkdown.SpanKind
import io.silentsuite.sync.ui.notes.NoteMarkdown.Styled
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The Notes Markdown profile's shared vectors (`contracts/notes-markdown/v1-vectors.json`, read in place, as the
 * Birthdays vectors are) through the Android parser and block model, before any view is built. Expectations come only
 * from the file; the extractor below reads the block model and the rows the views are made from. Every case runs,
 * the GFM ones included: Android has the three extensions from the start.
 */
class NoteMarkdownVectorsTest {
    private val file: JsonObject by lazy {
        JsonParser.parseString(File("../../contracts/notes-markdown/v1-vectors.json").readText(Charsets.UTF_8)).asJsonObject
    }

    private val cases: List<JsonObject> get() = file.getAsJsonArray("cases").map { it.asJsonObject }

    private val imageLabel: (String) -> String = { alt -> if (alt.isEmpty()) "Image not shown" else "Image not shown: $alt" }

    @Test fun `the file is the v1 Notes Markdown contract`() {
        assertEquals("silentsuite.notes.markdown", file.get("contract").asString)
        assertEquals(1, file.get("version").asInt)
        assertTrue(cases.size >= 73)
        val ids = cases.map { it.get("id").asString }
        assertEquals("unique ids", ids.size, ids.toSet().size)
        for (case in cases) assertTrue(case.get("since").asString in setOf("commonmark", "gfm"))
    }

    @Test fun `the hostile cases keep their exact characters`() {
        val byId = cases.associate { it.get("id").asString to it.get("markdown").asString }
        assertTrue(byId.getValue("nul-and-lone-surrogates").contains('\u0000'))
        assertTrue(byId.getValue("nul-and-lone-surrogates").contains('\uD800'))
        assertTrue(byId.getValue("link-text-with-right-to-left-override").contains('\u202E'))
        assertTrue(byId.getValue("link-javascript-literal-tab").contains('\t'))
    }

    @Test fun `every case renders as the profile says`() {
        val failures = ArrayList<String>()
        for (case in cases) {
            val id = case.get("id").asString
            try {
                check(case)
            } catch (failure: AssertionError) {
                failures += "$id: ${failure.message}"
            }
        }
        assertEquals("failing cases:\n" + failures.joinToString("\n"), emptyList<String>(), failures)
    }

    private fun check(case: JsonObject) {
        val markdown = case.get("markdown").asString
        val want = case.getAsJsonObject("expect")
        val rendered = NoteMarkdown.parse(markdown, imageLabel)
        val rows = NoteMarkdownRows.rows(rendered)
        val got = Extract.of(rendered, rows)

        // Invariants for every body: only a link carries an address, and it opens only http, https or mailto, with nothing
        // left to encode. An image keeps no address at all.
        assertEquals("only links carry an address", got.links.map { it.second }, got.addresses)
        for (link in got.links) {
            assertTrue("live link ${link.second}", Regex("^(?:[hH][tT][tT][pP][sS]?://|[mM][aA][iI][lL][tT][oO]:)").containsMatchIn(link.second))
            assertEquals("normalized ${link.second}", NoteLinks.normalize(link.second), link.second)
        }

        want.get("blocks")?.let { assertEquals("blocks", strings(it.asJsonArray), got.blocks) }
        assertEquals("links", want.getAsJsonArray("links").map {
            val link = it.asJsonObject
            link.get("text").asString to link.get("href").asString
        }, got.links)
        assertEquals("images", strings(want.getAsJsonArray("images")), got.images)
        for (needle in strings(want.getAsJsonArray("text"))) assertTrue("text has <$needle> in <${got.text.take(300)}>", got.text.contains(needle))
        for (needle in strings(want.getAsJsonArray("textAbsent"))) assertTrue("text has no <$needle>", !got.text.contains(needle))
        for (needle in strings(want.getAsJsonArray("absent"))) {
            assertEquals("no address in the model has <$needle>", emptyList<String>(), got.addresses.filter { it.lowercase().contains(needle.lowercase()) })
        }
        want.get("inline")?.let { inline ->
            assertEquals("inline", inline.asJsonArray.map { it.asJsonObject.get("kind").asString to it.asJsonObject.get("text").asString }, got.inline)
        }
        want.get("hardBreaks")?.let { assertEquals("hard breaks", it.asInt, got.hardBreaks) }
        want.get("tasks")?.let { assertEquals("tasks", strings(it.asJsonArray), got.tasks) }
    }

    private fun strings(array: JsonArray?): List<String> = array?.map { it.asString } ?: emptyList()

    /** What a vector compares, read from the block model and the rows. */
    private class Extract(
        val blocks: List<String>,
        val links: List<Pair<String, String>>,
        val images: List<String>,
        val text: String,
        val inline: List<Pair<String, String>>,
        val hardBreaks: Int,
        val tasks: List<String>,
        /** Every address any span of the model carries, of whatever kind: what the profile's `absent` field is checked against. */
        val addresses: List<String>,
    ) {

        companion object {
            fun of(rendered: Rendered, rows: List<NoteMarkdownRows.Row>): Extract {
                val text = NoteMarkdownRows.visibleText(rows)
                if (rendered is Rendered.Plain) return Extract(listOf("plain"), emptyList(), emptyList(), text, emptyList(), 0, emptyList(), emptyList())
                val blocks = (rendered as Rendered.Blocks).blocks
                val styled = ArrayList<Styled>()
                val tasks = ArrayList<String>()
                fun walk(block: Block) {
                    when (block) {
                        is Block.Heading -> styled += block.text
                        is Block.Paragraph -> styled += block.text
                        is Block.Quote -> block.blocks.forEach(::walk)
                        is Block.ListBlock -> block.items.forEach { item ->
                            item.checked?.let { tasks += if (it) "checked" else "unchecked" }
                            item.blocks.forEach(::walk)
                        }
                        is Block.Table -> block.rows.forEach { styled += it }
                        is Block.Code, is Block.Html, Block.Rule -> Unit
                    }
                }
                blocks.forEach(::walk)
                val links = ArrayList<Pair<String, String>>()
                val images = ArrayList<String>()
                val inline = ArrayList<Pair<String, String>>()
                val addresses = ArrayList<String>()
                for (piece in styled) {
                    for (span in piece.spans) {
                        span.href?.let { addresses += it }
                        when (span.kind) {
                            SpanKind.LINK -> {
                                // The visible text without image placeholders, as the profile's `links` field defines it.
                                val shown = StringBuilder()
                                var at = span.start
                                for (image in piece.spans.filter { it.kind == SpanKind.IMAGE && it.start >= span.start && it.end <= span.end }) {
                                    shown.append(piece.text, at, image.start)
                                    at = image.end
                                }
                                shown.append(piece.text, at, span.end)
                                links += shown.toString() to span.href!!
                            }
                            SpanKind.IMAGE -> images += span.alt!!
                            SpanKind.EMPHASIS -> inline += "em" to piece.text.substring(span.start, span.end)
                            SpanKind.STRONG -> inline += "strong" to piece.text.substring(span.start, span.end)
                            SpanKind.CODE -> inline += "code" to piece.text.substring(span.start, span.end)
                            SpanKind.STRIKE -> inline += "del" to piece.text.substring(span.start, span.end)
                        }
                    }
                }
                return Extract(blocks.map(::kind), links, images, text, inline, styled.sumOf { it.hardBreaks }, tasks, addresses)
            }

            private fun kind(block: Block): String = when (block) {
                is Block.Heading -> "heading:${block.level}"
                is Block.Paragraph -> "paragraph"
                is Block.Code -> "code"
                is Block.Html -> "html"
                Block.Rule -> "rule"
                is Block.Quote -> "quote"
                is Block.ListBlock -> when (block.kind) {
                    NoteMarkdown.ListKind.BULLET -> "list:bullet"
                    NoteMarkdown.ListKind.ORDERED -> "list:ordered"
                    NoteMarkdown.ListKind.TASK -> "list:task"
                }
                is Block.Table -> "table:${block.rows.size}x${block.rows.maxOfOrNull { it.size } ?: 0}"
            }
        }
    }
}
