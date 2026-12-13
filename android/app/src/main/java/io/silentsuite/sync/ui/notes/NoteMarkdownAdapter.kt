package io.silentsuite.sync.ui.notes

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.graphics.RectF
import android.graphics.Typeface
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextPaint
import android.text.method.ArrowKeyMovementMethod
import android.text.method.LinkMovementMethod
import android.text.style.BackgroundColorSpan
import android.text.style.ClickableSpan
import android.text.style.ForegroundColorSpan
import android.text.style.LeadingMarginSpan
import android.text.style.StrikethroughSpan
import android.text.style.StyleSpan
import android.text.style.TypefaceSpan
import android.util.TypedValue
import android.view.Gravity
import android.view.MotionEvent
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup
import android.view.accessibility.AccessibilityManager
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.TableLayout
import android.widget.TableRow
import android.widget.TextView
import androidx.core.content.ContextCompat
import androidx.core.content.withStyledAttributes
import androidx.core.view.AccessibilityDelegateCompat
import androidx.core.view.ViewCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat
import androidx.core.view.accessibility.AccessibilityNodeInfoCompat.AccessibilityActionCompat
import androidx.recyclerview.widget.RecyclerView
import com.google.android.material.progressindicator.LinearProgressIndicator
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.notes.NoteMarkdown.SpanKind
import io.silentsuite.sync.ui.notes.NoteMarkdown.Styled
import io.silentsuite.sync.ui.notes.NoteMarkdownRows.Kind
import io.silentsuite.sync.ui.notes.NoteMarkdownRows.Row
import io.silentsuite.sync.ui.notes.NoteMarkdownRows.Slot

/**
 * The reading view: the note's title, in the viewer its details line, then one view per row of [NoteMarkdownRows],
 * made only for the rows on screen. Every text is a [SensitiveTextView]. Links are [NoteLinkSpan]s, which call
 * [onLink] with the address and the view it is in on a tap, by touch, keyboard or TalkBack; nothing opens from here.
 * Headings are marked as accessibility headings, a task row says whether it is checked, a nested list item its level,
 * and quotes and code blocks say what they are. A table row is one stop for a screen reader, every cell with its
 * column's name and its links as actions, so no cell scrolled off to the side is skipped. Sizes follow the text
 * appearance, so they grow with the font scale; code and tables scroll sideways.
 */
