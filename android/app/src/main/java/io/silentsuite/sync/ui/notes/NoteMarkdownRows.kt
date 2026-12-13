package io.silentsuite.sync.ui.notes

import io.silentsuite.sync.ui.notes.NoteMarkdown.Block
import io.silentsuite.sync.ui.notes.NoteMarkdown.Span
import io.silentsuite.sync.ui.notes.NoteMarkdown.Styled

/**
 * The reading view's rows: the block model of [NoteMarkdown] laid out flat, one row per block, for a RecyclerView, so
 * a long note builds views only for what is on screen. No Android classes; the views are made from these in
 * [NoteMarkdownAdapter].
 *
 * Nesting becomes [Row.slots], one per enclosing quote or list level, outer first: a quote's bar, a list item's bullet
 * or checkbox on the row where the item starts, blank on its later rows. An ordered item's number is text at the start
 * of its first row, so it is read out and copied with it; on that row the item's slot is [Slot.NUMBER], and the
 * number stands in that place, where a bullet would. Later rows of the item line up with the text after the number
 * ([Row.hang]). A text longer than [MAX_ROW_CHARS] is split into rows at a line break or a space, so no single view
 * lays out a huge text, and a table of more than [MAX_GRID_CELLS] cells, with a cell that long, with more than
 * [MAX_GRID_CHARS] characters in all, link addresses included (a grid row's link labels name where each goes,
 * worked out on every bind), or with a row of more than [MAX_GRID_ROW_LINKS] links, shows as one text row per
 * table row: a grid lays out all its cells at once, and a grid row offers its links to a screen reader as actions,
 * of which a view has at most 32. A text row keeps its first [MAX_ROW_SPANS] styles and links and shows the rest
 * of its text plain, and a table whose cells carry more shows as text rows: a view's text takes its spans one at a
 * time on the main thread, at a cost that grows with the square of their number.
 */
internal object NoteMarkdownRows {
    const val MAX_ROW_CHARS = 4_000
    const val MAX_GRID_CELLS = 400
    const val MAX_GRID_CHARS = 10_000
    const val MAX_GRID_ROW_LINKS = 32
    const val MAX_ROW_SPANS = 1_000

    /** A column name longer than this is not repeated before each of its cells when a table row is read out. */
    const val MAX_SPOKEN_NAME = 100

    /** The most characters of a link's text, and of where it goes, in the label a screen reader offers for it. */
    const val MAX_LABEL_PART = 100

    private val RECIPIENTS_PART = Regex(",|;|%2[Cc]|%3[Bb]")

    /**
     * One level's place on a row. [NUMBER] is the last place of a row that starts with the number of the ordered item
     * that place belongs to: nothing is drawn there, and the row's text starts in it, so the number shows where a
     * bullet would.
     */
    enum class Slot { QUOTE, BLANK, BULLET, CHECKED, UNCHECKED, NUMBER }

    enum class Kind { TEXT, HEADING, CODE, HTML, RULE, TABLE, PLAIN, TOO_LARGE }

    /**
     * One row. [text] for TEXT, HEADING, HTML and PLAIN rows, [code] for CODE, [table] for TABLE. [checked] is the
     * state of the task item that starts on this row, for its state description. [listDepth] counts the list levels
     * around the row. [hang] is the number of the ordered item the row belongs to, which the row's lines line up
     * after; [numbered] when the row starts with that number itself; [numberInPlace] when that number stands in the
     * item's place on its first row ([Slot.NUMBER]), so the item's later rows line up from there. A task item's number
     * stays in its text, after the checkbox. [tight] rows sit closer to the next one, as items of a list do. TOO_LARGE
     * holds nothing: it is the screen's line saying the note after it is plain text because of its size.
     */
    data class Row(
        val kind: Kind,
        val slots: List<Slot> = emptyList(),
        val listDepth: Int = 0,
        val text: Styled? = null,
        val code: String? = null,
        val table: Block.Table? = null,
        val headingLevel: Int = 0,
        val hang: String = "",
        val numbered: Boolean = false,
        val numberInPlace: Boolean = false,
        val checked: Boolean? = null,
        val tight: Boolean = false,
    )

