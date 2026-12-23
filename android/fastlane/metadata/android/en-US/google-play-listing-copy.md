# Store listing paste copy for SilentSuite v0.5.27-beta.1

Use with the final 6 screenshots exported from Figma on 2026-08-06.

## App title

SilentSuite - Secure Data Sync

## Short description

End-to-end encrypted sync for calendar, contacts, and tasks

## Full description

Sync your calendars, contacts and tasks across Android, macOS, Windows, Linux and the web.

End-to-end encryption by default
Your devices encrypt your SilentSuite collections before syncing them. The keys stay on your devices. Invitations to other SilentSuite users keep that protection. External sharing and the planned CalDAV connection below use separate copies that the server can read.

External sharing
This experimental option is off by default. If you create a share, the server keeps a readable copy so the app, service or AI agent you choose can sign in with its own login. The server also stores the recipient label and time zone you enter. An agent may send what it reads to its AI provider.

Read only and Full access both reveal all details in the collections you select. Full access also lets the recipient add, edit and delete items. Scheduling shares show busy times and bookings. The booking service can add bookings without seeing details of your other events.

Signing out or turning off External sharing leaves existing logins active. Revoke each share to delete its login and readable copy from the server. Deleting your account also removes your shares. Recipients can keep copies they already downloaded.

Connected calendars (planned)
This optional feature is not available yet. With your permission, the server would use your CalDAV provider’s address, your username and an app password to list calendars. Temporary setup data would expire after five minutes or be removed sooner if you connect or sign out.

For each connection, the server would store your provider login, the calendars you select and a record of changes. It could decrypt them to fetch updates and send edits you allow, even while you’re signed out. After an edit settles, the server would delete its full proposal during routine cleanup once 48 hours have passed. Sharing a connected calendar with anyone else would require a separate step. If you also synced it to Android, apps with calendar access could read the device copy.

Pausing would stop sync and keep the data. Disconnecting would delete the login, calendar copies and change history from the server. Deleting your account or confirmed loss of read access would also remove those copies. Events would stay with your provider. Changes already sent could still go through.

Fits Into Every System You Use
On Android, SilentSuite works as a native sync adapter for compatible calendar, contacts, and task apps. On macOS, Windows, and Linux it integrates through a lightweight desktop bridge, so your encrypted data can appear in the tools already built into your workflow. The web app gives you browser access when you are away from your own devices. iPhone support is coming soon.

Open Source And Inspectable
Anyone can read the code, review the encryption, and confirm the privacy claims for themselves. There are no proprietary components to take on trust.

Hosted Or Self-Hosted
Use the hosted service, or run your own server on hardware you control. Your data stays portable: export it at any time in standard formats, with no lock-in.

Beta Note
This is a beta release. Calendar, contacts, and task sync are the focus of this version and form its stable core. Feedback and bug reports are welcome through the link in the app.

What You Need
Requires a SilentSuite account. Self-hosting documentation is available at docs.silentsuite.io.

## Phone screenshot order

1. End-to-end encrypted sync for calendar, contacts, and tasks
2. Private cross-platform sync
3. Calendar, contacts, and tasks stay in sync
4. Multiple collections you can share privately
5. Import and export simply
6. Encryption fingerprint