internal class NoteMarkdownAdapter(private val onLink: (String, View) -> Unit) : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
    private sealed class Item {
        data class Title(val text: String) : Item()
        data class Meta(val text: String) : Item()
        class Body(val row: Row) : Item()
        object Progress : Item()
    }

    private var header: List<Item> = emptyList()
    private var body: List<Item> = emptyList()

    /** The rows shown, for runtime tests. */
    var rows: List<Row> = emptyList()
        private set

    /** Shows [title] and, in the viewer, [meta] above the body. Rebinds only what changed, so a selection elsewhere stays. */
    fun setHeader(title: String, meta: String?) {
        val next = listOfNotNull(Item.Title(title), meta?.let { Item.Meta(it) })
        if (next == header) return
        val before = header
        header = next
        if (before.size == next.size) next.indices.filter { before[it] != next[it] }.forEach { notifyItemChanged(it) }
        else notifyDataSetChanged()
    }

    fun setRows(rows: List<Row>) {
        this.rows = rows
        body = rows.map { Item.Body(it) }
        notifyDataSetChanged()
    }

    fun showProgress() {
        rows = emptyList()
        body = listOf(Item.Progress)
        notifyDataSetChanged()
    }

    override fun getItemCount(): Int = header.size + body.size

    private fun item(position: Int): Item = if (position < header.size) header[position] else body[position - header.size]

    override fun getItemViewType(position: Int): Int = when (val item = item(position)) {
        is Item.Title -> TYPE_TITLE
        is Item.Meta -> TYPE_META
        Item.Progress -> TYPE_PROGRESS
        is Item.Body -> when (item.row.kind) {
            Kind.CODE -> TYPE_CODE
            Kind.TABLE -> TYPE_TABLE
            Kind.RULE -> TYPE_RULE
            else -> TYPE_TEXT
        }
    }

    override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
        val context = parent.context
        val view: View = when (viewType) {
            TYPE_TITLE -> SensitiveTextView(context).apply {
                id = R.id.note_title
                layoutParams = RecyclerView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                setTextAppearance(com.google.android.material.R.style.TextAppearance_Material3_TitleLarge)
                setTextColor(ContextCompat.getColor(context, R.color.semantic_on_surface))
                setTextIsSelectable(true)
                ViewCompat.setAccessibilityHeading(this, true)
            }
            TYPE_META -> TextView(context).apply {
                id = R.id.note_meta
                layoutParams = RecyclerView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
                setTextAppearance(com.google.android.material.R.style.TextAppearance_Material3_BodySmall)
                setTextColor(ContextCompat.getColor(context, R.color.semantic_on_surface_variant))
                setPadding(0, dp(context, 8), 0, 0)
            }
            TYPE_PROGRESS -> LinearProgressIndicator(context).apply {
                layoutParams = RecyclerView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                    topMargin = dp(context, 16)
                }
                isIndeterminate = true
                contentDescription = context.getString(R.string.notes_rendering)
            }
            else -> NoteMarkdownRowView(context, content(context, viewType))
        }
        return object : RecyclerView.ViewHolder(view) {}
    }

    private fun content(context: Context, viewType: Int): View = when (viewType) {
        TYPE_CODE -> HorizontalScrollView(context).apply {
            notScrolledByScreenReaders(this)
            setBackgroundColor(ContextCompat.getColor(context, R.color.semantic_surface_variant))
            isFillViewport = true
            addView(text(context).apply {
                typeface = Typeface.MONOSPACE
                val pad = dp(context, 12)
                setPadding(pad, pad, pad, pad)
            })
        }
        TYPE_TABLE -> HorizontalScrollView(context).apply {
            notScrolledByScreenReaders(this)
            addView(TableLayout(context).apply {
                setBackgroundColor(ContextCompat.getColor(context, R.color.semantic_outline_variant))
                setPadding(1, 1, 1, 1)
            }, ViewGroup.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        TYPE_RULE -> View(context).apply {
            setBackgroundColor(ContextCompat.getColor(context, R.color.semantic_outline_variant))
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            layoutParams = FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(context, 1)).apply {
                topMargin = dp(context, 8)
                bottomMargin = dp(context, 8)
            }
        }
        else -> text(context)
    }

    private fun text(context: Context) = SensitiveTextView(context).apply {
        setTextAppearance(com.google.android.material.R.style.TextAppearance_Material3_BodyLarge)
        setTextColor(ContextCompat.getColor(context, R.color.semantic_on_surface))
        // The text-on-light green (4.5:1 and more on the light background); the brand green is 2.49:1 there.
        setLinkTextColor(ContextCompat.getColor(context, R.color.semantic_action_text))
        setLineSpacing(0f, 1.2f)
        setTextIsSelectable(true)
        setOnTouchListener(NoteLinkTouch())
    }

    override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
        when (val item = item(position)) {
            is Item.Title -> (holder.itemView as TextView).text = item.text
            is Item.Meta -> (holder.itemView as TextView).text = item.text
            Item.Progress -> Unit
            is Item.Body -> bind(holder.itemView as NoteMarkdownRowView, item.row)
        }
    }

    override fun onViewAttachedToWindow(holder: RecyclerView.ViewHolder) {
        // A selectable text view that was recycled refuses a new selection until it is enabled again.
        fun refresh(view: View) {
            if (view is TextView && view.isTextSelectable) {
                view.isEnabled = false
                view.isEnabled = true
            } else if (view is ViewGroup) {
                for (index in 0 until view.childCount) refresh(view.getChildAt(index))
            }
        }
        refresh(holder.itemView)
    }

    private fun bind(view: NoteMarkdownRowView, row: Row) {
        val context = view.context
        view.bind(row)
        when (row.kind) {
            Kind.CODE -> {
                val text = (view.content as HorizontalScrollView).getChildAt(0) as TextView
                text.text = row.code
                text.movementMethod = ArrowKeyMovementMethod.getInstance()
                role(text, R.string.notes_role_code)
                ViewCompat.setStateDescription(text, level(context, row))
            }
            Kind.TABLE -> bindTable(context, view.content as HorizontalScrollView, row)
            Kind.RULE -> Unit
            else -> {
                val text = view.content as TextView
                val notice = row.kind == Kind.TOO_LARGE
                text.setTextAppearance(when {
                    notice -> com.google.android.material.R.style.TextAppearance_Material3_BodySmall
                    row.kind != Kind.HEADING -> com.google.android.material.R.style.TextAppearance_Material3_BodyLarge
                    row.headingLevel == 1 -> com.google.android.material.R.style.TextAppearance_Material3_HeadlineSmall
                    row.headingLevel == 2 -> com.google.android.material.R.style.TextAppearance_Material3_TitleLarge
                    row.headingLevel == 3 -> com.google.android.material.R.style.TextAppearance_Material3_TitleMedium
                    else -> com.google.android.material.R.style.TextAppearance_Material3_TitleSmall
                })
                text.setTextColor(ContextCompat.getColor(context,
                    if (notice) R.color.semantic_on_surface_variant else R.color.semantic_on_surface))
                // A text appearance sets the theme's link color (the brand green, 2.49:1 on the light background) again.
                text.setLinkTextColor(ContextCompat.getColor(context, R.color.semantic_action_text))
                if (row.kind == Kind.HEADING && row.headingLevel >= 4) text.setTypeface(text.typeface, Typeface.BOLD)
                val styled = if (notice) Styled(context.getString(R.string.notes_too_large_to_format), emptyList())
                    else row.text ?: Styled("", emptyList())
                val spannable = spans(context, styled)
                if (row.hang.isNotEmpty()) {
                    // A number in its item's place ends where a bullet's place does, or later when wider; the row's
                    // other lines, and the item's later rows, start where the text after it does.
                    val width = text.paint.measureText(row.hang)
                    val (first, rest) = when {
                        row.slots.lastOrNull() == Slot.NUMBER -> maxOf(0f, view.step - width) to maxOf(view.step, width)
                        row.numbered -> 0f to width
                        // A later row: from the item's place when its number stood there, else after the number's text.
                        row.numberInPlace -> maxOf(0f, width - view.step).let { it to it }
                        else -> width to width
                    }
                    spannable.setSpan(LeadingMarginSpan.Standard(first.toInt(), rest.toInt()), 0, spannable.length,
                        Spanned.SPAN_INCLUSIVE_INCLUSIVE)
                }
                text.text = spannable
                text.movementMethod = if (styled.spans.any { it.kind == SpanKind.LINK }) LinkMovementMethod.getInstance()
                    else ArrowKeyMovementMethod.getInstance()
                // The delegate first: on API 29 the compat state description below is applied through it.
                role(text, if (Slot.QUOTE in row.slots) R.string.notes_role_quote else null)
                ViewCompat.setAccessibilityHeading(text, row.kind == Kind.HEADING)
                val states = listOfNotNull(
                    row.checked?.let { context.getString(if (it) R.string.notes_task_checked else R.string.notes_task_unchecked) },
                    level(context, row),
                )
                ViewCompat.setStateDescription(text, states.takeIf { it.isNotEmpty() }?.joinToString(", "))
            }
        }
    }

    private fun bindTable(context: Context, scroll: HorizontalScrollView, row: Row) {
        val table = scroll.getChildAt(0) as TableLayout
        table.removeAllViews()
        val model = row.table ?: return
        val names = model.rows.getOrNull(model.headerRows - 1)?.map { it.text }.orEmpty()
        var level = level(context, row)
        model.rows.forEachIndexed { index, cells ->
            val header = index < model.headerRows
            val tableRow = TableRow(context)
            // One stop for a screen reader: it reads only the cells on screen, so a grid scrolled sideways would lose
            // the rest. The row says every cell with its column's name, and offers each link in it as an action.
            val speech = NoteMarkdownRows.tableRowSpeech(names, cells.map { it.text }, header) { name, value ->
                context.getString(R.string.notes_table_cell, name, value)
            }
            val links = NoteMarkdownRows.tableLinkLabels(cells) { text, target ->
                context.getString(R.string.notes_table_link_action, text, target)
            }
            // A row with nothing to say and no link is no stop at all; one with only blank-text links says them.
            if (speech.isBlank() && links.isEmpty()) {
                tableRow.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
            } else {
                tableRow.contentDescription = speech.ifBlank { links.joinToString(", ") { it.first } }
                tableRow.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_YES
                ViewCompat.setScreenReaderFocusable(tableRow, true)
                // A nested item that starts with the table states its level on the table's first row that is a stop.
                ViewCompat.setStateDescription(tableRow, level)
                level = null
            }
            for ((label, href) in links) ViewCompat.addAccessibilityAction(tableRow, label) { row, _ -> onLink(href, row); true }
            cells.forEachIndexed { column, cell ->
                tableRow.addView(text(context).apply {
                    importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                    val pad = dp(context, 8)
                    setPadding(pad, pad / 2, pad, pad / 2)
                    // A long cell wraps instead of widening the whole table without end.
                    maxWidth = dp(context, 320)
                    setBackgroundColor(ContextCompat.getColor(context,
                        if (header) R.color.semantic_surface_variant else R.color.semantic_surface))
                    gravity = when (model.alignments.getOrNull(column)) {
                        NoteMarkdown.Align.CENTER -> Gravity.CENTER_HORIZONTAL
                        NoteMarkdown.Align.RIGHT -> Gravity.END
                        else -> Gravity.START
                    }
                    text = spans(context, cell)
                    if (header) setTypeface(typeface, Typeface.BOLD)
                    movementMethod = if (cell.spans.any { it.kind == SpanKind.LINK }) LinkMovementMethod.getInstance()
                        else ArrowKeyMovementMethod.getInstance()
                }, TableRow.LayoutParams(TableRow.LayoutParams.WRAP_CONTENT, TableRow.LayoutParams.MATCH_PARENT).apply {
                    setMargins(1, 1, 1, 1)
                })
            }
            table.addView(tableRow)
        }
    }

    /**
     * Keeps TalkBack from scrolling [scroll], a code block's or table's sideways scroller: TalkBack scrolls the nearest
     * scrollable view when it runs out of nodes on screen, and one at the bottom edge would take that in place of the
     * note, so swiping forward stopped there. Nothing in it needs the scroll to be heard: a code block is one text and a
     * table row says all its cells. Only while touch exploration is on, TalkBack's mode: Switch Access and Voice Access
     * serve people who see the screen and scroll it to see the rest. Touch still scrolls it.
     */
    private fun notScrolledByScreenReaders(scroll: HorizontalScrollView) {
        ViewCompat.setAccessibilityDelegate(scroll, object : AccessibilityDelegateCompat() {
            override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfoCompat) {
                super.onInitializeAccessibilityNodeInfo(host, info)
                if (!exploringByTouch(host.context)) return
                info.isScrollable = false
                for (action in SIDEWAYS) info.removeAction(action)
            }

            override fun performAccessibilityAction(host: View, action: Int, args: android.os.Bundle?): Boolean =
                if (exploringByTouch(host.context) && SIDEWAYS.any { it.id == action }) false
                else super.performAccessibilityAction(host, action, args)
        })
    }

    private fun exploringByTouch(context: Context): Boolean = touchExplorationForTesting
        ?: (context.getSystemService(AccessibilityManager::class.java)?.isTouchExplorationEnabled == true)

    /** "Level 2" for a row on which a nested list item starts ([NoteMarkdownRows.itemLevel]), else null. */
    private fun level(context: Context, row: Row): String? =
        NoteMarkdownRows.itemLevel(row)?.let { context.getString(R.string.notes_list_level, it) }

    /** Says what [view] is when [role] is given (a quote, a code block); on API 29 the delegate also carries the compat state description. */
    private fun role(view: View, role: Int?) {
        val description = role?.let { view.context.getString(it) }
        ViewCompat.setAccessibilityDelegate(view, object : AccessibilityDelegateCompat() {
            override fun onInitializeAccessibilityNodeInfo(host: View, info: AccessibilityNodeInfoCompat) {
                super.onInitializeAccessibilityNodeInfo(host, info)
                if (description != null) info.roleDescription = description
            }
        })
    }

    /** [styled] as Android text: styles, code in monospace on a tint, links that ask before opening, image placeholders in italics. */
    private fun spans(context: Context, styled: Styled): SpannableStringBuilder {
        val out = SpannableStringBuilder(styled.text)
        val muted = ContextCompat.getColor(context, R.color.semantic_on_surface_variant)
        val codeTint = ContextCompat.getColor(context, R.color.semantic_surface_variant)
        for (span in styled.spans) {
            if (span.start >= span.end || span.end > out.length) continue
            val made: List<Any> = when (span.kind) {
                SpanKind.EMPHASIS -> listOf(StyleSpan(Typeface.ITALIC))
                SpanKind.STRONG -> listOf(StyleSpan(Typeface.BOLD))
                SpanKind.STRIKE -> listOf(StrikethroughSpan())
                SpanKind.CODE -> listOf(TypefaceSpan("monospace"), BackgroundColorSpan(codeTint))
                SpanKind.LINK -> listOf(NoteLinkSpan(span.href ?: continue, onLink))
                SpanKind.IMAGE -> listOf(StyleSpan(Typeface.ITALIC), ForegroundColorSpan(muted))
            }
            for (made in made) out.setSpan(made, span.start, span.end, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
        }
        return out
    }

    companion object {
        /** Stands in for touch exploration in tests, where no screen reader runs; null reads the real state. */
        @androidx.annotation.VisibleForTesting
        internal var touchExplorationForTesting: Boolean? = null

        /** The scroll actions a sideways scroller would offer a screen reader. */
        private val SIDEWAYS = listOf(AccessibilityActionCompat.ACTION_SCROLL_FORWARD, AccessibilityActionCompat.ACTION_SCROLL_BACKWARD,
            AccessibilityActionCompat.ACTION_SCROLL_LEFT, AccessibilityActionCompat.ACTION_SCROLL_RIGHT)

        private const val TYPE_TITLE = 1
        private const val TYPE_META = 2
        private const val TYPE_TEXT = 3
        private const val TYPE_CODE = 4
        private const val TYPE_TABLE = 5
        private const val TYPE_RULE = 6
        private const val TYPE_PROGRESS = 7

        fun dp(context: Context, value: Int): Int =
            TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), context.resources.displayMetrics).toInt()
    }
}