    /**
     * [rendered] as rows, or [markdown] as plain text rows when laying it out fails, as parsing it does
     * ([NoteMarkdown.parse]). [build] is [rows]; the tests of the fallback pass one that fails.
     */
    fun rowsOrPlain(rendered: NoteMarkdown.Rendered, markdown: String, build: (NoteMarkdown.Rendered) -> List<Row> = ::rows): List<Row> =
        try {
            build(rendered)
        } catch (e: Exception) {
            rows(NoteMarkdown.plain(markdown))
        } catch (e: StackOverflowError) {
            rows(NoteMarkdown.plain(markdown))
        } catch (e: OutOfMemoryError) {
            rows(NoteMarkdown.plain(markdown, tooLarge = true))
        }

    /**
     * What a screen reader says for one table row, which it reads as one stop: a header row's names in order; a body
     * row's cells, each after its column's name from the last header row ([pair] makes "Day: Saturday"), empty cells
     * left out, and a name longer than [MAX_SPOKEN_NAME] not repeated. Cells scrolled off to the side are part of it, so
     * none is skipped.
     */
    fun tableRowSpeech(headers: List<String>, cells: List<String>, header: Boolean, pair: (String, String) -> String): String =
        if (header) {
            cells.filter { it.isNotBlank() }.joinToString(", ")
        } else {
            cells.mapIndexedNotNull { column, cell ->
                val name = headers.getOrNull(column).orEmpty()
                when {
                    cell.isBlank() -> null
                    name.isBlank() || name.length > MAX_SPOKEN_NAME -> cell
                    else -> pair(name, cell)
                }
            }.joinToString(", ")
        }

    /**
     * The labels of a table row's links, as a screen reader offers them, in order. [label] makes one from where a link
     * goes, said first (the site, [NoteLinks.site], or else the first recipient, [recipient]), and its text (or its
     * address when the text is blank). Each part keeps at most [MAX_LABEL_PART] characters: where it goes keeps its
     * end, which names the owner, and the text its start. No two labels are equal (a repeat gets a count), since
     * actions with equal labels on one view collapse into one.
     */
    fun tableLinkLabels(cells: List<Styled>, label: (String, String) -> String): List<Pair<String, String>> {
        val out = ArrayList<Pair<String, String>>()
        val used = HashSet<String>()
        for (cell in cells) {
            for (span in cell.spans) {
                val href = span.href
                if (span.kind != NoteMarkdown.SpanKind.LINK || href == null || span.start < 0 || span.end > cell.text.length || span.start >= span.end) continue
                val text = head(cell.text.substring(span.start, span.end).trim().ifEmpty { href })
                val first = label(text, NoteLinks.site(href)?.let { tail(it) } ?: recipient(href))
                var unique = first
                var count = 1
                // Each count makes a new string, so this ends within one turn more than there are labels.
                while (!used.add(unique)) {
                    count += 1
                    unique = "$first ($count)"
                }
                out += unique to href
            }
        }
        return out
    }

    /**
     * Where a link with no site goes (a mail address; a web address with no host opens nothing), for its label: the
     * address up to its first recipient's end, cut to keep that end (its domain), and "..." when other recipients or
     * a query follow, since they can send the mail to someone else too. Recipients part at a comma or a semicolon,
     * written or as `%2C` or `%3B`: a mail app reads the address decoded, and Android's address parser takes both.
     */
    private fun recipient(href: String): String {
        val address = href.substringBefore('?')
        val first = RECIPIENTS_PART.find(address)?.let { address.substring(0, it.range.first) } ?: address
        return if (first.length < href.length) tail(first) + "..." else tail(first)
    }

    /** [text] cut to its first [MAX_LABEL_PART] characters, never inside a surrogate pair. */
    internal fun head(text: String): String {
        if (text.length <= MAX_LABEL_PART) return text
        var end = MAX_LABEL_PART - 3
        if (Character.isHighSurrogate(text[end - 1])) end -= 1
        return text.substring(0, end) + "..."
    }

    /** [text] cut to its last [MAX_LABEL_PART] characters, never inside a surrogate pair. */
    internal fun tail(text: String): String {
        if (text.length <= MAX_LABEL_PART) return text
        var start = text.length - (MAX_LABEL_PART - 3)
        if (Character.isLowSurrogate(text[start])) start += 1
        return "..." + text.substring(start)
    }

