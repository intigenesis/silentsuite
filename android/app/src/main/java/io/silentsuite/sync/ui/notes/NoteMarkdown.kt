package io.silentsuite.sync.ui.notes

import org.commonmark.ext.gfm.strikethrough.Strikethrough
import org.commonmark.ext.gfm.strikethrough.StrikethroughExtension
import org.commonmark.ext.gfm.tables.TableBlock
import org.commonmark.ext.gfm.tables.TableCell
import org.commonmark.ext.gfm.tables.TableHead
import org.commonmark.ext.gfm.tables.TableRow
import org.commonmark.ext.gfm.tables.TablesExtension
import org.commonmark.ext.task.list.items.TaskListItemMarker
import org.commonmark.ext.task.list.items.TaskListItemsExtension
import org.commonmark.node.BlockQuote
import org.commonmark.node.BulletList
import org.commonmark.node.Code
import org.commonmark.node.Emphasis
import org.commonmark.node.FencedCodeBlock
import org.commonmark.node.HardLineBreak
import org.commonmark.node.Heading
import org.commonmark.node.HtmlBlock
import org.commonmark.node.HtmlInline
import org.commonmark.node.Image
import org.commonmark.node.IndentedCodeBlock
import org.commonmark.node.Link
import org.commonmark.node.LinkReferenceDefinition
import org.commonmark.node.ListItem
import org.commonmark.node.Node
import org.commonmark.node.OrderedList
import org.commonmark.node.Paragraph
import org.commonmark.node.SoftLineBreak
import org.commonmark.node.StrongEmphasis
import org.commonmark.node.Text
import org.commonmark.node.ThematicBreak
import org.commonmark.parser.Parser

/**
 * A note body as the reading view shows it, by the Notes Markdown profile (docs/contributing/notes-markdown.md):
 * CommonMark with GFM tables, task list items and strikethrough, parsed by commonmark-java and turned into a block
 * model of our own. No Android classes, so the JVM tests run the shared vectors through it as it ships. The views
 * are built from [NoteMarkdownRows]; nothing here loads, opens or runs anything.
 *
 * The profile's rules live here, not in the library: a link is live only by [NoteLinks.target]; an image keeps its
 * alt text and never its URL, which is dropped here and reaches no later step; raw HTML, in blocks and inline, is kept
 * as its literal text; bare URLs stay text (no autolink extension). Any failure to parse or build, a stack overflow
 * included, shows the body as plain text ([Rendered.Plain]), and so does a body whose tables could make more than
 * [MAX_TABLE_CELLS] cells, or one that is large for the app's memory ([tooLargeToFormat]).
 */
internal object NoteMarkdown {
    /**
     * commonmark-java's cap on open block parsers. A list level takes two (the list and its item), so the library's
     * default of 100 would flatten lists at 50 levels; 256 renders the profile's 100 levels and still bounds what a
     * deeper body costs. Deeper text stays visible as paragraph text, which the profile allows. Inline nesting keeps
     * the library's default cap of 100.
     */
    const val MAX_OPEN_BLOCKS = 256

    /**
     * The most table cells a body may make, all its tables together, before it is shown as plain text. GFM pads every
     * row of a table to the header's width, so a few bytes can make a million cells (999 columns over 999 one-cell rows
     * is 7 KB), and a dozen such tables exhaust the heap while parsing. [tableCellsAtMost] checks the whole body before
     * the parser runs; the library's own per-table cap is set to the same number as a second line.
     */
    const val MAX_TABLE_CELLS = 100_000

    /** The characters at which the parser can start a new element within a line, list and quote markers included. */
    private const val ELEMENT_STARTS = "*_~`[]!<&\\>-+.)"

    /** Internal for the test of the library's own table cap, which the body's bound keeps the app from reaching. */
    internal val parser: Parser = Parser.builder()
        .extensions(listOf(TablesExtension.builder().maxCells(MAX_TABLE_CELLS).build(), StrikethroughExtension.create(),
            TaskListItemsExtension.create()))
        .maxOpenBlockParsers(MAX_OPEN_BLOCKS)
        .build()

    /** Text with its inline styles. [hardBreaks] counts the hard line breaks, each a `\n` in [text]. */
    class Styled(val text: String, val spans: List<Span>, val hardBreaks: Int = 0)

    /**
     * A style over `text[start, end)`. Spans are in document order, an outer span before the spans inside it. A LINK
     * span carries the address it opens ([NoteLinks.target]); an IMAGE span covers its placeholder text and carries the
     * alt text, never a URL.
     */
    data class Span(val kind: SpanKind, val start: Int, val end: Int, val href: String? = null, val alt: String? = null)