/** A live link in a note: a tap asks the screen, which shows the address before anything opens ([NoteLinkDialog]). */
internal class NoteLinkSpan(val href: String, private val onLink: (String, View) -> Unit) : ClickableSpan() {
    override fun onClick(widget: View) = onLink(href, widget)
}

/**
 * A tap on a link in selectable note text, taken before the text view's own handling. LinkMovementMethod alone opens
 * only every other tap there: after the first, the view is focused with a cursor, and the next tap selects the link
 * without a click (seen on API 36). Here a press that starts on a [NoteLinkSpan] is the link's: released on the same
 * link, within the touch slop and before a long press, it clicks; it never starts a selection. Any other touch goes
 * to the text view as before. LinkMovementMethod stays for the keyboard, and TalkBack clicks the span itself.
 */
internal class NoteLinkTouch : View.OnTouchListener {
    private var pressed: NoteLinkSpan? = null
    private var moved = false
    private var downX = 0f
    private var downY = 0f

    override fun onTouch(view: View, event: MotionEvent): Boolean {
        val text = view as? TextView ?: return false
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                pressed = linkAt(text, event.x, event.y)
                moved = false
                downX = event.x
                downY = event.y
                return pressed != null
            }
            MotionEvent.ACTION_MOVE -> {
                if (pressed == null) return false
                // Moved off: the press opens nothing, and the rest of it stays here until it ends.
                val slop = ViewConfiguration.get(view.context).scaledTouchSlop
                if (Math.abs(event.x - downX) > slop || Math.abs(event.y - downY) > slop) moved = true
                return true
            }
            MotionEvent.ACTION_UP -> {
                val link = pressed ?: return false
                pressed = null
                val tap = event.eventTime - event.downTime < ViewConfiguration.getLongPressTimeout()
                if (tap && !moved && linkAt(text, event.x, event.y) === link) {
                    // The view's own click as well, as the text view's touch handling gave one: its accessibility event.
                    view.performClick()
                    link.onClick(view)
                }
                return true
            }
            MotionEvent.ACTION_CANCEL -> {
                val had = pressed != null
                pressed = null
                return had
            }
        }
        return false
    }

    /** The link under the point, in view coordinates, or null; only over a line's text, not past its end. */
    private fun linkAt(view: TextView, x: Float, y: Float): NoteLinkSpan? {
        val spanned = view.text as? android.text.Spanned ?: return null
        val layout = view.layout ?: return null
        val localX = x - view.totalPaddingLeft + view.scrollX
        val localY = y - view.totalPaddingTop + view.scrollY
        if (localY < 0 || localY > layout.height) return null
        val line = layout.getLineForVertical(localY.toInt())
        if (localX < layout.getLineLeft(line) || localX > layout.getLineRight(line)) return null
        val offset = layout.getOffsetForHorizontal(line, localX)
        return spanned.getSpans(offset, offset, NoteLinkSpan::class.java).firstOrNull()
    }
}

