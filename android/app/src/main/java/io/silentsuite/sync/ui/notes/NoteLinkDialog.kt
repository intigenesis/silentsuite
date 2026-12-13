package io.silentsuite.sync.ui.notes

import android.app.Dialog
import android.content.DialogInterface
import android.os.Bundle
import android.view.View
import android.widget.TextView
import androidx.fragment.app.DialogFragment
import androidx.lifecycle.ViewModelProvider
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.R

/**
 * The question before a link in a note opens: the full address, left to right, and for a web address the site it
 * goes to on a line of its own, with Open and Cancel, so the real target shows before anything leaves the device and
 * a stray tap sends nothing. An address such as `https://bank.example@evil.example` names its site, evil.example,
 * there, and a host with a look-alike letter shows it escaped, as the address does ([NoteLinks.site]). The address is read from the note screen's [NoteReadingState], never from arguments or saved state; a
 * question the platform restores in a new process finds none there and closes without asking.
 */
class NoteLinkDialog : DialogFragment() {
    private val state: NoteReadingState? get() = parentFragment?.let { ViewModelProvider(it)[NoteReadingState::class.java] }

    /** The address shown, for runtime tests. */
    internal val shownLink: String? get() = state?.pendingLink

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (state?.pendingLink == null) {
            showsDialog = false
            dismissAllowingStateLoss()
        }
    }

    override fun onCreateDialog(savedInstanceState: Bundle?): Dialog {
        val link = state?.pendingLink.orEmpty()
        val view = requireActivity().layoutInflater.inflate(R.layout.dialog_note_link, null)
        view.findViewById<TextView>(R.id.note_link_address).text = link
        val host = NoteLinks.site(link)
        view.findViewById<TextView>(R.id.note_link_host).apply {
            text = host?.let { getString(R.string.notes_link_host, NoteLinks.siteShown(it)) }
            visibility = if (host == null) View.GONE else View.VISIBLE
        }
        return MaterialAlertDialogBuilder(requireContext())
            .setTitle(R.string.notes_link_title)
            .setView(view)
            .setPositiveButton(R.string.notes_link_open) { _, _ -> answer(open = true) }
            .setNegativeButton(android.R.string.cancel) { _, _ -> answer(open = false) }
            .create()
    }

    override fun onCancel(dialog: DialogInterface) {
        answer(open = false)
        super.onCancel(dialog)
    }

    private fun answer(open: Boolean) {
        val state = state ?: return
        val link = state.pendingLink ?: return
        state.pendingLink = null
        state.linkBody = null
        val screen = parentFragment as? NoteViewFragment
        val opened = open && screen?.openLink(link) == true
        screen?.linkQuestionAnswered(opened, link)
    }

    companion object {
        const val TAG = "notes.link"
    }
}