    enum class SpanKind { EMPHASIS, STRONG, CODE, STRIKE, LINK, IMAGE }

    enum class Align { NONE, LEFT, CENTER, RIGHT }

    enum class ListKind { BULLET, ORDERED, TASK }

    sealed class Block {
        data class Heading(val level: Int, val text: Styled) : Block()
        data class Paragraph(val text: Styled) : Block()
        data class Code(val text: String) : Block()
        /** A raw HTML block, shown as its literal text. */
        data class Html(val text: String) : Block()
        object Rule : Block()
        data class Quote(val blocks: List<Block>) : Block()
        data class ListBlock(val kind: ListKind, val items: List<Item>) : Block()
        /** [rows] holds the header row first ([headerRows] of them), every row as long as the header. */
        data class Table(val rows: List<List<Styled>>, val headerRows: Int, val alignments: List<Align>) : Block()
    }

    /** A list item: [number] for an ordered list ("3."), [checked] for a task item, null otherwise. */
    data class Item(val number: String?, val checked: Boolean?, val blocks: List<Block>)

    sealed class Rendered {
        class Blocks(val blocks: List<Block>) : Rendered()
        /**
         * The body as plain text: parsing or building failed, or was not tried. [tooLarge] when that was for the memory
         * it takes, which a line above the text then says. U+0000 is shown as U+FFFD, as CommonMark does.
         */
        class Plain(val text: String, val tooLarge: Boolean = false) : Rendered()
    }

    /**
     * Parses [markdown]. [imageLabel] makes the placeholder text that stands where an image is, from its alt text
     * ("" for none). Safe off the main thread: the parser is immutable once built.
     */
    fun parse(markdown: String, imageLabel: (String) -> String): Rendered =
        parseWith(markdown, imageLabel, parse = parser::parse)

    /**
     * [parse] with the parser call and the memory the app may use given: the tests of the plain-text fallback pass a
     * call that fails, or a small memory.
     */
    internal fun parseWith(
        markdown: String,
        imageLabel: (String) -> String,
        memory: Long = Runtime.getRuntime().maxMemory(),
        parse: (String) -> Node,
    ): Rendered = try {
        when {
            tableCellsAtMost(markdown) > MAX_TABLE_CELLS -> plain(markdown)
            tooLargeToFormat(markdown, memory) -> plain(markdown, tooLarge = true)
            else -> Rendered.Blocks(Builder(imageLabel).blocks(parse(markdown)))
        }
    } catch (e: Exception) {
        plain(markdown)
    } catch (e: StackOverflowError) {
        plain(markdown)
    } catch (e: LinkageError) {
        // A library class whose setup once ran out of memory stays unusable for as long as the process lives.
        plain(markdown)
    } catch (e: OutOfMemoryError) {
        // For a body that passed [tooLargeToFormat] and still did not fit; what the parse held is free again here.
        plain(markdown, tooLarge = true)
    }

    fun plain(markdown: String, tooLarge: Boolean = false): Rendered =
        Rendered.Plain(markdown.replace('\u0000', '\uFFFD'), tooLarge)

    /**
     * Whether formatting [markdown] could take more of [memory], the most the app may use, than is safe, judged without
     * parsing it. Catching [OutOfMemoryError] is not enough: while the parser fills the heap, an allocation on another
     * thread can be the one that fails, which ends the app. Too large is over `memory / 32` characters, or over
     * `memory / 512` units of work: two for each line with text, one for each line without, and one for each of
     * [ELEMENT_STARTS]. The figures leave
     * about half of a 192 MB heap free at the bound, for the heaviest shapes measured on one. One pass.
     */
    internal fun tooLargeToFormat(markdown: String, memory: Long): Boolean {
        if (markdown.length > memory / 32) return true
        val most = memory / 512
        var units = 0L
        var lineHasText = false
        for (index in markdown.indices) {
            when (val char = markdown[index]) {
                ' ', '\t' -> Unit
                // `\r\n` ends one line, at its `\n`.
                '\n', '\r' -> if (char == '\n' || markdown.getOrNull(index + 1) != '\n') {
                    // The parser keeps a line with no text too, inside a code or HTML block.
                    if (!lineHasText) units += 1
                    lineHasText = false
                }
                else -> {
                    // Quote markers alone are not text.
                    if (!lineHasText && char != '>') {
                        units += 2
                        lineHasText = true
                    }
                    if (char in ELEMENT_STARTS) units += 1
                }
            }
            if (units > most) return true
        }
        return false
    }

