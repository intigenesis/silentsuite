# How to Manage Your Calendar

Your calendar events are end-to-end encrypted by default. If you use [External sharing](./external-sharing.md) to give an outside app access, the server keeps a readable copy of that calendar. For scheduling, the server keeps combined busy times and bookings instead.

## Overview

In the web app your calendar is at [app.silentsuite.io/calendar](https://app.silentsuite.io/calendar). Title, location, description, guests and alarms are all encrypted on your device before sync.

The view switcher in the calendar header offers **Week** and **Month** views. On narrow screens the calendar shows a vertical agenda of upcoming events instead. The sidebar includes a mini calendar for quick navigation and a calendar list where you can toggle visibility of individual calendars.

You can create multiple calendars. Each calendar is a separate encrypted collection with its own name, color, items, and DAV collection URL.

## Create an Event

1. Open the Calendar view.
2. Click or tap the date and time for your event.
3. Enter the event details (title, location, notes, reminders).
4. Save. The event is encrypted on your device and synced.

To block time for a task in the week view, see [Plan Time for a Task](./tasks.md#plan-time-for-a-task-experimental) (experimental).

Each event can be all-day or have a start and end time. New events use your preferred time zone, which you can change per event. In the editor, choose how long before the start to get a reminder, such as 15 minutes. Imported events can also have fixed-time reminders.

## Edit an Event

1. Open the event you want to change.
2. Make your changes.
3. Save. The updated event is re-encrypted and synced to your other devices.

Choosing another calendar for an event in the web app creates the event again in that calendar and then deletes the original, so other devices see one event appear as another is deleted. When you move an event that does not repeat, or **All events** of a recurring event, and the server answers that delete with a server error, such as a 5xx status, the delete may or may not have landed. The web app then keeps the event in the new calendar and, while the browser is online, sends the original's delete again at once. Before it does, it reads the new calendar to check that the new event is still there, and keeps the original if it is not. That delete names the version of the original you moved, so a change made to the original since, on another device for example, is kept, and the event is then in both calendars. If the web app cannot queue that delete, for example because another change to the event is still waiting to be sent from this browser, a message says the move was not confirmed and the event may be in both calendars. The message stays until you close it. Check after the next sync before you move it again. If the server refuses the delete, the new event is removed again and the event stays in its old calendar.

When you move **This event** or **This and all future events** of a recurring event to another calendar, the web app saves the change in the original calendar first and then moves the new event, that occurrence or the new part of the series. If that move's delete meets a server error or a lost connection, the new event stays in the new calendar, nothing is sent again, and a message says the move could not be confirmed, so it may be in both calendars. The message stays until you close it.

## Delete an Event

1. Open the event.
2. Select delete.
3. The deletion syncs across all your devices.

## Import

You can import events from `.ics` files in **Settings → Import**. This is useful for migrating from another calendar service or importing shared event files. Your browser parses the file and encrypts the imported items for sync. The importer reads reminders (`VALARM`).

When you select several `.ics` files at once, SilentSuite asks whether to create one calendar per file or import every file into a single calendar. Calendar names are suggested from the file metadata or filename before anything is imported.

If you imported into the wrong place, use **Settings → Import → Manage imported data** to clear a calendar's events or delete an extra calendar and everything inside it.

## Export

**Settings → Export** offers:

- **Export Calendar**: saves all calendar events as a single iCalendar `.ics` file
- **Export All Data (.zip)**: saves calendars, contacts and tasks together, plus your notebooks as Markdown files when you have any ([Notes](./notes.md#export))

Both are built from the data already decrypted on your device, so they work offline once your data is loaded. When your account has notebooks, **Export All Data (.zip)** also lists your notes from the server again, so it then needs a connection.

## Time Zones

All-day events use dates. Timed events can use UTC, a named time zone (`TZID`), or a floating time that follows local time. If an imported event has different start and end zones, SilentSuite keeps the start zone and drops the separate end-zone label.

## Recurring Events

Recurring events are supported using the standard iCalendar recurrence rules (`RRULE`): daily, weekly, monthly or yearly, with intervals and specific weekdays or days of the month.

When you edit or delete one occurrence of a recurring event, SilentSuite asks which events the change applies to: **This event**, **This and all future events**, or **All events**.

## Birthdays Calendar

SilentSuite can show your contacts' birthdays in a calendar named Birthdays. It is off until you turn it on, and the choice applies to the whole account:

- Web app: **Settings → Account → Birthdays calendar**.
- Android app: the account's **Settings → Sync → Birthdays calendar**.
- Bridge: the **Birthdays calendar** card in the dashboard, with one checkbox per account.

Turn it on in one place and your other devices show it after their next sync.

The Birthdays calendar is read-only. To change a birthday, edit the contact. In the web app, a birthday's details show **Open contact** when the contact can be found, or a link to **Contacts** when it can't.

When you turn it off, the calendar disappears from SilentSuite, from the Bridge's calendar list and from the phone's calendar list. A desktop calendar app that already subscribed to it may keep its own copy until you remove the calendar there. On Android, changes made in a turned-off Birthdays calendar on the phone are not uploaded.

A calendar you created yourself and named "Birthdays" is an ordinary calendar. The setting never touches it.

## Sharing

You can share a calendar with another SilentSuite account from **Settings → Sharing** in the web app. The same page shares task lists, address books, and notebooks.

1. Select **+ Share** and enter the other person's username or email address.
2. Pick an access level: **Read-only**, **Read/write**, or **Admin**. Read-only members can see events but cannot change them. Only admins can invite accounts or manage members.
3. Tick the calendars to share. You can tick task lists, address books, and notebooks in the same step.
4. Select **Continue**. A **Verify security fingerprint** dialog asks you to compare the fingerprint before the invitations are sent.

The other person opens **Settings → Sharing**, finds your invitation under **Invitation for you**, and selects **Review**, then accepts after comparing your fingerprint. The calendar is then added to their account. An invitation for a kind of collection the app does not use shows only **Decline**. Select a shared calendar on the Sharing page to see who has access. Admins can change a member's access, remove them, or cancel an invitation that has not been accepted yet; see [what happens when you remove a member](./collections.md#removing-a-member). A member who is not an admin can select **Leave** there instead.

Members see the same calendar, end-to-end encrypted to the public keys you confirm. Before you share or accept, compare security fingerprints with each person over a separate channel, such as in person or on a call. The server supplies usernames and keys, so an unverified fingerprint gives no assurance about who receives access. Your own fingerprint is under **Settings → Security**.

The generated Birthdays calendar cannot be shared.

Sharing gives another account access to a whole calendar. To invite someone to a single event, see [Invite people by email](#invite-people-by-email-experimental).

## Invite people by email (experimental)

Turn on **Settings → Experimental → Event invitations** (off by default, per browser). Events in calendars you own then have **Invite people** below the location. An event with guests cannot be moved to a calendar someone shared with you. Enter up to 10 email addresses and save the event. Once the server has confirmed the save, choose how to tell your guests:

- **Send invitation** (Premium on SilentSuite's hosted service): SilentSuite emails each guest an invitation file. The app marks this option **Not end-to-end encrypted.** SilentSuite, its email provider and each guest's mail and calendar providers can read the title, time, place and, if you include it, the description. Replies go to your own inbox.
- **Use my email app**: your device creates one `invite.ics` file per guest. Download or share it, select **Email** and attach the file. SilentSuite never receives the invitation, but your and your guests' email and calendar providers can read it. This option is not offered in the Android and iOS apps. Self-hosted servers offer only this option.

Each guest receives only their own address, never the other guests'. The description is sent only when you select **Include description**. The guest list is stored inside the encrypted event, so anyone with access to the calendar can see it.

For a recurring event, choose **This event** or **All events**. Inviting people to one date of a series that has no guests yet turns that date into a separate event.

When you change the time, place, title or description, remove a guest, or delete the event, SilentSuite offers to send an update or a cancellation. A cancellation cannot recall an invitation the guest has already received. Invited events cannot be moved by dragging; open them to change the time.

Invitations are sent only after the server confirms the save. If you saved offline, open the event again after it syncs and select **Send again**. Removed guests can be notified only from the screen that appears right after the change. Changes made in other apps do not notify guests.

Each guest shows **Sent**, **Couldn't send** or **Delivery unknown**. **Retry** sends the same message again, without creating a second invitation. SilentSuite does not collect replies. Invitations between SilentSuite users without email, and with end-to-end encryption, are [planned](https://github.com/silentsuite-io/silentsuite/issues/574).

## Desktop CalDAV Clients

With the [SilentSuite Bridge](./apps/dav-bridge.md) installed, your CalDAV client (Thunderbird, Calendar on macOS, and others) can read and write the same calendars through `localhost:37358`. Edits there sync the same way as edits in the web app.
