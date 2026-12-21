# What the Server Sees in Notes

Note titles, note text and notebook names are encrypted on your device, and the server has no key to read them. The details below describe encrypted sync. If you use [External sharing](./external-sharing.md), the server also keeps a readable copy of each notebook you share with an outside app.

"The server" is the sync server your account uses: the hosted one, or your own if you self-host. Calendars, task lists, address books and notebooks are all collections. The web app also keeps collections for settings and labels. Once you link a note to a contact, it keeps one for those links too.

[How Encryption Works](./encryption-explained.md#what-the-server-can-see) summarizes what the server knows about all your data. This page gives the details for Notes.

## At a glance

| What | Can the server read it? | Why |
|---|---|---|
| Note titles | No | They are in encrypted metadata. |
| Last-edited times | Not the stored value | It is encrypted, but the server sees when each save arrives. |
| Note text | No | It is encrypted content. |
| Notebook names, colors and descriptions | No | They are in encrypted metadata. |
| Which collections are notebooks | Yes, in practice | The type is an opaque value, a code the server cannot decode, but all your notebooks share it, and the apps ask for the types in a fixed order: the web app asks for notebooks fourth, after calendars, task lists and address books, and Android lists them last in each request, which asks for all four types. Both apps list notebooks even while Notes is turned off. |
| Note and notebook IDs | Yes | Random IDs made on your device, with none of your text. They appear in request addresses. |
| How many notebooks you have, and how many notes each one holds | Yes | Each note is a separate item in its notebook. |
| How often each note changed | Yes | Each save adds a version, and earlier versions are kept. |
| The order of changes | Yes | Each change gets a number from a rising counter. |
| The exact length of each title | Yes | The title is stored with only one byte of padding. See [Sizes](#sizes). |
| The size of note text | Roughly | Short text is padded to steps of 1 KiB, and larger pieces to coarser steps. Text over 16 KiB can be split into pieces at points that do not depend on a key. See [Sizes](#sizes). |
| Which notes and notebooks are deleted | Yes | The deleted mark is not encrypted. Deleting a note adds a deleted version and keeps the earlier ones. See [Deleting](#deleting). |
| Members and invitations | Yes | Usernames, access levels, pending invitations (who invited whom), and who was removed or left. |
| When you use Notes | Partly | See [Timing and logs](#timing-and-logs). |
| Which notes are linked to which contacts | Partly | Each link is encrypted content in a separate collection that only your account can read, but moving a note and checking for deleted items can tie links to a note or contact. See [Links to contacts](#links-to-contacts). |
| How many links you have made, and when each changed | Yes | Each link is an item of its own, and removing a link keeps its item. See [Links to contacts](#links-to-contacts). |
| Your searches | No | The web app searches notes it has already decrypted in your browser. |
| Your exported files | No | The file is made in your browser. The export first lists your notebooks and notes from the server again, so the server sees those requests. |

## IDs and versions

- Note text is stored in pieces, each with a keyed hash as its ID: a fingerprint made with the note's key, which the server does not have. The server cannot test guesses with it, but it sees when a piece matches one in an earlier version, as when a save changes only the title. Piece IDs also name the files the server stores the pieces in.
- The web app saves 1.5 seconds after you stop typing, and at once when you switch notes or hide the tab. Before each save, new note, **Save as a copy** and move, it reads the notebook the note goes into again, so the server sees that request just before the write, and again after a write the server refused. The write into that notebook names the notebook's version as read as a condition, so the server refuses it if the notebook changed in between, as when it was renamed or deleted; the delete of the original that ends a move names no notebook version. After a refusal because the notebook was renamed, the web app sends the same write, with the same note ID, once more against the notebook as read again, so one save can reach the server as up to three writes, and a new note, copy or move as up to two. When the web app finds a notebook deleted, or no longer readable by this account, during one of these writes or at its check for changes about every 30 seconds, it requests the list of your Notes notebooks again. An offline edit sent after you reconnect that the server refuses with 403 is followed by one more read of its notebook. When the read before a save finds the notebook read-only for this account, the save is not sent; that read, or the one after a refused write, then makes the web app request the list of your Notes notebooks again. Text not saved because the notebook was read-only is sent again, after such a read, from each tab of this browser that has its note open, once that tab's notebook list shows the notebook writable again and no copy of the text may already be on the server; the server refuses any of these writes that names a version that has moved on. A tab whose text was discarded in this browser, or replaced there by newer text from another tab, does not send that text again on its own; a save already on its way when that happens is not called back. Where its editor would save the text while that tab's notebook list shows the notebook writable, the tab reads the note instead, to see whether the server already has exactly that text: once for each editor that opens on it, again after the note changes or a read fails, and at each save while the note has changed on the server since that text's base. It reads only the note, not its notebook. Each save that changes a note is a new version, so one writing session can add many. The server sees their order, their timing, and changes in title length and padded text size.
- When a save fails because the server cannot be reached, the open tab sends it again each time the server answers: when its check for changes, about every 30 seconds, succeeds, or when a sync lists that note. Each try sends all of your account's waiting changes in this browser, in order, until one cannot reach the server. The tab stops after three tries. Each new change in Notes that the tab queues or keeps in this browser while the browser is online allows three tries again: a save, new note, delete or move waiting to be sent. The kept text of a save that was refused or failed is held and sends nothing itself, so it allows tries again only while another note edit waits to be sent. So do **Retry** on any held Notes change and more typing on a held note edit; more typing on a change already waiting or kept, such as a note whose edit already waits, does not, and a reload starts the count at none. **Sync now** in that tab also sends it, after the three tries too, until no change in Notes is left waiting to be sent; after a reload it does not, until another such change allows tries again. A reload sends it once, and so does the browser coming back online. So a write can reach the server long after the typing that made it, and the server sees each try.
- In the web app, a move creates a copy with a new ID and deletes the original, so the server sees one note appear as another is deleted.
- Android moves a note the same way. The copy has the same title, last-edited time and text as the original, so its sizes match. A note that had never synced is only uploaded as the copy. The original's earlier versions stay on the server in its old notebook; see [Deleting](#deleting).
- Android uploads the copy first. Before each attempt to send the original's delete, it fetches the copy back by its ID in that sync, then fetches the copy's notebook, and sends the delete only if both are there and not deleted. When the server answers that the copy is not there, Android fetches the copy's notebook to confirm that. When the sync's notebook list already shows the copy's notebook deleted, Android still fetches the copy there, sends no delete, and keeps the copy's text on the device if the copy is there, as it does when the notebook fetch finds the notebook deleted or gone.
- Usually the upload, the fetches and the delete come in one sync; after a failure the rest comes in a later one. A move made offline reaches the server at the next sync, so the server sees when it was sent, not when it was made.
- If the copy or its notebook was deleted elsewhere, or this account lost access to that notebook, before those fetches, or the copy cannot be sent, Android sends no further delete of the original, though one sent earlier without an answer may already have deleted it. If another device deletes either one, or this account loses access to that notebook, between the fetches and the delete, the original is deleted too. If you delete the copy on this device before the move finishes, the original's delete is sent like any other delete.

## Sizes

These sizes come from the Etebase library the web app uses. The Android app uses a different Etebase library, whose sizes were not checked for this page.

- Note text, and each piece of a long note, is padded to steps of 1 KiB (1,024 bytes) up to 32 KiB, so a 300-byte note and a 900-byte note look the same. Pieces between 32 KiB and 64 KiB are padded to steps of 2 KiB.
- Text over 16 KiB can be split into padded pieces, and text over 64 KiB always is. The split points come from the text alone, with no key, so the same long text is split at the same points, into pieces of the same sizes, in any account. The server sees how many pieces a note has and how large each one is.
- A piece whose size is already an exact multiple of its step, from 16 KiB up, is padded to twice its size, so the server can tell its exact size. This includes every full 64 KiB piece, which becomes 128 KiB.
- A note split into more than one piece also gets one small extra piece, always listed last, that records their order. The text pieces are listed in shuffled order, and identical pieces in a note are stored once.
- A note with no text has no stored piece, so the server can tell that it is empty.
- The title and last-edited time are encrypted together with only one byte of padding. The stored size is therefore the exact length of the title in bytes plus a nearly fixed number of bytes, in every version, so the server can work out how long each title is. A notebook's name, description and color are encrypted together the same way, so the server can work out their combined length.

## Deleting

- A deleted note keeps its ID. Its newest version is marked deleted and has no text (the web app keeps the encrypted title in it; Android blanks it when it can read the metadata). Earlier versions stay with their encrypted text, so deleting a note does not remove it from the server.
- The mark is not encrypted, so the server can tell which notes and notebooks are deleted.
- When the server refuses an upload of a note's delete from Android with a 403, a 404 or another 4xx status other than 401, 408, 409, 425 and 429, for example because the notebook became read-only, Android fetches that note once by its ID, just after the refusal, so the server sees that request. The fetch tells a delete that did not land from one that did.
  - It skips the fetch for the delete that ends a move, and when an earlier upload of the same delete got any other answer or none, or the check after an earlier refusal did not find the note still there.
  - A delete that Android rebuilds over an earlier upload of its own after a conflict counts as a new delete.
- In the web app and on Android, a deleted notebook is only marked deleted. Its notes are not marked deleted and keep their encrypted text.
- Before Android deletes a notebook, it fetches the notebook. If the server already holds it deleted, Android lists nothing and sends no delete, so the server sees only that fetch.
  - Otherwise Android lists every note in it from the server again, deleted notes included, so the server sees those requests just before the delete. The server sets how many notes each page of that listing holds.
  - If a page holds a note the app cannot show, the app stops listing there and refuses the delete. The server then sees the fetch, a listing that stops at that page, and no delete.
  - So the server can tell that a delete was tried and refused, and a server that returns one note per page can tell which note the device could not show.
  - The delete carries the notebook's sync position from the fetch, so the server refuses it if, in between, the notebook or any note in it changed, or someone joined the notebook or had their access to it changed.
  - After such a refusal, Android fetches the notebook once more to see whether it was deleted in the meantime, so the server sees one more fetch.
  - After a delete that ends as done, including one that finds the notebook already deleted, Android asks right away for a sync of calendars, contacts, tasks and Notes. After a refused or failed delete, a Notes sync can follow right away; after a failed one, that sync lists your collections again first.
  - If a delete fails or is refused after the app sent it, or fails after the app found the notebook deleted already, the next sync of calendars, contacts, tasks or Notes lists your collections again, even within seconds of the last listing, so the server sees that listing. This includes a delete whose answer does not arrive.

## Sharing

- The server knows who created each notebook, its members and their access levels (read-only, read-write or admin), who was removed from it or left it, and, while an invitation is pending, its sender, recipient, notebook and access level. The database drops an invitation once it is accepted, declined or withdrawn, and accepting one also drops the record that the person had been removed or left. The request log can still keep the requests that sent and answered an invitation (see [Timing and logs](#timing-and-logs)). Members' copies of the notebook key, and the key inside an invitation, are encrypted. See [what happens when you remove a member](./collections.md#removing-a-member).
- When you invite someone, the server sees the username or email address you looked up. When you accept, it stores your account's type value for that notebook, so it learns that your value and the sender's mean the same type.

## Links to contacts

The web app keeps the links between notes and contacts ([Linked Contacts](./notes.md#linked-contacts)) in a collection of its own for your account. It is created the first time you link a note to a contact. If two browser tabs make their first link at the same moment, each can create one, and the web app then reads both.

Links saved by an earlier version of the web app stay in the collection they were saved in. The web app still reads them but no longer changes that collection. Your first change after the update (linking, removing a link or moving a linked note) creates a new links collection, and that change and every later one are saved there, so the server sees a second links collection appear. Removing a link saved before the update, or moving its note, adds a new item for it in the new collection instead of a new version of the old item, so that note and contact pair then has an item in each collection.

- Its type is an opaque value of its own, which your notebooks, address books and other collections do not have. The web app refuses to share it, so you are its only member. Its encrypted metadata is empty, so it has no name.
- The web app skips a links collection that another account shared with you: it does not read the links in it or change it, and you stay a member of it. It also skips an older links collection, with all its links, when you are not its only member, when the web app recorded a different key for it, when its key is one the web app already recorded for another of your collections (of two collections that use the same key, only the one recorded first is used), or when one of its link items cannot be read, does not match the collection or repeats another.
- Each link is one item. Its encrypted content holds the IDs of the note and the contact, their notebook and address book IDs, and whether the link is active. Its metadata is empty. The item itself does not show the server which note or contact a link connects. Linking a note and a contact for the first time creates a new item, so the server can tell that a link was added. A later change to that item can remove the link or restore it, and the server cannot tell which. For a link to a deleted note or contact, it can (see [Timing and logs](#timing-and-logs)).
- Every link item has the same stored size: its content is padded to 1 KiB.
- Removing a link writes a new version of its item (for a link saved before the update, a new item in the new links collection), marked inactive, instead of deleting it, and earlier versions are kept. The server therefore sees how many link items you have ever created and when each item changed. That count is the number of note and contact pairs you have ever linked, or higher, because a pair saved before the update and changed after it has an item in each collection. Right after you move a note in the web app, the app marks each of its links inactive and adds a new item for the note's new ID. Each new item goes in the same request as the link it replaces, with up to 100 links per request. From the timing, the server can match those items to the moved note and count its links.
- Deleting a note or a contact does not change the links collection.
- See [Timing and logs](#timing-and-logs) for when the web app reads the collection.

## Timing and logs

The database stores no dates or times for collections, notes, versions, members or invitations. The server still learns when things happen:

- By default, note text is stored as files in folders named by the notebook owner's account number (the internal number the server gives each account) and notebook ID, with the piece ID in the path, and file systems record when each file was written.
- Each sign-in session stores when it was created, and its expiry moves forward when it is used (at most once a minute), which shows roughly when each device was last active.
- The open web app checks every collection for changes about every 30 seconds, notebooks included, even while Notes is turned off, so these checks do not show when you use Notes.
- With Notes turned on in a browser, the web app also reads the links collections after each of those checks, so the server can tell when a browser with Notes turned on is open. Before you link anything, it asks for collections of the links type and gets none. Once one exists, the request paths contain its ID. Each read fetches the links collections listed for your account by their IDs, including the ones it skips.
- When the web app finds that the unsaved text of an open note is no longer kept in this browser, for example as you return to a tab, it fetches that note once, by its ID and its notebook's ID, to see whether the text reached the server.
- While a link points to a note or contact that was deleted, each of those reads also fetches that note or contact by its ID to confirm it is gone, until you remove the link. Those paths contain the deleted item's ID and its notebook or address book ID, so the server can tell that this deleted item is linked to something.
- On Android, Notes syncs start when you open the Notes screen, after you save a note, after each calendar, contact or task sync, and when you start one yourself. The automatic ones follow the Notes network settings.
- On Android, deleting a notebook that holds notes that have not synced stops a Notes sync that is running or waiting to run. If the delete is refused, fails or is interrupted, that sync starts again.
  - It runs under the Sync now setting if the sync that was running or the one waiting to run counted as one you started (you started it, or the app started it right after something you did), and under the automatic settings otherwise.
  - After a failure or an interruption, or when a stopped sync was to list every collection (as after you accept an invitation), the sync that starts again first catches up from its saved sync position and then lists every collection.
  - If the network settings stop it, that full listing waits for the next Notes sync. A delete that ends as done passes such a listing on to the syncs it asks for.
  - The sync that starts again, and a full listing that waits for the next sync, hold only while the app keeps running.
- The server image logs each request: client address, method, path with query string, and status. The line has no time of its own, but Docker's default log driver stores the time each line was written. Paths contain notebook and note IDs, and query strings contain sync positions, markers of how far your device has synced. Text pieces travel in request bodies, which this log does not record.
- Sharing puts usernames in the log: the invite lookup has the username or email address in its query string, and changing a member's access or removing a member puts their username in the path.
- A reverse proxy in front of the server can keep its own log, often with your browser's user agent. For the hosted service, see the [privacy policy](https://silentsuite.io/privacy).

## If you self-host

Behind a proxy listed in `TRUSTED_PROXY_IPS`, the server logs the device address that the proxy reports. Its own messages hold no note data; a missing stored file is logged with its path, which holds the account number, notebook ID and piece ID. Deleting an account in the admin panel removes it and the notebooks it owns (not notes it wrote in other people's notebooks), and encrypted files can stay in the media volume (see [Admin Dashboard](../self-hosting/admin-dashboard.md#delete-a-user)). The Umbrel app's own router serves the web app and passes sync requests on to the server; the Umbrel app turns off the server's request log and that router's access log. Requests still pass through Umbrel's app proxy, whose logs SilentSuite does not control.

## The web app's host

- The web app's host, such as app.silentsuite.io, does not relay Notes requests. They go from your browser to the sync server, also when you use your own server. (The Umbrel app is the exception; see [If you self-host](#if-you-self-host).)
- The host can log your address, your browser and the pages you load, such as `/notes`, as web servers do.
- The host also serves the web app's code, which encrypts and decrypts your notes in your browser, so a compromised host could serve a changed version that reads them.
- When error reporting is turned on for app.silentsuite.io, error reports go through the host's `/api/error` relay to the error tracker, without your address or full browser user agent. They hold an error type, a fixed code such as "sync notes failed", the page, the browser family, code positions, the time and the app's build, and no message or note data.
- Analytics events run only on the sign-in, sign-up, email verification and subscription pages. The Android app has no crash reporter.

## On your device

The web app's queue of offline edits and the note text it keeps after a failed or refused save, and Android's store of unsynced changes, stay on your device with note content encrypted.

The rest of each record in the web app's stores is not encrypted, such as note and notebook IDs, the revision of a queued delete, times, your account fingerprint (shown in **Settings → Security**), and for each waiting change its kind (a move or a delete, for example), retry count, whether it failed, and why it is held.

Android's store names its files by note and notebook ID. The web app keeps the key for them in the same browser profile (see [Text That Was Not Saved](./notes.md#text-that-was-not-saved)).

While you are signed in, the browser also holds your account's encryption key and the decrypted names of your notebooks. [What a Signed-In Browser Keeps](./encryption-explained.md#what-a-signed-in-browser-keeps) says where the key is kept and for how long, and that logging out removes both.

With the [offline copy](./encryption-explained.md#the-offline-copy-experimental) (Experimental) on, the browser keeps your notes too, encrypted, and stores the notebook names encrypted with them.

When a session ends without **Log out**:

- The web app keeps these changes in the browser, with its copy of each item a change needs to be sent, encrypted with your account's own key instead, and sends none of it to the server. They are deleted 30 days later, the next time SilentSuite opens.
- Until then, or until an account signs in or you log out in this browser, the web app's queue also keeps a record that your account's session ended here, with your account fingerprint and when it ended, so that no tab adds changes to a queue it is about to clear.
  - While note text that a tab still signed in stored after that end is left, the record stays too, even past those 30 days.
- When you sign in again, before the web app puts back a kept edit, move or deletion of an item the page had loaded, it asks the server for that item and its calendar, task list, address book or notebook by their IDs, to check that the item did not change since the page last read it.
  - It does not ask about an edit that carries the version it was made on, as contact and note edits do.
  - It asks again each time SilentSuite opens signed in to that account, until the change is sent or deleted.
  - The server can tell from these requests which items have changes kept in this browser, but not what the changes are.
- When the sync server stopped accepting the session and the browser could not keep them all, you stay signed in instead, and nothing is deleted ([When Your Session Ends](./notes.md#when-your-session-ends)).
- Without your account's key, only how many changes are kept, their sizes (for a large change, the size of each part), when they were kept, your account fingerprint and a value that is the same in all of your account's kept changes can be read.
  - The fingerprint comes from your account's public key, which any SilentSuite account can look up by your username to share with you, so someone who has this browser's files and knows your username can tell that your account kept changes here.
  - A kept change is encrypted again when a newer change of its item replaces it, so someone who watches this browser's files over time can tell that this happened.
- Note text that a tab still signed in stored after another tab ended the session is not one of these changes. It is encrypted with a key this browser keeps, so anyone who can use this browser profile, or who has a copy of its files, can read it until it is deleted: by **Delete now** on the sign-in page, when another account opens in this browser, or the next time SilentSuite opens here 30 days after it was first stored. If you sign in again as the same account before then, it stays until it is sent or you discard it ([When Your Session Ends](./notes.md#when-your-session-ends)).
  - That key also decrypts the copy of your account's data that tab stored in this browser, and stays after the text is deleted, until another account opens in this browser or you log out there.

**Report a problem** sends only what you type and fixed diagnostic values ([Reporting a Problem](./reporting-a-problem.md)).

## Your account

The server also stores account data that is not part of Notes: your username (your email address), email address, public keys, salt (a random value used with your password to make your keys), encrypted account data, sign-up time and last sign-in. On the hosted service, billing gets your username and email address, and nothing from Notes.