    /**
     * The level a screen reader states for a row on which a list item two or more levels deep starts: its marker shows
     * on the row, in its place or after a quote's bar the item starts with; null otherwise.
     */
    fun itemLevel(row: Row): Int? {
        val starts = row.numbered || row.slots.any { it == Slot.BULLET || it == Slot.CHECKED || it == Slot.UNCHECKED || it == Slot.NUMBER }
        return if (starts && row.listDepth >= 2) row.listDepth else null
    }

    fun rows(rendered: NoteMarkdown.Rendered): List<Row> = when (rendered) {
        is NoteMarkdown.Rendered.Plain -> (if (rendered.tooLarge) listOf(Row(Kind.TOO_LARGE)) else emptyList()) +
            split(rendered.text).map { Row(Kind.PLAIN, text = Styled(it, emptyList())) }
        is NoteMarkdown.Rendered.Blocks -> Flattener().run { blocks(rendered.blocks, Context()); out }
    }

    /** What a block's rows inherit: the slots, and the list items that start on the next row. */
    private class Context(
        val slots: List<Slot> = emptyList(),
        val listDepth: Int = 0,
        /** Items whose first row this is still to be: their slot indexes and numbers. Taken by the first row made. */
        val starting: MutableList<Starting> = ArrayList(),
        /** The innermost ordered item's number, which later rows of that item hang by. */
        val hang: Hang? = null,
        val tight: Boolean = false,
    )

    /** An ordered item's number text, and whether its first row showed it in the item's place. */
    private class Hang(val text: String) {
        var inPlace = false
    }

    private class Starting(val slot: Int, val bullet: Slot, val number: String?, val checked: Boolean?, val hang: Hang?)

    private class Flattener {
        val out = ArrayList<Row>()

        fun blocks(blocks: List<Block>, context: Context) {
            for (block in blocks) block(block, context)
        }

        private fun block(block: Block, context: Context) {
            when (block) {
                is Block.Heading -> text(Kind.HEADING, block.text, context, block.level)
                is Block.Paragraph -> text(Kind.TEXT, block.text, context)
                is Block.Html -> text(Kind.HTML, Styled(block.text, emptyList()), context)
                is Block.Code -> {
                    val chunks = split(block.text)
                    chunks.forEachIndexed { index, chunk -> emit(Row(Kind.CODE, code = chunk), context, first = index == 0) }
                }
                Block.Rule -> emit(Row(Kind.RULE), context, first = true)
                is Block.Table -> table(block, context)
                is Block.Quote -> {
                    val inner = Context(context.slots + Slot.QUOTE, context.listDepth, context.starting, null, context.tight)
                    if (block.blocks.isEmpty()) text(Kind.TEXT, EMPTY, inner) else blocks(block.blocks, inner)
                }
                is Block.ListBlock -> list(block, context)
            }
        }

        private fun list(list: Block.ListBlock, context: Context) {
            val level = context.slots.size
            val listDepth = context.listDepth + 1
            list.items.forEachIndexed { index, item ->
                // Only the first item can start on a row an outer item also starts on; later items start rows of their own.
                val starting = if (index == 0) context.starting else ArrayList()
                val bullet = when (item.checked) {
                    true -> Slot.CHECKED
                    false -> Slot.UNCHECKED
                    null -> if (item.number == null) Slot.BULLET else Slot.BLANK
                }
                val hang = item.number?.let { Hang("$it ") }
                starting += Starting(level, bullet, item.number, item.checked, hang)
                val last = index == list.items.size - 1
                val inner = Context(context.slots + Slot.BLANK, listDepth, starting, hang, tight = !last || context.tight)
                if (item.blocks.isEmpty()) text(Kind.TEXT, EMPTY, inner) else blocks(item.blocks, inner)
                // An item none of whose blocks made a row still shows its marker and number.
                if (starting.isNotEmpty()) text(Kind.TEXT, EMPTY, inner)
            }
        }

        /**
         * Rows for [styled]. The numbers of the ordered items this row starts lead its text, unless a deeper item's
         * bullet or checkbox would then stand before them; [emit] then puts them on a row of their own. Only the
         * first piece of a long heading is a heading: the rest read as body text.
         */
        private fun text(kind: Kind, styled: Styled, context: Context, level: Int = 0) {
            val numbers = context.starting.mapNotNull { it.number }
            val prefix = if (numbers.isEmpty() || !numbersInText(context.starting)) "" else numbers.joinToString(" ", postfix = " ")
            val full = if (prefix.isEmpty()) styled else Styled(prefix + styled.text,
                styled.spans.map { it.copy(start = it.start + prefix.length, end = it.end + prefix.length) }, styled.hardBreaks)
            slices(full, ranges(full.text)).forEachIndexed { index, piece ->
                val rowKind = if (index > 0 && kind == Kind.HEADING) Kind.TEXT else kind
                emit(Row(rowKind, text = budget(piece), headingLevel = level), context, first = index == 0,
                    numberedBy = if (index == 0 && prefix.isNotEmpty()) prefix else null)
            }
        }