/**
 * One row of the reading view around its content view: the row's nesting drawn in the start padding, one slot per
 * level (a quote's bar, a list item's bullet or checkbox on the row the item starts on), so the content lines up by
 * level. An ordered item's place on the row its number starts is left to the text, so the number stands there. Bullets and checkboxes are drawn, not text: they are not read out, and a task row's state is its text
 * view's state description instead. At most [MAX_LEVELS] levels are drawn; deeper rows show their innermost slot in
 * the last place.
 */
@SuppressLint("ViewConstructor")
internal class NoteMarkdownRowView(context: Context, val content: View) : FrameLayout(context) {
    private var slots: List<Slot> = emptyList()
    private val paint = Paint(Paint.ANTI_ALIAS_FLAG)
    private val path = Path()
    private val rect = RectF()
    private val bodySize = TextPaint().apply {
        textSize = TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, 16f, resources.displayMetrics)
        context.withStyledAttributes(com.google.android.material.R.style.TextAppearance_Material3_BodyLarge, intArrayOf(android.R.attr.textSize)) {
            textSize = getDimension(0, textSize)
        }
    }.textSize
    /** One level's width: one and a half body lines, kept between 16 and 32 dp so deep lists still leave room for text. */
    val step = (bodySize * 1.5f).coerceIn(NoteMarkdownAdapter.dp(context, 16).toFloat(), NoteMarkdownAdapter.dp(context, 32).toFloat())

    init {
        setWillNotDraw(false)
        layoutParams = RecyclerView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        addView(content, (content.layoutParams as? LayoutParams) ?: LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
    }

    fun bind(row: Row) {
        slots = if (row.slots.size <= MAX_LEVELS) row.slots else row.slots.take(MAX_LEVELS - 1) + row.slots.last()
        val bottom = NoteMarkdownAdapter.dp(context, if (row.tight) 2 else 8)
        val top = NoteMarkdownAdapter.dp(context, if (row.kind == Kind.HEADING) 12 else 0)
        // A row's text starts in a NUMBER place: the number stands there.
        val places = if (slots.lastOrNull() == Slot.NUMBER) slots.size - 1 else slots.size
        setPaddingRelative((places * step).toInt(), top, 0, bottom)
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        super.onDraw(canvas)
        if (slots.isEmpty()) return
        val rtl = layoutDirection == View.LAYOUT_DIRECTION_RTL
        val centerY = firstLineCenter()
        var listLevel = 0
        slots.forEachIndexed { index, slot ->
            val start = if (rtl) width - (index + 1) * step else index * step
            val middle = start + step / 2
            when (slot) {
                Slot.QUOTE -> {
                    paint.style = Paint.Style.FILL
                    paint.color = ContextCompat.getColor(context, R.color.semantic_outline_variant)
                    val bar = NoteMarkdownAdapter.dp(context, 3).toFloat()
                    canvas.drawRect(middle - bar / 2, 0f, middle + bar / 2, height.toFloat(), paint)
                }
                Slot.BULLET -> {
                    paint.color = ContextCompat.getColor(context, R.color.semantic_on_surface)
                    val radius = bodySize * 0.16f
                    when (listLevel % 3) {
                        0 -> { paint.style = Paint.Style.FILL; canvas.drawCircle(middle, centerY, radius, paint) }
                        1 -> {
                            paint.style = Paint.Style.STROKE
                            paint.strokeWidth = radius / 2
                            canvas.drawCircle(middle, centerY, radius, paint)
                        }
                        else -> { paint.style = Paint.Style.FILL; canvas.drawRect(middle - radius, centerY - radius, middle + radius, centerY + radius, paint) }
                    }
                }
                Slot.CHECKED, Slot.UNCHECKED -> {
                    val half = bodySize * 0.4f
                    rect.set(middle - half, centerY - half, middle + half, centerY + half)
                    val corner = half / 4
                    if (slot == Slot.CHECKED) {
                        paint.style = Paint.Style.FILL
                        paint.color = ContextCompat.getColor(context, R.color.semantic_action_text)
                        canvas.drawRoundRect(rect, corner, corner, paint)
                        paint.style = Paint.Style.STROKE
                        paint.strokeWidth = half / 3.5f
                        paint.strokeCap = Paint.Cap.ROUND
                        paint.color = ContextCompat.getColor(context, R.color.semantic_on_primary)
                        path.reset()
                        path.moveTo(middle - half * 0.55f, centerY)
                        path.lineTo(middle - half * 0.15f, centerY + half * 0.4f)
                        path.lineTo(middle + half * 0.6f, centerY - half * 0.45f)
                        canvas.drawPath(path, paint)
                    } else {
                        paint.style = Paint.Style.STROKE
                        paint.strokeWidth = half / 4
                        paint.color = ContextCompat.getColor(context, R.color.semantic_on_surface_variant)
                        canvas.drawRoundRect(rect, corner, corner, paint)
                    }
                }
                Slot.BLANK, Slot.NUMBER -> Unit
            }
            if (slot != Slot.QUOTE) listLevel += 1
        }
    }

    /** The vertical middle of the content's first line, where a bullet or checkbox goes. */
    private fun firstLineCenter(): Float {
        val text = content as? TextView
        val layout = text?.layout
        if (text != null && layout != null && layout.lineCount > 0) {
            return content.top + text.paddingTop + (layout.getLineTop(0) + layout.getLineBottom(0)) / 2f
        }
        return content.top + bodySize * 0.9f
    }

    companion object {
        const val MAX_LEVELS = 6
    }
}