    /**
     * An upper bound on the table cells [markdown] can make, without parsing it: a line that can be a table's
     * delimiter row (after any blanks and quote markers, only `-`, `:`, `|`, spaces and tabs, with at least one `|`
     * and one `-`) gives its columns to itself, to the line above it and to every line after it up to the next blank
     * line, which a table can take as rows. A line belongs to one table, so it counts the widest delimiter row seen
     * so far in its run of lines, not every one: many short tables with no blank line between them stay linear. One
     * pass over the body; it stops counting once past [MAX_TABLE_CELLS]. A line ends at `\n`, `\r\n` or a lone `\r`,
     * as CommonMark's do: a body with CR line ends is as many lines to this count as to the parser.
     */
    internal fun tableCellsAtMost(markdown: String): Long {
        var total = 0L
        // The current run of non-blank lines: how many so far, and the widest delimiter row among them.
        var runLines = 0
        var widest = 0
        fun closeRun() {
            runLines = 0
            widest = 0
        }
        var start = 0
        while (start <= markdown.length && total <= MAX_TABLE_CELLS) {
            var end = start
            while (end < markdown.length && markdown[end] != '\n' && markdown[end] != '\r') end += 1
            val last = end >= markdown.length
            var from = start
            while (from < end && (markdown[from] == ' ' || markdown[from] == '\t' || markdown[from] == '>')) from += 1
            if (from == end) {
                closeRun()
            } else {
                val count = delimiterColumns(markdown, from, end)
                if (count > widest && count > 0) {
                    // The line above is this table's header: it counts the new width instead of the old one.
                    if (runLines > 0) total += count - widest
                    widest = count
                }
                total += widest
                runLines += 1
            }
            if (last) break
            start = if (markdown[end] == '\r' && end + 1 < markdown.length && markdown[end + 1] == '\n') end + 2 else end + 1
        }
        return total
    }

    /** The columns of the delimiter row `markdown[from, end)`, or 0 when it cannot be one. */
    private fun delimiterColumns(markdown: String, from: Int, end: Int): Int {
        var pipes = 0
        var cells = 0
        var dashInCell = false
        for (index in from until end) {
            when (markdown[index]) {
                '|' -> {
                    pipes += 1
                    if (dashInCell) cells += 1
                    dashInCell = false
                }
                '-' -> dashInCell = true
                ':', ' ', '\t' -> Unit
                else -> return 0
            }
        }
        if (dashInCell) cells += 1
        return if (pipes > 0) cells else 0
    }

    private class Builder(private val imageLabel: (String) -> String) {
        /**
         * One answer per distinct target, so a body that names one long target many times holds it once and encodes
         * it once. A refused target is kept too (as null): one that only grows past the cap when encoded would
         * otherwise be encoded again for every use.
         */
        private val targets = HashMap<String, String?>()

        private fun target(destination: String?): String? {
            if (destination == null) return null
            if (targets.containsKey(destination)) return targets[destination]
            return NoteLinks.target(destination).also { targets[destination] = it }
        }

        fun blocks(parent: Node): List<Block> {
            val out = ArrayList<Block>()
            var node = parent.firstChild
            while (node != null) {
                block(node)?.let(out::add)
                node = node.next
            }
            return out
        }

        private fun block(node: Node): Block? = when (node) {
            is Heading -> Block.Heading(node.level.coerceIn(1, 6), inline(node))
            is Paragraph -> Block.Paragraph(inline(node))
            is FencedCodeBlock -> Block.Code(node.literal.orEmpty().removeSuffix("\n"))
            is IndentedCodeBlock -> Block.Code(node.literal.orEmpty().removeSuffix("\n"))
            is HtmlBlock -> Block.Html(node.literal.orEmpty().removeSuffix("\n"))
            is ThematicBreak -> Block.Rule
            is BlockQuote -> Block.Quote(blocks(node))
            is BulletList -> list(node, null, null)
            is OrderedList -> list(node, (node.markerStartNumber ?: 1).toLong(), node.markerDelimiter ?: ".")
            is TableBlock -> table(node)
            // A definition is used by the links that name it and shows nothing itself.
            is LinkReferenceDefinition -> null
            // Read by list(), which shows it as the item's checkbox.
            is TaskListItemMarker -> null
            // No other block can come from this parser; should one appear, its text still shows.
            else -> Block.Paragraph(inline(node))
        }