        private fun table(table: Block.Table, context: Context) {
            val cells = table.rows.sumOf { it.size }
            // A link's address counts too: its label is worked out from it on every bind, on the main thread.
            val chars = table.rows.sumOf { row ->
                row.sumOf { cell ->
                    cell.text.length.toLong() + cell.spans.sumOf { span ->
                        if (span.kind == NoteMarkdown.SpanKind.LINK) (span.href?.length ?: 0).toLong() else 0L
                    }
                }
            }
            val links = table.rows.maxOfOrNull { row -> row.sumOf { cell -> cell.spans.count { it.kind == NoteMarkdown.SpanKind.LINK } } } ?: 0
            val spans = table.rows.sumOf { row -> row.sumOf { it.spans.size } }
            if (cells <= MAX_GRID_CELLS && chars <= MAX_GRID_CHARS && links <= MAX_GRID_ROW_LINKS && spans <= MAX_ROW_SPANS &&
                table.rows.all { row -> row.all { it.text.length <= MAX_ROW_CHARS } }) {
                emit(Row(Kind.TABLE, table = table), context, first = true)
                return
            }
            // Too large for a grid of views: each table row as text, cells divided by " | ", split like any long text.
            for (row in table.rows) {
                val text = StringBuilder()
                val spans = ArrayList<Span>()
                row.forEachIndexed { index, cell ->
                    if (index > 0) text.append(" | ")
                    val offset = text.length
                    text.append(cell.text)
                    cell.spans.mapTo(spans) { it.copy(start = it.start + offset, end = it.end + offset) }
                }
                text(Kind.TEXT, Styled(text.toString(), spans, row.sumOf { it.hardBreaks }), context)
            }
        }

        /**
         * Adds [row] with the context's slots. The first row a block makes takes the items still starting: their
         * bullets or checkboxes show in their slots. Ordered numbers that [row] does not carry ([numberedBy]), for a
         * code block, table or rule, or ahead of a deeper bullet, go on a row of their own at their item's level,
         * first. Later rows of an item hang by its number.
         */
        private fun emit(row: Row, context: Context, first: Boolean, numberedBy: String? = null) {
            val slots = context.slots.toMutableList()
            var checked: Boolean? = null
            if (first && context.starting.isNotEmpty()) {
                val starting = context.starting.toList()
                context.starting.clear()
                val lastNumbered = starting.indexOfLast { it.number != null }
                val tail = if (lastNumbered >= 0 && numberedBy == null) {
                    val head = starting.subList(0, lastNumbered + 1)
                    val numberSlots = slots.subList(0, head.last().slot + 1).toMutableList()
                    for (item in head) numberSlots[item.slot] = item.bullet
                    // A task item's place keeps its checkbox; the number follows it as text.
                    if (head.last().bullet == Slot.BLANK) {
                        numberSlots[numberSlots.lastIndex] = Slot.NUMBER
                        head.last().hang?.inPlace = true
                    }
                    val numbers = head.mapNotNull { it.number }.joinToString(" ")
                    out += Row(Kind.TEXT, numberSlots, numberSlots.count { it != Slot.QUOTE },
                        text = Styled(numbers, emptyList()), hang = "$numbers ", numbered = true,
                        numberInPlace = numberSlots.last() == Slot.NUMBER,
                        checked = head.lastOrNull { it.checked != null }?.checked, tight = true)
                    starting.subList(lastNumbered + 1, starting.size)
                } else {
                    starting
                }
                for (item in tail) slots[item.slot] = item.bullet
                // The number leading the text stands in its item's place when that place is the row's last and holds
                // no checkbox.
                val leading = if (numberedBy != null) tail.lastOrNull { it.number != null } else null
                if (leading != null && leading.bullet == Slot.BLANK && leading.slot == slots.lastIndex) {
                    slots[leading.slot] = Slot.NUMBER
                    leading.hang?.inPlace = true
                }
                checked = tail.lastOrNull { it.checked != null }?.checked
            }
            out += row.copy(slots = slots, listDepth = context.listDepth, hang = numberedBy ?: context.hang?.text.orEmpty(),
                numbered = numberedBy != null,
                numberInPlace = if (numberedBy != null) slots.lastOrNull() == Slot.NUMBER else context.hang?.inPlace == true,
                checked = checked, tight = context.tight)
        }
    }

