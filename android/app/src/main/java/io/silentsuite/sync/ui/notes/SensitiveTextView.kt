package io.silentsuite.sync.ui.notes

import android.content.Context
import android.text.Selection
import android.text.Spannable
import android.util.AttributeSet
import android.view.textclassifier.TextClassifier
import androidx.appcompat.widget.AppCompatTextView
import io.silentsuite.sync.R

/**
 * Selectable note text in the reading view and the viewer. Its own Copy goes through [SensitiveClip], as the
 * editor's fields do ([SensitiveEditText]), so rendered note text never reaches the clipboard without the sensitive
 * mark. It has no text classifier: selected text is not offered to the system's classifier, and no smart action
 * (Open for an address, Call for a number) can open what the note does not show as a link. Every other action is the
 * platform's.
 */
internal class SensitiveTextView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = android.R.attr.textViewStyle,
) : AppCompatTextView(context, attrs, defStyleAttr) {

    init {
        setTextClassifier(TextClassifier.NO_OP)
    }

    override fun onTextContextMenuItem(id: Int): Boolean {
        if (id != android.R.id.copy) return super.onTextContextMenuItem(id)
        val text = text ?: return true
        val start = minOf(selectionStart, selectionEnd).coerceAtLeast(0)
        val end = maxOf(selectionStart, selectionEnd).coerceAtLeast(0)
        if (start == end) return true
        val copied = SensitiveClip.copy(context, context.getString(R.string.notes_held_clip_label), text.subSequence(start, end).toString())
        if (!copied) return true
        // As the platform's Copy does, the selection ends, which closes its toolbar.
        if (text is Spannable) Selection.setSelection(text, end)
        return true
    }
}
