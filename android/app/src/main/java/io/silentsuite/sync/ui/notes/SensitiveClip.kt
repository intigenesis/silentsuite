package io.silentsuite.sync.ui.notes

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.PersistableBundle
import android.widget.Toast
import io.silentsuite.sync.R

/**
 * The one way Notes text reaches the clipboard: the clip is marked sensitive (design 3.5), so Android 13 and
 * later show no preview of it in the copy notice, and keyboards that honor the flag do not offer it as a
 * suggestion. Earlier versions ignore the extra.
 */
internal object SensitiveClip {
    /**
     * The most characters tried. A clip crosses Binder, whose buffer is about 1 MB, so a longer text can never be
     * taken, and joining one to its title first could run out of memory.
     */
    const val MAX_CHARS = 1_000_000

    /** Runtime-test seam: takes the clip in place of the clipboard. Production leaves this null. */
    @Volatile internal var clipboardOverride: ((ClipData) -> Unit)? = null

    fun clipOf(label: CharSequence, text: CharSequence): ClipData = ClipData.newPlainText(label, text).apply {
        description.extras = PersistableBundle().apply { putBoolean(ClipDescription.EXTRA_IS_SENSITIVE, true) }
    }

    /**
     * Copies [text] and answers true, or says it is too large and answers false: the system refuses a clip of a few
     * hundred thousand characters and more by throwing, which would end the app.
     */
    fun copy(context: Context, label: CharSequence, text: CharSequence): Boolean {
        if (text.length > MAX_CHARS) return tooLarge(context)
        val clip = clipOf(label, text)
        return try {
            val override = clipboardOverride
            if (override != null) override(clip)
            else checkNotNull(context.getSystemService(ClipboardManager::class.java)).setPrimaryClip(clip)
            true
        } catch (e: RuntimeException) {
            tooLarge(context)
        }
    }

    /** Says that a text was not copied because of its size, and answers false as [copy] then does. */
    fun tooLarge(context: Context): Boolean {
        Toast.makeText(context, R.string.notes_copy_too_large, Toast.LENGTH_LONG).show()
        return false
    }
}