        private fun list(node: Node, start: Long?, delimiter: String?): Block {
            val items = ArrayList<Item>()
            var number = start
            var task = false
            var child = node.firstChild
            while (child != null) {
                if (child is ListItem) {
                    val checked = (child.firstChild as? TaskListItemMarker)?.isChecked
                    if (checked != null) task = true
                    items += Item(number?.let { "$it$delimiter" }, checked, blocks(child))
                    number = number?.plus(1)
                }
                child = child.next
            }
            val kind = when {
                task -> ListKind.TASK
                start != null -> ListKind.ORDERED
                else -> ListKind.BULLET
            }
            return Block.ListBlock(kind, items)
        }

        private fun table(node: TableBlock): Block {
            val rows = ArrayList<List<Styled>>()
            var headerRows = 0
            var alignments: List<Align> = emptyList()
            var section = node.firstChild
            while (section != null) {
                var row = section.firstChild
                while (row != null) {
                    if (row is TableRow) {
                        val cells = ArrayList<Styled>()
                        val rowAlignments = ArrayList<Align>()
                        var cell = row.firstChild
                        while (cell != null) {
                            if (cell is TableCell) {
                                cells += inline(cell)
                                rowAlignments += when (cell.alignment) {
                                    TableCell.Alignment.LEFT -> Align.LEFT
                                    TableCell.Alignment.CENTER -> Align.CENTER
                                    TableCell.Alignment.RIGHT -> Align.RIGHT
                                    null -> Align.NONE
                                }
                            }
                            cell = cell.next
                        }
                        if (section is TableHead) {
                            headerRows += 1
                            if (alignments.isEmpty()) alignments = rowAlignments
                        }
                        rows += cells
                    }
                    row = row.next
                }
                section = section.next
            }
            val width = rows.maxOfOrNull { it.size } ?: 0
            val even = rows.map { cells -> if (cells.size == width) cells else cells + List(width - cells.size) { Styled("", emptyList()) } }
            return Block.Table(even, headerRows, alignments + List((width - alignments.size).coerceAtLeast(0)) { Align.NONE })
        }

        private class Out {
            val text = StringBuilder()
            val spans = ArrayList<Span?>()
            var hardBreaks = 0
        }

        private fun inline(parent: Node): Styled {
            val out = Out()
            children(parent, out)
            // Emphasis nested in emphasis of the same kind over the same text adds nothing to see: kept once, so a
            // run of delimiters cannot multiply the spans a row lays out.
            return Styled(out.text.toString(), out.spans.filterNotNull().distinct(), out.hardBreaks)
        }

        private fun children(parent: Node, out: Out) {
            var node = parent.firstChild
            while (node != null) {
                inline(node, out)
                node = node.next
            }
        }

        /** Records a span over what [content] appends, in document order: the span's place is taken before its content's. */
        private inline fun span(out: Out, kind: SpanKind, href: String? = null, content: () -> Unit) {
            val slot = out.spans.size
            out.spans += null
            val start = out.text.length
            content()
            out.spans[slot] = Span(kind, start, out.text.length, href = href)
        }

        private fun inline(node: Node, out: Out) {
            when (node) {
                is Text -> out.text.append(node.literal)
                is SoftLineBreak -> out.text.append(' ')
                is HardLineBreak -> {
                    out.text.append('\n')
                    out.hardBreaks += 1
                }
                is Code -> span(out, SpanKind.CODE) { out.text.append(node.literal) }
                is Emphasis -> span(out, SpanKind.EMPHASIS) { children(node, out) }
                is StrongEmphasis -> span(out, SpanKind.STRONG) { children(node, out) }
                is Strikethrough -> span(out, SpanKind.STRIKE) { children(node, out) }
                // Raw HTML is its literal text, never markup.
                is HtmlInline -> out.text.append(node.literal)
                is Link -> {
                    val href = target(node.destination)
                    if (href == null) children(node, out) else span(out, SpanKind.LINK, href) { children(node, out) }
                }
                is Image -> {
                    // The URL goes no further than this line: only the alt text is kept.
                    val alt = altText(node).trim()
                    val start = out.text.length
                    out.text.append(imageLabel(alt))
                    out.spans += Span(SpanKind.IMAGE, start, out.text.length, alt = alt)
                }
                else -> children(node, out)
            }
        }

        /** An image's alt text: the plain text of its description, as CommonMark's HTML renderer writes it. */
        private fun altText(image: Node): String {
            val text = StringBuilder()
            fun walk(node: Node) {
                var child = node.firstChild
                while (child != null) {
                    when (child) {
                        is Text -> text.append(child.literal)
                        is Code -> text.append(child.literal)
                        is HtmlInline -> text.append(child.literal)
                        is SoftLineBreak, is HardLineBreak -> text.append(' ')
                        else -> walk(child)
                    }
                    child = child.next
                }
            }
            walk(image)
            return text.toString()
        }
    }
}
