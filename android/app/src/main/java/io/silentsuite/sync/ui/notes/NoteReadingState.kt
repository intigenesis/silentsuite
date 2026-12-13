package io.silentsuite.sync.ui.notes

import androidx.lifecycle.ViewModel

/**
 * What the note screen's reading view keeps across a rotation, in memory only: nothing here goes into saved state,
 * so a screen made again in a new process opens editing and asks about no link.
 */
internal class NoteReadingState : ViewModel() {
    /** The editor shows the rendered note in place of its fields. */
    var previewing = false

    /** The editor has switched between its fields and Preview, so both are panes ([NoteViewFragment] show). */
    var switched = false

    /**
     * The address the open link question is about. Note text, so never in arguments or saved state: a question the
     * platform restores in a new process finds none and closes ([NoteLinkDialog]).
     */
    var pendingLink: String? = null

    /**
     * The body the open link question was asked from: a screen made again after a rotation closes the question when
     * the body it shows first is not this one. In memory only, like [pendingLink].
     */
    var linkBody: String? = null
}