    private val EMPTY = Styled("", emptyList())

    /** Whether the numbers of the [starting] items can lead the row's text: no deeper item's bullet or checkbox starts there too. */
    private fun numbersInText(starting: List<Starting>): Boolean {
        val last = starting.indexOfLast { it.number != null }
        return last < 0 || starting.subList(last + 1, starting.size).all { it.bullet == Slot.BLANK }
    }

    /**
     * [styled] cut at each of [ranges] (in order, not overlapping), its spans clipped to each cut. One pass over the
     * spans, in order of where they start: a cut looks only at the spans still open where it starts and those that
     * start in it.
     */
    private fun slices(styled: Styled, ranges: List<Pair<Int, Int>>): List<Styled> {
        if (ranges.size == 1 && ranges[0].first == 0 && ranges[0].second == styled.text.length) return listOf(styled)
        val ordered = styled.spans.sortedBy { it.start }
        var next = 0
        val open = ArrayList<Span>()
        return ranges.map { (start, end) ->
            while (next < ordered.size && ordered[next].start < end) open += ordered[next++]
            val spans = open.mapNotNull { span ->
                val from = maxOf(span.start, start)
                val to = minOf(span.end, end)
                if (from < to || (span.start == span.end && span.start in start until end)) span.copy(start = from - start, end = to - start) else null
            }
            // A later cut starts at this one's end or after it.
            open.removeAll { it.end <= end }
            val text = styled.text.substring(start, end)
            Styled(text, spans, text.count { it == '\n' }.coerceAtMost(styled.hardBreaks))
        }
    }

    /** [styled] with at most [MAX_ROW_SPANS] spans: the first ones, so the rest of its text shows plain. */
    private fun budget(styled: Styled): Styled =
        if (styled.spans.size <= MAX_ROW_SPANS) styled else Styled(styled.text, styled.spans.take(MAX_ROW_SPANS), styled.hardBreaks)

    /**
     * [text] in pieces of at most [MAX_ROW_CHARS]: cut at a line break, which ends the piece and is dropped (the next
     * row is the next line), else after a space, else anywhere but inside a surrogate pair.
     */
    fun split(text: String): List<String> = ranges(text).map { (start, end) -> text.substring(start, end) }

    private fun ranges(text: String): List<Pair<Int, Int>> {
        if (text.length <= MAX_ROW_CHARS) return listOf(0 to text.length)
        val out = ArrayList<Pair<Int, Int>>()
        var start = 0
        while (text.length - start > MAX_ROW_CHARS) {
            val limit = start + MAX_ROW_CHARS
            val floor = start + MAX_ROW_CHARS / 2
            val newline = lastIn(text, '\n', limit, floor)
            if (newline >= floor) {
                out += start to newline
                start = newline + 1
                continue
            }
            val space = lastIn(text, ' ', limit - 1, floor)
            val cut = when {
                space >= floor -> space + 1
                text[limit - 1].isHighSurrogate() && text[limit].isLowSurrogate() -> limit - 1
                else -> limit
            }
            out += start to cut
            start = cut
        }
        if (start < text.length) out += start to text.length
        return out
    }

    /** The last [char] in [text] at or before [from] and not before [floor], else -1: a search that stops at the floor. */
    private fun lastIn(text: String, char: Char, from: Int, floor: Int): Int {
        var index = minOf(from, text.length - 1)
        while (index >= floor) {
            if (text[index] == char) return index
            index--
        }
        return -1
    }

    /** The text the rows show, one row a line, cells divided by spaces: what the vectors' `text` and `textAbsent` see. */
    fun visibleText(rows: List<Row>): String = rows.joinToString("\n") { row ->
        when (row.kind) {
            Kind.CODE -> row.code.orEmpty()
            Kind.TABLE -> row.table?.rows.orEmpty().joinToString("\n") { cells -> cells.joinToString(" ") { it.text } }
            Kind.RULE -> ""
            else -> row.text?.text.orEmpty()
        }
    }
}
