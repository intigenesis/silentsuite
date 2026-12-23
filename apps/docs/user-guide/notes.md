# How to Manage Your Notes

Your notes are end-to-end encrypted by default. People you share a notebook with in SilentSuite can read its notes. If you use [External sharing](./external-sharing.md) to give an outside app access, the server keeps a readable copy of that notebook.

Notes is an experimental feature and is off by default. You can use it in the web app, including in a phone's browser, and in the Android app. Most of this page describes the web app; [Notes on Android](./apps/android.md#notes-experimental) covers the Android app.

Notes use the [Etebase Markdown notes](https://docs.etebase.com/type-specs/notes) collection type (`etebase.md.note`), so existing EteSync Notes notebooks on the same account appear in SilentSuite without conversion.

## Turn On Notes

1. Open **Settings → Experimental**.
2. Turn on **Enable Notes**. The switch becomes available once your account has finished syncing.
3. Open **Notes** from the navigation.

The setting is remembered for your account in this browser only, so turn it on in each browser where you want Notes. While it is off, the Notes page shows **Notes is experimental** with an **Open Experimental settings** link.

If your account has no notebooks yet, turning on Notes creates one named **Personal Notes**. In German it is named **Persönliche Notizen** and in Italian **Note personali**, following the language the app shows when it is created. A notebook that already exists keeps its name, and you can rename it like any other. No notebook is created when you sign in.

Turning Notes off hides it again. It does not delete notes or stop them from syncing.

## Notebooks

Notes are grouped into notebooks. Each notebook is its own encrypted collection, and you can share one the same way you share a calendar or task list. The sidebar and the notebook pickers list the default notebook first, then the others by name, with numbers in number order (Test2 before Test10).

- In the sidebar, select a notebook's name to list only its notes. The row is marked, and a label above the list names the notebook.
- To list several notebooks at once, Ctrl+click their names (Cmd+click on a Mac), press Ctrl+Enter (Cmd+Enter) on a name, or choose **Add to selection** in a notebook's actions menu. **Remove from selection** takes one out again.
- To list everything again, select **All notebooks** at the top of the sidebar's list, the **X** (**Show all notebooks**) on the label, or the name of the only selected notebook.
- On a phone, the button above the list says what the list shows, such as **All notebooks** or **Household and 2 more**. It opens a list of your shown notebooks where you select one or several, then **Done**. **Show all**, next to **Done**, clears the selection; it is off while nothing is selected.
- While the list mixes notes from several notebooks, each row names its notebook.
- The selection lasts until you leave Notes or reload the page. It is not saved anywhere.
- The sidebar lists your notebooks. To create one, select the **+** button (**Add notebook**) next to the **Notebooks** heading. Select a notebook's color square, or **Hide notebook** and **Show notebook** in its actions menu, to hide or show it. The menu also has **Rename**, **Add to selection** or **Remove from selection**, **Set as default**, **Change color**, and **Delete notebook**. The default notebook is marked with a star. Choose **Set as default** on another notebook to change it.
- A hidden notebook's notes are not listed or searched, and it is not offered for a new note or a move. It also leaves the selection. Selecting its name shows it again.
- When the sidebar is collapsed, the folder button next to **New note** opens it. On a phone, that button opens the notebooks sheet; selecting a name or **All notebooks** there closes it, unless a notebook name is still in a field or being created there.
- Each notebook you can write to also has a **+** button on its row, which creates a note in that notebook (see [Create a Note](#create-a-note)). Read-only notebooks have none.
- A notebook's name and color sync to your other devices. Which notebooks are hidden, and which one is the default, is kept in this browser only: until you log out if you chose "Keep me signed in on this device" or use a self-hosted server, and otherwise only in the current tab.
- A note whose title and details this browser cannot decrypt is left out of the list, and the other notes still load, also when another device changes it later. The list does not say that a note was left out; an export does count it. A notebook that holds such a note cannot be deleted from the web app or the Android app; see [Delete a Notebook](#delete-a-notebook).

### Delete a Notebook

Deleting a notebook removes it and every note in it from your apps. The server keeps them, encrypted; see [What the Server Sees in Notes](./notes-server-sees.md#deleting). The confirmation says how many notes this browser shows in it.

- You cannot delete your last notebook. Create another one first.
- Only an admin of a shared notebook can delete it. For other members, **Delete notebook** is turned off; they can leave the notebook instead: select it in **Settings → Sharing**, then **Leave**. A self-hosted SilentSuite server enforces this only from v0.5.22-beta. An older server also accepts the delete from members who can write to the notebook, for example from an earlier version of the web app, so on such a server, share a notebook read-only with anyone who should not be able to delete it.
- The web app does not delete a notebook while a note in it has changes that are not on the server yet, such as a note marked **Not saved**. It also refuses while this browser cannot confirm that it shows everything in the notebook, for example after a change on another device or for a note just moved there. Nor does it delete a notebook that holds a note this browser cannot read, because a delete cannot be undone and the web app cannot show you that note. In each case a message says why, and nothing is deleted.
- The Android app does not delete a notebook that holds a note it cannot show either; see [Notes on Android](./apps/android.md#notebooks).
- Deleting a notebook needs a connection.
- In the web app, deleting your default notebook or losing access to it clears the default in this browser. Choose **Set as default** on another notebook to replace it.

## Create a Note

1. Open **Notes**.
2. Select **New note**. The new note is titled "Untitled", with the title selected, so you can type a title over it.
3. Write the body in Markdown or plain text.

The note saves automatically (see [Saving](#saving)). Creating a note needs a connection.

With notebooks selected, a new note goes to one of them:

1. The default notebook, if it is selected.
2. Otherwise the notebook of the note you are reading, if it is selected.
3. Otherwise the first selected notebook by name.

With all notebooks listed, or when none of the selected notebooks can take a note, it goes to the default notebook, or, if there is none, to the notebook of the note you are reading, or else to the first notebook by name, in the sidebar's order. Hidden and read-only notebooks are skipped.

If notebooks are selected and a new note goes to another one, that notebook joins the selection, so the note is listed.

To choose the notebook yourself, select the **+** on its row in the sidebar (**New note in** and the notebook's name). On a phone, open the notebooks sheet with the folder button first; it closes once the note is created, unless you are typing a notebook name or confirming a delete in it then.

- A hidden notebook is shown again.
- The default notebook stays as it is. If notebooks are selected and this one is not among them, it joins the selection, so the new note is listed.
- The button is turned off while you are offline, without an active subscription on the hosted service, while notes are still loading and while another note is being created.

**New note** has two parts. The left one creates a note in the notebook the right one names, for example "Personal Notes"; on a phone the right one shows that notebook as its color dot. The name changes when you select notebooks or set another default, and, while there is no default that is shown and can be written to, when you open a note. With **All notebooks** selected, no default and no note open, adding a writable notebook called Apples changes the destination from Trips to Apples because Apples comes first. A long name is cut short there; pointing at it while you are online shows the whole name, and a screen reader reads the whole name. If that notebook is shared, other members can read the new note.

The right part opens a list of the notebooks you can write to (**New note in**), with a **Find a notebook** field. Choose one to create a single note there.

- The default notebook stays as it is. If notebooks are selected and this one is not among them, it joins the selection, so the new note is listed.
- Hidden and read-only notebooks are not listed.
- The right part is not shown when no notebook you can write to is shown, or without an active subscription on the hosted service.
- Both parts are turned off while you are offline, while notes are still loading and while a note is being created. If the connection drops while the list is open, its notebooks are turned off and the list says why.

## Edit a Note

Select a note in the list to open it. The list shows the most recently edited notes first, and each row shows when its note was last edited.

On a phone, an open note takes the whole screen, with these parts:

- **Back, the title, Preview and the note's menu share one bar** at the top, with **Preview** as an eye icon and **Note actions** ("...") at the right. The bar stays there while you scroll the note, also with the on-screen keyboard open, so you can switch to the preview or open the menu from any line. The first row, with the **Notes** heading, the notebooks button and **New note**, is hidden until you go back.
- **New note** sits at the right end of the row with the notebook menu, as a "+" and the button for its notebook, while a note is open. Its name is still **New note** for a screen reader.

The title shows one line, ending in "..." when it is longer. Select it to show the whole title over the rows below it. Select anywhere else, or press Escape, to close it again; typing in it opens it again. This also works for a read-only note and on a computer. A title never contains a line break: Enter, also with Shift, closes it and moves to the start of the text, and a line break you paste becomes a space. Enter that ends an input method composition, as with Japanese on Android, only ends the composition. On a read-only note, and while the preview is shown, Enter only closes the title.

Where the row with the notebook menu sits decides what Tab does after the title:

- **On a computer**, with the list and the note side by side, the row with the notebook menu, **Move** (when you have chosen another notebook), the save state, **Preview** and **Note actions** ("...") is above the title. Tab from the title goes to the text. In between it stops at any buttons that follow the title, such as those of each linked contact the note has or of a notice about an unsaved edit.
- **On a phone**, or in a window too narrow for the list and the note side by side, the bar holds the title, **Preview** and **Note actions** ("..."), and the row with the notebook menu is under it. Tab from the title goes to **Preview**.

The editor highlights Markdown as you type and continues lists and quotes when you press Enter. Tab and Shift+Tab indent and outdent the current line or the selected lines. The undo history survives switching to the preview and back. It starts again when the editor takes in a newer version of the note's text saved somewhere else, so undo cannot bring back the text that version replaced. Press Ctrl+F (Cmd+F on macOS) to find or replace text inside the note.

In a window about 768 pixels wide or wider, the editor and the preview keep a line of text to about 73 characters and align it to the left, so a wide window does not stretch lines across the screen. Phone layouts keep the full width.

Ctrl+B and Ctrl+I (Cmd+B and Cmd+I on macOS) put `**` or `*` around the selected text to make it bold or italic. With nothing selected, they insert the pair and place the cursor between them. Press the same key again to take the markup off: from the selected text, from the bold or italic text the cursor is in, or from an empty pair at the cursor. Ctrl+K (Cmd+K on macOS) turns the selected text into a link, `[text](url)`, and selects `url` so you can type the address over it. Square brackets in the text, outside code and images, get a backslash so the link stays intact. If the selected text is a web address starting with `http://` or `https://`, or a `mailto:` link, it becomes the link's address instead, and the cursor goes between the brackets for the link text. With nothing selected, Ctrl+K inserts `[](url)` with the cursor between the brackets. Spaces at either end of the selection, list, task, quote and heading markers at the start of the line, and a heading's closing `#` marks stay outside the markup. In a table, the markup stays inside one cell, so the `|` between cells stays outside. These keys change nothing when the selected text spans more than one line or more than one table cell, on the row of dashes under a table's header or outside a row's outer `|`, on a heading with no text, a heading underline or a code fence line, or where a backslash would escape the markup and make it show as plain characters. Ctrl+Z (Cmd+Z on macOS) undoes. Ctrl+Shift+Z and Ctrl+Y both redo, also with Caps Lock on; on macOS, Cmd+Shift+Z redoes.

Because Tab indents, moving keyboard focus out of the editor takes an extra step: press Escape and then Tab within two seconds, or press Ctrl+M (Shift+Alt+M on macOS) to make Tab move focus until you press it again.

The editor stores your text as you typed it and does not reformat it. The one exception is pasting an address that starts with `http://`, `https://`, `www.`, `mailto:` or `xmpp:` while plain text is selected: the selection becomes a Markdown link to that address, and a `www.` address gets `https://` in front.

Images and other files cannot be added to a note yet. In these cases the note does not change, any text you had selected stays, and a notice under the editor says so:

- You paste an image or a file, or content copied only as HTML.
- You drop an image, or a file that is not text.
- You drop text files together with an image or a file that is not text.

Text files dropped on their own go in where you drop them. When you paste an image or a file that comes with text, such as its name or web address, the text goes in, as with any paste of text. Dragging an image from a web page works the same way in browsers that send its address as text, such as Firefox.

Browser spellcheck and writing suggestions are turned off in the title and the body, and autocorrect is turned off in the body, because those features can send your text to third-party services. Spellcheck and writing suggestions are also turned off in the fields where you name a new notebook or rename one, in the note's find and replace fields, in **Search notes**, and in the **Search contacts** field you use to link contacts to a note. For the same reason, the note list, the title, the body, and the preview ask the browser not to translate them. So do the notebook name on **New note**, the label or phone button that names the selected notebooks, and the lists those buttons open, whose **Find a notebook** field also has spellcheck, writing suggestions and autocorrect turned off. Notebook names in the sidebar and the notebook menu are not marked this way.

Notes in a read-only notebook open read-only and have no **Delete note** item in the note's menu. If a notebook becomes read-only for you while you edit, see [When You Can No Longer Edit a Notebook](#when-you-can-no-longer-edit-a-notebook). On the hosted service, notes also open read-only, and **New note** and the **+** on each notebook row are turned off, while your account has no active subscription.

A read-only note in the web app says why in one line above its text:

- **Shared with you · Read-only**: the notebook is shared with you and its owner made it read-only for you.
- **Your account is currently read-only.**: the hosted service has no active subscription for your account, or the desktop app's session is read-only.
- **Free · Read-only.**: on the hosted Free plan, the note's notebook is paused, or the note is not one of the up to 10 notes Free edits. The line links to **Settings**, where you choose which ones you use.

A notebook shared with you that is read-only shows the first line even while your account is read-only. The line is a plain state, not a warning, and it has no buttons. While the web app has no sure reason, for example while your notes are still loading, it shows no line. When it keeps text it could not save in a notebook that became read-only, the notice described in [When You Can No Longer Edit a Notebook](#when-you-can-no-longer-edit-a-notebook) gives the reason and the line is not shown.

## Move a Note

In the web app, the notebook menu in the row above the title on a computer, and under the title on a phone, shows which notebook the note is in. Choose another notebook there, then select **Move** to move the note. Choosing a notebook alone moves nothing, so you can go through the menu with the arrow keys first; Escape puts the menu back to the note's notebook. The menu lists the notebooks you can write to that are not hidden, and it is turned off for a read-only note or when there is no other such notebook. The note keeps its text and its last-edited time. Moving needs a connection.

The web app does not move a note while this browser tab has not saved its latest text: while the last save of a note you just switched away from is still running, or while the tab keeps the note's text after a save that was refused or failed (see [Text That Was Not Saved](#text-that-was-not-saved)). A message says so, and nothing is moved. Move it again once it is saved, or save the text with **Save as a copy** first. Text that another tab keeps, or an offline edit listed in the banner, does not stop a move. That text stays in this browser and stays listed in the banner. Kept text, and an offline edit not sent because the note changed or was deleted somewhere else, come back after a reload on the note in its original notebook, not on the moved note.

In the Android app, open the note, open the menu in the top bar, and choose **Move to notebook**. A move there works offline and is sent at the next sync. [Notes on Android](./apps/android.md#move-a-note) says what happens when something gets in the way, such as a change on another device.

A note cannot change notebooks on the server, so a move creates the note again in the other notebook and then deletes the original. Other devices see the note appear in the new notebook and leave the old one, and its revision history starts over.

In the web app, if the server cannot confirm the original's delete, for example because it answered with a server error, the original may already be gone. The web app keeps the new note and sends the original's delete again, which deletes the original only if it has not changed since you moved it and the new note is still there. If you delete the new note before that, or another device deletes it or its notebook, the original stays in its old notebook. If it cannot queue that delete in this browser, after a server error or a dropped connection, a message says the move was not confirmed and the note may be in both notebooks. The message stays until you close it. Check after the next sync before you move it again.

## Saving

Changes save automatically 1.5 seconds after you stop typing, when you switch to another note or leave Notes, and when the browser tab is hidden, for example when you switch tabs. Each save is encrypted on your device before it is sent.

A label in the row with the notebook menu (above the title on a computer, under it on a phone) shows **Unsaved changes**, **Saving…**, **Saved**, **Saved on this device** (or **Not synced yet**) for an edit waiting to sync (see [Offline](#offline)), or **Not saved**, and **Saved as a copy** on a note that **Save as a copy** just made. **Not saved** means the last save failed, for example while offline without local storage, or was refused because the note changed somewhere else (see [When a Note Changes in Two Places](#when-a-note-changes-in-two-places)) or its notebook was deleted somewhere else (see [When a Notebook Is Deleted Somewhere Else](#when-a-notebook-is-deleted-somewhere-else)), or you can no longer edit its notebook (see [When You Can No Longer Edit a Notebook](#when-you-can-no-longer-edit-a-notebook)). When this browser's storage cannot take a save, for example because the disk is full, the save failed: the editor shows **Not saved** without saying the note changed.

### Text That Was Not Saved

Text that was not saved stays in this browser when you switch notes or leave Notes, and comes back when you open the note again. Text whose save was refused or failed is also kept, encrypted, in this browser's offline storage for your account, so it comes back after you reload the tab. It also comes back after you close the tab if you chose "Keep me signed in on this device" or use a self-hosted server. On the hosted service with that setting off (the default), opening SilentSuite in a new tab while you are online and no other tab is signed in to the same account signs you out and deletes the text. While such text is kept to send, the browser asks before you close or reload the tab (see [Offline](#offline)). A tab the browser restores, or a duplicated tab, can keep the sign-in and the text (see [What a Signed-In Browser Keeps](./encryption-explained.md#what-a-signed-in-browser-keeps)). If the save was refused, you’ll see **Save as a copy**, and the editor does not send that text again on its own, also when you switch notes, leave Notes or the tab is hidden: it saves it once you edit it, and text refused because you can no longer edit its notebook also once write access is back (see [When You Can No Longer Edit a Notebook](#when-you-can-no-longer-edit-a-notebook)). If the save failed, SilentSuite tries again when you reopen the note. If you also tried to save a copy and the server didn’t confirm it, the copy may already exist. A copy the server refused counts the same once this browser has kept it to send, since this browser can still send it. In either case, the editor does not send the text to the note on its own: it waits for you to edit the text or retry the copy. A copy that could not be sent at all, for example while offline, does not hold the text back. Reopened this way, the text counts as unsaved until it is saved or copied.

When two SilentSuite tabs in this browser each have text for the same note that was not saved, this browser keeps the text of one tab only. The other tab keeps its text in that tab: closing or reloading it asks first in browsers that show that question (Safari on iPhone and iPad does not), **Log out** counts the note once, and **Save as a copy** still works there. A tab whose kept text another tab replaced this way does not send its own text on its own: it saves it once you edit it there.

In a browser without BroadcastChannel, such as Safari before 15.4, a tab learns only when you return to it that another tab stored its own text in place of that tab's, or discarded it. If you close the tab without returning to it, it does not ask.

The key that encrypts this text is stored with it in this browser's profile, so while you are signed in, anyone who can use this browser profile, or who has a copy of its files, can read it. Logging out deletes it.

When your session ends without **Log out**, the browser deletes this key too, once the app notices, which can be the next time you open SilentSuite in this browser. Before that, the app keeps the text under your account's own key when it can (see [When Your Session Ends](#when-your-session-ends)).

When it cannot and the sync server no longer accepted the session, you stay signed in, and the text and this key stay, as that section describes.

Text the browser has not stored yet, such as typing in the last moments before the tab closes, is lost when the tab closes or reloads. The page asks the browser to confirm first, but not every browser shows that question. On an iPhone or iPad, a title you type before the new note opens is also lost if the note cannot be created, if the connection drops while it is being created (the note is then added as "Untitled"), or if you close or reload the tab, log out, or your session ends before it opens.

A note whose last save is still running opens read-only until that save ends.

Safari can delete the text this browser keeps, which includes edits waiting to sync:

- **The rule.** Safari deletes a website's stored data after seven days of Safari use without a tap, click or key press on that website. Scrolling does not count.
- **The Home Screen app.** On iPhone and iPad, SilentSuite opened from the Home Screen as a web app is exempt from that rule. See [Safari or the Home Screen app](./apps/web.md#safari-or-the-home-screen-app).
- **The notice.** In Safari, and in other browsers built on Apple's WebKit engine, such as Chrome and Firefox on iPhone, a note marked **Not saved** shows a notice that says so and offers **Save as a copy**.

### Log Out

Logging out deletes this browser's offline storage, and the account key and notebook names the browser keeps while you are signed in ([What a Signed-In Browser Keeps](./encryption-explained.md#what-a-signed-in-browser-keeps) explains where they are kept).

Before deleting anything, the app counts the changes that are only on this device: edits waiting to sync, changes that failed or are held, and note text that was not saved, in the tab you log out from and in any other open SilentSuite tab in this browser. It does this for **Log out** in the menu at the top right, and for **Sign out of this device** in Security settings on a self-hosted server.

Logging out signs out every SilentSuite tab in this browser, so the app asks the other tabs that have note text that was not saved. A tab that does not answer within a second, for example one paused in the browser's developer tools, makes the count fail. Without Web Locks, for example in Safari before 15.4 or on a page opened over plain HTTP (localhost and 127.0.0.1 are fine), only the note text in the tab you log out from is counted.

If there are any, or if they cannot be counted, the app says how many and offers **Sync now**, **Cancel**, and **Log out and delete**, which asks once more before deleting them. The count includes changes still kept from an earlier session end, for any account, which **Log out** deletes too.

**Sync now** saves the note text of the tab you log out from and sends the changes waiting to sync. Another tab saves its own note text, a moment after you stop typing there, and the count after **Sync now** includes only what is still not saved.

### When Your Session Ends

Your session can end without **Log out**: it expires, it is ended on another device (changing your password does that), or the server no longer accepts it. The app then signs you out in this browser.

Before it deletes your account's data from the browser, the tab that notices keeps the changes that are only on this device: edits waiting to sync, changes that failed or are held, and note text not yet saved in that tab.

It encrypts them with your account's own encryption key, together with this browser's copy of each item a change needs to be sent, an item waiting to be deleted included.

The browser then deletes its copy of that key with the rest, so once every tab signed in to that account has signed out (a closed tab the browser can restore has not), nothing left in this browser can decrypt them until you sign in again as the same account. None of this is sent to the server.

- The exception: if the browser could not read its saved session as the session ended, or could not delete it when only that tab signed out, it leaves that session in place, and with it the key to those changes, until a later session end or Log out in this browser deletes it.
  - If it cannot delete that session while clearing the rest, it deletes this account's kept changes, and any the session could open, instead, and the sign-in page says so.

If the browser cannot keep them, for example because its storage is full or it does not support Web Locks (Safari before 15.4), those it could not keep are deleted with the rest, and the sign-in page says so. When the sync server no longer accepted the session, nothing is deleted (see the end of this section).

Note text not yet saved is the exception. When the sync server no longer accepts the session and the browser cannot store that text, you stay signed in, with the text in its editor, and a message asks you to copy it before you log out; until then, each save shows an error.

When the session ends for another reason, that text is not kept: the sign-in page says so, and does not count it.

A second tab of the same account that is still signed in after another tab ended the session still stores its note text, as any signed-in tab does.

- If that end deleted the key the text is encrypted with, the second tab stores its own copy of that key again.
  - If you close the second tab before its own session ends, the sign-in page counts that text beside the kept changes, and says that it is encrypted with a key this browser keeps, not with your account's key. **Delete now** deletes it with them, as does another account opening in this browser, and it is deleted 30 days after it was first stored, as described below.
  - Until then, anyone who can use this browser profile, or who has a copy of its files, can read that text.
  - The key, and the copy of the account's data the second tab stored with it, stay after that text is deleted, as for any tab signed in here: signing in again as the same account uses them, and another account's sign-in or **Log out** deletes them.
- That end also recorded that the session ended, so this browser stores no other change for the account until you sign in again. That record stays while such text is left.
- When the second tab's own session ends, its text is kept with the rest. If the browser cannot store the text, the second tab does as described above.
  - If that end signs out in that tab only, because it cannot confirm that this browser's saved session and local data are still that tab's account's, the key and the copy of the account's data stay. This browser can then still read that copy until another account opens in this browser or you log out; signing in again as the same account uses them.
- If that end had already kept earlier text of the same note, both texts come back when you sign in again, each listed at the top of the page.
- An end that could not record that the session ended, because it could not hold the queue (in a browser without Web Locks, for example), still deletes the key. The second tab then cannot store that text, and does as described above when the browser cannot store it.

The sign-in page then says how many changes are kept and until when they can be sent, and offers **Delete now**.

- **Signing in to the same account** puts them back with the changes waiting to sync, and they are sent from there. Kept note text whose save failed is sent once you open that note in this browser; text the server refused comes back with **Save as a copy**. If the browser cannot check its local data for that account then, they wait for a later start.
  - If you changed an item again in this browser since its changes were kept, that newer change replaces a kept deletion, move, or edit of a calendar event or task, which is never sent.
  - Until that newer change is sent or you discard it, the kept one it replaces stays kept. It is deleted at the next start after that.
  - A kept note edit or contact change is put back and sent before the newer change.
  - A kept new item is put back with the edits made to it since. If it was deleted since, neither is sent.
  - A kept change this browser cannot decrypt stays listed at the top of the page, and is never sent, until you discard it or it expires.
  - Before it puts back an edit, move or deletion of an item the page had loaded, the app asks the server for that item's current version.
  - If that version differs from the version the page last read from the server, or the item was deleted, the change stays listed at the top of the page and is never sent, so it does not replace that newer version, until you discard it or it expires.
  - A change saved after that check, in another tab or on another device, can still be lost to a kept edit, move or deletion of a calendar event or task that carries no version. The kept change is sent when this browser syncs, which can be much later if it goes offline or its sync keeps failing.
  - An edit that carries the version it was made on, as contact and note edits do, is not asked about: it is checked against that version when it syncs.
  - If the server cannot be asked, or does not answer within 10 seconds (one limit for all of these changes), the change waits for a later start.
  - Until those answers arrive, the sign-in holds this browser's offline queue. A save in another tab that has to wait for that queue shows an error after 10 seconds and is not saved; save it again.
  - While a change waits or stays listed, the other kept changes of its item stay kept with it.
  - A change to an item the page had not loaded when the session ended is put back without this check.
- **Signing in to another account**, or signing up, deletes them when that account opens in this browser, as does reloading a tab still signed in to another account. A sign-up left unfinished keeps them.
- **A failed sign-in** keeps them.
- **Delete now** deletes the changes it counted, after one confirmation, then says they were deleted. **Log out** deletes them too.
  - Note text still open in another tab stays only in that tab, as [Text That Was Not Saved](#text-that-was-not-saved) describes, until that tab's own session ends, which keeps it again. The same is true when another account opening in this browser deletes the kept changes. In a browser without BroadcastChannel, that tab learns this only when you return to it.
  - Changes kept after it counted, for example when a session ends in another tab, stay kept, and the notice then shows them.
  - If a sign-in in another tab put them back first, to be sent, nothing is deleted, and the page says so.
- They are deleted **30 days** after the session ended, the next time SilentSuite opens in this browser. Safari can delete them sooner: it deletes a website's storage after seven days of Safari use without a tap, click or key press on that website, unless on iPhone or iPad the website runs from the Home Screen.
  - Note text a second tab stored after the session ended is deleted 30 days after that tab first stored it instead, even if the tab replaced it with newer text since: the next time SilentSuite opens in this browser after that, or when you sign in again as the same account after that, whichever comes first. If the browser cannot delete it at that sign-in, it stays, as if you had signed in before then.
  - If you sign in again as the same account before then, that text is not deleted after 30 days. Held text stays in the banner with **Retry** and **Discard**, as described in [When a Note Changes in Two Places](#when-a-note-changes-in-two-places), and text you already retried in that tab is sent with the account's other waiting edits.

A note save refused because the session ended takes you to the sign-in page, which says what was kept, unless the browser could not store the note's text or keep the changes, as described in this section.

On the hosted service with "Keep me signed in on this device" off, closing the last SilentSuite tab ends the session on purpose. The next tab has no key to keep the changes with, so it deletes them, as [Text That Was Not Saved](#text-that-was-not-saved) describes. While changes wait, the browser asks before you close or reload the tab (see [Offline](#offline)).

When the sync server no longer accepts the session, the page keeps the changes before it signs you out. While it does, notes are read-only and a save in any tab shows an error.

If the browser could not keep every change, you stay signed in, with every change still in this browser, this browser's key for them included, and a message says they could not be kept for your next sign-in. Each save then shows an error.

Any it kept before it stopped are handled like other kept changes, as described above. **Log out** counts them and deletes them after its confirmation. If the session later ends another way, the app tries again to keep them.

If you signed in again in another tab since, a tab still using the refused session does one of these:

- **Same account**, and this browser keeps you signed in (on a self-hosted server, or with "Keep me signed in on this device" on): that tab keeps nothing and stays signed in, and each save in it shows an error. Your new session and its changes stay as they are.
- **Same account**, with "Keep me signed in on this device" off: that tab cannot see your new session. It keeps the changes and signs out as described above, those made in your new tab included.
  - Its sign-out also ends the session your new tab uses, which the two tabs share. Saves there show an error; sign in again, and those changes come back.
- **Another account**: that tab signs out, in that tab only, and the other account's session and changes stay as they are. Changes it had already kept stay kept for your next sign-in, unless another account opens in this browser first, in a new tab, a sign-in or a reload, which deletes them.
  - Note text only in its open editor is not kept, and the sign-in page says so.

If the browser cannot read which account its local data belongs to, the tab signs out, in that tab only, and keeps its changes for your next sign-in, unless another account opens in this browser first. It deletes its own saved session, but leaves in place this browser's local copy of your calendar, contacts, tasks and notes, and any other account's changes.

## When a Note Changes in Two Places

If the same note changes in two places, SilentSuite does not overwrite either version.

In the web app, a save that conflicts is refused. The editor shows **Not saved**, keeps your text, and says why: the note changed somewhere else after you started editing, or this browser could not confirm that it did not. Two buttons let you decide what to do:

- **Save as a copy** saves your text as a new note in the same notebook, with a title that ends in "(conflicted copy)", and opens it. The other version stays as it is. If that notebook was deleted somewhere else, the copy goes to another notebook you choose (see [When a Notebook Is Deleted Somewhere Else](#when-a-notebook-is-deleted-somewhere-else)).
- **Show newer version** shows the other version, read-only, and changes nothing in your text. The note's row in the list then shows that version too.

If **Save as a copy** finds that an earlier version of the copy already reached the server, your newer text goes onto the copy and is kept the same way until it is saved there. If the copy was changed somewhere else before this browser could confirm that your latest text reached it, **Save as a copy** says so and keeps your text, and the next **Save as a copy** makes a new copy.

An edit made offline that conflicts is not sent when you reconnect. It stays in this browser, and a banner says it was not saved to the server because the note changed somewhere else after your edit, with **Retry** and **Discard** buttons. The same banner lists text whose save was refused online. An offline edit refused because you can no longer edit the note's notebook is listed with that reason, and comes back in the note's editor (see [When You Can No Longer Edit a Notebook](#when-you-can-no-longer-edit-a-notebook)). An offline edit not sent because the note changed somewhere else, or because the note or its notebook was deleted on another device, comes back in the note's editor after a reload, as text whose save was refused: open the note and use **Save as a copy**. The same is true of kept text whose **Retry** finds that its note was deleted on another device. When sending the text has already found its note or notebook deleted, and the notebook is no longer available, the banner offers only **Discard** for that text, which comes back after a reload anyway. If this browser cannot read its list of changes waiting to sync, for example because its storage failed, the banner says so and offers **Retry** instead of showing an empty list. If **Retry**, **Discard** or **Dismiss** does not finish while something is still listed, the banner says so, and what it lists is still on this device.

**Discard** deletes that kept text from this browser's list of changes waiting to sync. If that text waited to sync, as an edit made offline does, this browser also stored it in its encrypted copy of your account's data: it stays there until a later save of that note that waits to sync replaces it, or until the browser deletes your account's data, as **Log out** does. The web app does not show or send the text from there. Text whose save was refused stays in any editor that still shows it, in this tab or another SilentSuite tab in this browser: closing that tab asks first in browsers that show that question, and **Log out** counts the note. In a browser without BroadcastChannel, another tab learns that the text is no longer kept only when you return to it, or when it next tries to save that text.

The editor does not send discarded text again on its own, also when you switch notes and back. **Discard** also stops a save of that text that is still being prepared, in this tab or another one: the web app checks the kept text again right before it sends it, and before it keeps it to send later. A **Discard** that does not finish does not stop it. A save whose request is already on its way, or goes out at the same moment as a Discard or a **Save as a copy** in another tab, is not called back. If the browser pauses a tab right after that last check, the request can also go out later, when the tab runs again. Nor does **Discard** stop a **Save as a copy** of that text that is already running: the copy can still be saved to its notebook. One more exception: a tab that was not told of a Discard in another tab (in a browser without BroadcastChannel, after the back/forward cache, or when that tab closed before it told) checks the kept text again before it saves, and if that check fails or cannot open the kept text, for example on a brief storage error, it saves the text to the note's own notebook. A tab that was told of the Discard, also the one where you selected it, saves it the same way when its own read of the kept text failed, also right after it stored that text, for example on two brief storage errors in a row: it does not know that the Discard deleted its text. Where it would save that text while you can edit the notebook, it reads the note from the server instead. If the server already has exactly that text, for example because another tab saved it, the editor shows it as saved. If the note changed on the server since, the editor says so, as for any save. Otherwise it says the text was discarded or replaced, and saves it once you edit it. When this page keeps discarded text in this browser again, as a session end without **Log out** or a **Save as a copy** that fails does, it keeps it as text this browser could not confirm: when it opens again, for example after you sign in again, the editor says it could not confirm that the note is unchanged, the banner says the note changed somewhere else, and the text is saved only once you edit it. Text another tab replaced with newer text stays only in this page, as for two tabs above, until this page stores it again after that tab's text is gone, as a session end does.

The Android app keeps both versions instead: the other version stays, and your text becomes a separate note whose title ends in "(conflicted copy)". See [Notes on Android](./apps/android.md#conflicts-and-unsynced-text).

### When a Notebook Is Deleted Somewhere Else

The server keeps a deleted notebook and would still accept notes saved into it, out of view. So before each save, the web app reads the note's notebook again. If another device deleted it, or this account can no longer read it (for example after you were removed from a shared notebook), the save is refused: the editor shows **Not saved**, keeps your text, and says the notebook is no longer available to this account.

The notebook then leaves the list. The open web app also notices a notebook deleted somewhere else, or one this account can no longer read, at its next check for changes, about every 30 seconds, and removes it as **Sync now** does. Its notes leave the list with it, except a note with text that was not saved, which stays, read-only.

For such a note, the editor has a **Notebook for the copy** menu instead of **Show newer version**. It lists the notebooks you can write to that are not hidden, and none is chosen for you, because the one you pick may be shared with other people. **Save as a copy** is turned off until you choose one, then saves your text there as a new note. It never saves into the deleted notebook. If no other notebook can take the text, add one or show a hidden one first. If an earlier **Save as a copy** of the same text may already have reached a notebook that the menu still offers, for example when its answer was lost, choosing a different notebook copies nothing: the message names the notebook where the earlier copy may be, and choosing that notebook saves your text onto that copy instead of making a second one. When that notebook is not in the menu, for example because you can no longer write to it or it is hidden, the notebook you choose gets a new copy, so the text may then be in both. After a reload, even with the note's own notebook available again, **Save as a copy** of that text copies nothing either: the message names the notebook where the earlier copy may be, and the menu appears, so the text goes there only when you choose that notebook again. If the menu no longer offers that notebook, or it is no longer in your list, **Save as a copy** makes a new copy as if there were no earlier one, so the text may then be in both.

A move into a notebook deleted somewhere else, or no longer available to this account, is not made: the editor says it could not move the note, the note stays where it was, and that notebook leaves the list.

**New note** in a notebook deleted somewhere else, or no longer available to this account, creates nothing: a message says so, and that notebook leaves the list.

Other apps that use the same notes format may overwrite a newer version without warning, so avoid editing the same note in SilentSuite and in another app at the same time.

### When You Can No Longer Edit a Notebook

The owner of a shared notebook can make it read-only for you while you edit one of its notes. The web app then keeps your text:

- **A save** is refused: the web app finds the notebook read-only when it reads it before the save, and sends nothing, or the server refuses the write. The editor shows **Not saved**, keeps your text, and says you can no longer edit the note's notebook. The note turns read-only without waiting for the next check for changes.
- **An offline edit** is refused when you reconnect, and is not sent again. The editor shows it with **Not saved** and the same message, in each tab of this browser that has the note open, and the banner lists it with that reason. In a tab where you typed on other text in that note meanwhile, the editor keeps that typing instead. In a browser without BroadcastChannel, other tabs show the edit when they next load.
- **After a reload**, the note opens read-only with your text, the same message and the same menu.
- **Save as a copy** works as for a deleted notebook: choose a notebook in the **Notebook for the copy** menu, which never offers the read-only one, then select **Save as a copy**. It needs a connection. If notebooks are selected and the copy's notebook is not among them, it joins the selection, so the copy is listed.
- **When the owner gives write access back**, the note's editor saves your text once the list shows the notebook writable again, if the note is open then or when you next open it. **Retry** in the banner sends it too. Either way it is saved only if the note has not changed since you edited it. With the note open in several tabs that hold the same text, the first one to send it saves it, and the others find it saved. The editor does not send your text on its own:
  - When a **Save as a copy** of the text may already have reached the server, or the server refused one that this browser had kept to send (see [Text That Was Not Saved](#text-that-was-not-saved)). It waits for you to edit the text or save it as a copy. A copy that could not be sent at all, for example while offline, does not stop the editor from saving your text. Nor does a copy made in another tab that may have reached the server, once that tab tried a new copy in another notebook because the first one was no longer in its menu, and that new copy failed: this tab then saves your text, so it can be in that first copy and in the note.
  - After **Discard** in the banner, in this tab or another one. The editor keeps the text, says it was discarded or replaced, and saves it once you edit it. The exception is a tab whose read of its kept text failed, as on a brief storage error: it saves the text (see [When a Note Changes in Two Places](#when-a-note-changes-in-two-places)).
  - When another tab of this browser kept newer text for the note since, for example because you typed more there. That tab saves its text; this tab keeps its own and says so. The same is true when a **Save as a copy** in this tab failed before or after you typed there, for example while offline: the newest text is the one that is saved.
- **An edit kept this way by an earlier version of the web app** is listed in the banner with the same reason, but the editor does not show it yet. Select **Retry**: while the notebook is still read-only, the edit then comes back in the editor.
- **Discard** in the banner deletes your edit from this browser's list of changes waiting to sync. The note keeps the text the server has. An edit made offline also stays in this browser's encrypted copy of your account's data until a later save replaces it there or the browser deletes your account's data (see [When a Note Changes in Two Places](#when-a-note-changes-in-two-places)). An editor that still shows the edit keeps it, but does not save it unless you edit it.

## Preview Markdown

Select **Preview** to show the note rendered, and select it again to return to editing. On a narrow screen, such as a phone's, **Preview** shows as an icon only. On a phone with a note open, **Preview** sits in the bar at the top, to the right of the title, and **Note actions** ("...") sits beside it. On a computer, both are in the row with the notebook menu.

The preview sets headings 1 to 6 apart from body text, and it keeps lines to the same width as the editor. A table or a code block wider than that scrolls sideways inside its own box, so it stays within the preview. On the web, Tab reaches scrollable boxes and skips tables and code blocks that fit. The web preview also wraps a word longer than the line, such as a long address, at the edge of the line.

The preview supports standard Markdown, such as headings, lists, links, code blocks, and quotes, plus tables, task lists (`- [ ]` and `- [x]`), and strikethrough (`~~text~~`). Task list checkboxes are read-only in the preview; to check or clear one, change the `[ ]` or `[x]` in the text.

Only links to web addresses (`http://` and `https://`) and to email addresses (`mailto:`) are live, and they open in a new tab. Any other link is shown as its text. A web or email address typed as plain text stays text; put it in angle brackets, as in `<https://example.com>`, to make it a link.

Images are never loaded, so opening a note cannot tell the servers the images come from that you read it. In place of an image, the preview shows "Image not shown", followed by the image's description if it has one. Raw HTML inside a note is shown as text, never run.

Some notes are shown as plain text, with a line saying so, instead of formatted:

- A note that is too complex to format quickly: one nested more than about 100 levels deep (even a single line indented with 202 spaces or 51 tabs can trigger this inside a code block), one whose tables hold more than 10,000 cells in all, or one that takes too long to format or would produce too many formatted parts, such as a very large note. For the cell count, the header row counts, and every row counts as wide as the table's header, so 500 columns and 21 rows is over the limit even when most cells are empty.
- Every note, in a browser that does not allow web workers.

Open **Preview** again to try again. When a note is plain text only because formatting it took too long or would produce too many parts, or because web workers are not allowed, a **Format anyway** button under the line formats that note on the page; the browser tab may stop responding while it does. A note nested too deeply or with too many table cells stays plain text. If **Format anyway** cannot format a note, Preview remembers it (the last such note only) and shows it as plain text without trying again until the note is edited, the page is reloaded, or you sign out.

In the [Android app](./apps/android.md#editing):

- A note you can only read opens formatted. The editor has **Preview** in the top bar; tap **Edit** to go back to the text.
- The link, image and HTML rules are the same as on the web, and so are tables, read-only task lists and strikethrough.
- A link opens only after you tap it and then **Open** in a question that shows its full address. A link whose address is longer than 8,192 characters is shown as text.
- A note nested very deeply is not shown as plain text. Past about 128 list levels or 256 quote levels, the deeper part shows as plain paragraphs.
- A large table shows as text, one line per table row. That is a table with any of these:
  - more than 400 cells
  - more than 10,000 characters, link addresses included
  - a cell of more than 4,000 characters
  - a row with more than 32 links
  - more than 1,000 styled or linked pieces of text in all
- A note whose tables could make more than 100,000 cells shows as plain text, and so does a note that cannot be formatted.
- A note too large to format on your device shows as plain text, with a line above it that says so.

The [Notes Markdown profile](https://github.com/silentsuite-io/silentsuite/blob/main/docs/contributing/notes-markdown.md) gives the exact rules.

## Search

The search box above the list matches note titles and text, within the selected notebooks, or all shown ones when none is selected. It runs on your device over notes that are already decrypted, so nothing about your search or your notes is sent to the server. Hidden notebooks are not searched.

Search ignores case and accents: "cafe" finds "Café", and "strasse" finds "Straße". It also matches "ø", "ł", "đ", "æ" and "œ" to "o", "l", "d", "ae" and "oe".

## Delete a Note

1. Open the note.
2. Select **Note actions** ("..."), then **Delete note…**. The menu is at the right of the bar at the top on a phone and in the row with the notebook menu on a computer.
3. Confirm with **Delete note**.

The deletion syncs to your other devices. If the note changed somewhere else after this browser loaded it, nothing is deleted and the note stays in the list; no message says why, unless text you typed in the note is kept after a save that was refused or failed: then a message says that its latest text is not saved yet.

If you delete a note while the last save of text you typed in it is still running, for example right after you switched to another note, the note stays in the list until that save ends. If that save fails, its text is kept and the note stays listed with it, so you can open it and use **Save as a copy**. The same happens when a note is deleted on another device while such a save runs. A save that could not reach the server is instead kept to send later, and the note leaves the list: once that edit is sent and finds the note deleted, the banner lists it, and it comes back in the note's editor after a reload. Offline, the web app does not delete a note while that save runs or while its text is kept after a save that was refused or failed: a message says so, and nothing is deleted. The same message shows, online too, when you delete a note that is open with such kept text. The server keeps the note's earlier versions, encrypted; see [What the Server Sees in Notes](./notes-server-sees.md#deleting).

In the Android app, open the note, open the menu in the top bar, and choose **Delete note**. See [Notes on Android](./apps/android.md#delete-a-note) for what happens to text that has not synced.

## Linked Contacts

In the web app, you can link a note to one or more contacts. The note then lists those contacts, and each contact's card lists its notes under **Linked notes** (see [Contacts](./contacts.md#linked-notes)).

To link contacts:

1. Open the note.
2. Select **Note actions** ("..."), then **Link contacts…**.
3. Check the contacts to link. **Search contacts** narrows the list. The list shows contacts in address books that are not hidden, except those already linked to the note.
4. Select the button that counts the contacts you checked, such as **Link 2 contacts**.

Linked contacts appear under the title, only when the note has some. Select one to open it in Contacts. To remove a link, select the **X** beside the contact. Linking and removing a link change neither the note nor the contact.

- Links are private to your account. They are kept in a separate encrypted collection that the web app never shares, so people you share a notebook or address book with do not see them. You can also link notes and contacts that others shared with you, including read-only ones.
- Links are in the web app only, while Notes is turned on in this browser. The Android app and the [SilentSuite Bridge](./apps/dav-bridge.md) do not show them.
- Linking and removing a link need a connection. On the hosted service, they also need an active subscription. While either is missing, **Link contacts…** is turned off in the menu and the **X** buttons are hidden.
- On the Free plan, the menu item reads **Link contacts** with a **Premium** tag and goes to **Compare plans**. In the iOS app, which has no plans page, it is turned off and says "Link notes to contacts with Premium." A Free account does not see linked contacts under the title, even for links made during an earlier Premium period; they show again with Premium.
- A note does not show links to contacts in hidden address books.
- If links cannot be loaded, the note shows **Could not load links.** with a **Reload links** button.
- Exports leave links out: the Markdown files and the `.vcf` file do not mention them.

What happens to a note's links:

- **Moving the note in the web app:** the links move with it, right after the move. If the connection drops during the move, or the server answers the original's delete with an error, they stay with the original note while this browser waits to send that delete, and move to the new note once the server has deleted the original, if the new note is still there. When the move was not confirmed and the note may be in both notebooks, they stay with the original note. They also stay if the tab closes, you sign out, or you turn Notes off before this browser has moved them, for example while the connection is down.
- **Moving the note in the Android app:** the links stay with the original note. Once it is gone, linked contacts show **Unavailable note** in its place, with an **X** to remove that link.
- **Deleting the note:** its links stay. Linked contacts show **Unavailable note**, with an **X** to remove that link.
- **Deleting a linked contact:** the note shows **Unavailable contact**, with an **X** to remove that link.
- **Deleting a notebook or address book, or losing access to a shared one:** links to its notes or contacts are no longer shown.

**Unavailable note** and **Unavailable contact** appear only once the web app has checked with the server that the item is gone from a notebook or address book you can still read.

## Offline

Edits made while offline to a note that is already open are encrypted locally and sent when you reconnect, unless the note changed somewhere else in the meantime. Then your edit stays in this browser and is not sent (see [When a Note Changes in Two Places](#when-a-note-changes-in-two-places)). If you can no longer edit the note's notebook by then, the edit is refused when you reconnect, and your text stays in this browser (see [When You Can No Longer Edit a Notebook](#when-you-can-no-longer-edit-a-notebook)). A note you delete while offline leaves the list at once, and the delete is sent when you reconnect. If the note has changes still waiting in this browser, the delete does not happen while you are offline, and no message says why. On the hosted service with "Keep me signed in on this device" off (the default), edits and deletes still waiting when you close the tab can be lost: opening SilentSuite in a new tab while you are online and no other tab is signed in to the same account signs you out and deletes them, as it does text that was not saved (see [Text That Was Not Saved](#text-that-was-not-saved)). So while a change waits to be sent, has failed, or is kept for you to retry or discard, the web app asks before you close or reload the tab. This covers calendar, task and contact changes too. A reload keeps the changes, but a page cannot tell a reload from a close, so both ask, in the browser's own words. No question appears in Safari on iPhone and iPad, in a tab you have not clicked or typed in since it loaded, or when the browser crashes or closes the tab itself.

While an edit waits, the editor says **Saved on this device. Waiting for a connection.**, or **Saved on this device. Waiting to sync.** once you are back online. On the hosted service with "Keep me signed in on this device" off, it says **Not synced yet. Keep this tab open until you are back online.**, or **Not synced yet. Keep this tab open until this syncs.**, and the pending changes banner adds **keep this tab open**. The offline notice asks the same for edits to an open note. When this browser reads the note from the server with your edit in it, the label says **Saved**. The label clears instead when the edit stops waiting another way: this browser held it (for example after a change somewhere else, which the banner explains), it was discarded, or it was sent while the note was closed or from another tab. If this browser held the edit because the server answered each try with an error, or another tab typed more on the waiting edit, the editor then shows the note as this browser last read it from the server; your text stays in the held edit, or in the other tab's edit that includes it. If the note changed somewhere else, the editor keeps your text until this browser reads the newer version. Only the tab you typed in shows this label, and only until it reloads; the pending count at the top of the page still includes the edit.

When the browser is online but the server cannot be reached, for example during a server outage, a save waits the same way and the label says **Saved on this device. Waiting to sync.** (or **Not synced yet. Keep this tab open until this syncs.**). The open tab sends the edit at its next check for changes after the server answers again, about every 30 seconds, or when you choose **Sync now**. It tries this way automatically up to three times. Each try sends all of your account's waiting changes in this browser, in order, and stops at the first one that cannot reach the server. Each new change in Notes that the tab queues or keeps in this browser while the browser is online allows three tries again: a save, new note, delete or move waiting to be sent. The kept text of a save that was refused or failed is held and sends nothing itself, so it allows tries again only while another note edit waits to be sent. So do **Retry** on any held Notes change in the banner and more typing on a held note edit, which adds to it. More typing on a change already waiting or kept, such as a note whose edit already waits, does not, unless it is saved while a try is sending that edit: the newer text then goes with the next try, and three tries are allowed again. The count belongs to that tab, and so does **Sync now** sending the waiting changes: in that tab it sends them, also after the automatic tries, until no change in Notes is left waiting to be sent. A reload sends the waiting changes once, and so does the browser coming back online. If a change in Notes still waits after that, because the server could not be reached or because you saved more typing on it during the send, three tries are allowed again, and **Sync now** sends it too. The same goes for any other send of the waiting changes in a tab that does not count tries yet, such as **Retry** on a calendar change. With [the offline copy](./apps/web.md#keep-an-offline-copy-experimental) (Experimental) on, this can fail when the browser comes back online before the server can be reached: the change can then wait, also after **Sync now**, until you reload the page or the browser comes back online again. If the server answered each try with an error, the edit is kept on this device instead, and the banner offers **Retry** and **Discard**.

The **Saved offline, will sync when connected** message at the bottom of the page is not shown for changes to the note open in the editor, whose label says what happened to them. It still appears for other changes saved offline, such as a deleted note.

In Safari and other WebKit-based browsers, such as Chrome and Firefox on iPhone, the offline banner adds that the browser can delete edits kept on this device after seven days of browsing without using SilentSuite. See [Text That Was Not Saved](#text-that-was-not-saved).

In the web app, creating a note, moving one to another notebook, saving one as a copy, and deleting a notebook need a connection. While you are offline, **New note**, the **+** on each notebook row and the notebook menu in the editor are turned off, and the page says why. They turn on again when the connection returns. In the Android app, a move works offline and is sent at the next sync.

Reloading the web app while offline opens the app ([Offline](./apps/web.md#offline) in the web app guide). It shows your note list only if [the offline copy](./apps/web.md#keep-an-offline-copy-experimental) (Experimental) is on and still within its [time limit](./encryption-explained.md#the-offline-copy-experimental).

With the copy on, after that reload:

- **Reading:** your notes open read-only, and **New note** is turned off. You can type again once the server has answered.
- **Edits that were waiting:** the note shows your text, and the edit is sent when you reconnect, unless the note changed somewhere else in the meantime or you can no longer edit its notebook.

## Sharing

Share a notebook from **Settings → Sharing**: select **+ Share**, enter the other person's username or email address, choose an access level, tick the notebooks to share, and compare fingerprints before the invitations are sent. Select a shared notebook there to change someone's access, remove them, or cancel a pending invitation. An invitation sent to you appears at the top of the page; select **Review** to compare the sender's fingerprint before you accept. An invitation for a kind of collection the app does not use shows only **Decline**. Members see the same notebook, end-to-end encrypted to the public keys you confirm. Before you share or accept, compare security fingerprints with each person over a separate channel, such as in person or on a call. The server supplies usernames and keys, so an unverified fingerprint gives no assurance about who receives access.

Read-only members can read notes but cannot change them. For text a member typed before the change, see [When You Can No Longer Edit a Notebook](#when-you-can-no-longer-edit-a-notebook). Only an admin can delete a shared notebook; a self-hosted SilentSuite server enforces this from v0.5.22-beta (see [Delete a Notebook](#delete-a-notebook)). See also [what happens when you remove a member](./collections.md#removing-a-member).

## Export

In the web app, **Settings → Export** saves notes as Markdown files in a `.zip`, with one folder per notebook and one `.md` file per note. Pick one notebook or **All notebooks**, which includes hidden notebooks. **Export All Data (.zip)** puts the same folders under `silentsuite-notes/`, next to your calendars, tasks, and contacts. Notes are included whenever your account has a notebook, even while Notes is turned off under **Settings → Experimental**. The Android app does not export notebooks yet.

Each file starts with a YAML header (frontmatter) holding the note's `title` and `modified` (when it was last edited), when the note has them, followed by the body exactly as stored. The header keeps the full title, but the file name may not. File names and notebook folder names follow these rules:

- A note whose title is empty, or has nothing left after the rules below, is saved as `Untitled.md`. A notebook folder in the same case is named `Notebook`.
- Characters that file systems refuse, such as `/` and `:`, and look-alikes of `/` and `\` become `_`. Invisible characters are removed.
- Names that Windows reserves, such as `CON`, get a leading `_`.
- Names longer than 60 bytes (60 unaccented letters, or 20 Chinese or Japanese characters) are cut.
- Names that would be the same get a number, such as `Ideas (2).md`.

The export lists your notebooks and notes from the server again, so it needs a connection, and decrypts every note in your browser: no note title, text, or notebook name is sent anywhere. A note that cannot be decrypted is left out, and a message says how many were left out. The message stays until you close it. Changes to notes that are still waiting to sync on that device are not included until they sync. The `.zip` itself is not encrypted, so anyone who gets the file can read your notes. Links to contacts are not exported (see [Linked Contacts](#linked-contacts)).

## Keyboard and Screen Readers

In the web app:

- The note list is one Tab stop. Up Arrow and Down Arrow move between notes, Home and End go to the first and last note, and Enter or Space opens the note that has focus. With NVDA, the arrow keys read the list in browse mode; to move between notes with them, switch to focus mode with NVDA+Space.
- On a narrow screen, where the open note takes the place of the list, opening a note with the keyboard moves focus to its title. **Back** returns focus to that note in the list.
- Tab indents in the editor. To leave it with the keyboard, see [Edit a Note](#edit-a-note); while the editor has focus, a line below it says how (not on an iPhone or iPad while its on-screen keyboard is open and the note is not beside the list, except where the keyboard leaves very little room, as on a small iPhone held sideways). With NVDA, press Escape twice before Tab, or use Ctrl+M: NVDA takes the first Escape.
- To move a note, choose the notebook in the notebook menu, press Tab to reach **Move**, and press Enter. Focus then sits on the notebook menu of the moved note.
- After you delete a note, focus goes to the next note in the list, or to the one before it when the deleted note was last. If you moved focus somewhere else while the delete ran, it stays there.
- After Enter adds a notebook in the sidebar, or Escape closes the new notebook's name field, focus returns to the **Add notebook** button.
- Screen readers announce **Not saved**, **Could not move note** and **Saved as a copy**, and **Saved** or **Saved on this device** (or **Not synced yet**) only when it follows **Not saved** (again with its new reason when the connection returns). **Unsaved changes**, **Saving…** and any other **Saved** or **Saved on this device** are shown but not announced, so typing is not interrupted. Going offline is announced once.
- When a session ends with changes kept on the device, NVDA with Chrome reads the sign-in page's notice about them when it appears. Focus stays in the email field, and Shift+Tab reaches **Delete now**.

## Not Available Yet

Attachments, importing notes, rich-text editing, and notes in the [SilentSuite Bridge](./apps/dav-bridge.md) are not available yet. In the Android app, notes are not part of the export.

## What the Server Can See

Note titles, note text, and notebook names are encrypted, but the server still sees some facts, such as how many notes you have, how often each one was saved, and who is in a shared notebook. [What the Server Sees in Notes](./notes-server-sees.md) lists them.
