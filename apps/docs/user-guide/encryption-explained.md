# How Encryption Works

SilentSuite uses end-to-end encryption (E2EE) by default. With [External sharing](./external-sharing.md), the server keeps a readable copy of each collection you share with an outside app. For scheduling, it keeps combined busy times and bookings instead.

## The Basics

- All encryption and decryption happens **on your device**.
- Your password is used to derive encryption keys using **Argon2** (a memory-hard key derivation function designed to resist brute-force attacks).
- Data is encrypted using **XChaCha20-Poly1305**, a modern authenticated encryption algorithm.
- The server cannot decrypt the records your devices sync through Etebase.

## What's Encrypted

Your devices encrypt the following content for sync.

- Calendar event titles, dates, locations, descriptions, and reminders
- Contact names, emails, phone numbers, addresses, and notes
- Task titles, due dates, priorities, and notes
- Note titles and Markdown bodies

There is no toggle to turn encryption on or off. Encryption is the architecture, not a feature. External sharing creates a separate readable copy without giving the server your encryption keys.

## What the Server Can See

The server knows:

- That you have an account
- How much encrypted data is stored
- How many items each collection holds, and how often each one changes
- When data was last synced

Without External sharing, the server **cannot** see:

- The contents of any event, contact, task, or note
- The names of your calendars, address books, task lists, or notebooks

Some account and sharing data is not encrypted: your username and email address, public keys, sign-up and last sign-in times, and who you share with. [What the server sees in Notes](./notes-server-sees.md) lists it in detail.

## What Happens If You Forget Your Password

Since encryption keys are derived from your password and the server never has access to your keys, **there is no password reset**. If you forget your password, your data cannot be recovered.

We strongly recommend:

- Using a password manager to store your account password
- Writing down your password and storing it in a secure physical location

## What a Signed-In Browser Keeps

To decrypt your data, the web app needs your account's encryption key, so a signed-in browser holds that key and a sync token. The browser stores them without a password of their own. Anyone who copies them can open your account without knowing your password: for example, malware on your computer, someone who reads your browser profile or a backup of it, or a script running inside the app.

Where the key is kept depends on how you signed in:

- **"Keep me signed in on this device" off** (the default): the key stays in that browser tab only. Closing the tab removes it, although a browser's "restore tabs" feature can keep it for longer. A fresh tab asks for your password again; a duplicated tab, or one the app opens, may carry the sign-in over.
- **"Keep me signed in on this device" on**, or a **self-hosted server**: the key stays in the browser's storage until you log out.

Some things to know:

- **Logging out** removes the key, the [offline copy](#the-offline-copy-experimental) and your calendar, address book, task list and notebook names from this browser. It can't make a copy that someone took earlier useless.
- **The web app's own pages** stay in the browser after you log out, so the app can open offline. They hold no account data ([Offline](./apps/web.md#offline) in the web app guide).
- **Changing your password** is meant to sign out your other sessions. If the app shows a warning afterwards, they may still be signed in. Your account's encryption key doesn't change, so data someone already copied stays readable to them.
- **When a session ends without logging out**, the browser deletes the key, but first keeps your changes that have not synced, encrypted with your account's key, so they can be sent once you sign in again as the same account. They are deleted 30 days later, the next time SilentSuite opens ([When Your Session Ends](./notes.md#when-your-session-ends)).
  - Once every tab signed in to that account has signed out (a closed tab the browser can restore has not), nothing left in the browser can decrypt them; someone who copied your account's key earlier still can.
  - Note text that a tab still signed in stored after another tab ended the session is encrypted with a key this browser keeps instead, so the browser can decrypt it until it is deleted: by **Delete now** on the sign-in page, when another account opens in this browser, or the next time SilentSuite opens here 30 days after it was first stored. If you sign in again as the same account before then, it stays until it is sent or you discard it.
    - That key also decrypts the copy of the account's data that tab stored, and stays after the text is deleted: signing in again as the same account uses it, and another account opening in this browser, or Log out, deletes it.
  - The exception: when the sync server no longer accepted the session and the browser could not keep them all, you stay signed in, and the key stays with them, as while the session lasted.
  - If the browser could not read its saved session as the session ended, or could not delete it when only that tab signed out, it leaves that session in place, and with it the key to those changes, until a later session end or Log out in this browser deletes it.
  - If it cannot delete that session while clearing the rest, it deletes this account's kept changes, and any the session could open, instead, and the sign-in page says so.
- On a shared or untrusted computer, leave "Keep me signed in" off and log out when you're done.

### The Offline Copy (Experimental)

With [Keep an offline copy on this device](./apps/web.md#keep-an-offline-copy-experimental) on, the browser also keeps your data. The switch is off by default.

What it keeps:

- **Data:** your calendar events, tasks and contacts, and your notes while Notes is on, encrypted with a separate key that the same browser holds.
- **Names:** your calendar, address book, task list and notebook names are stored encrypted with the copy.
- **Notes turned off later:** notes already in the copy stay there. Turn the offline copy off to remove them.
- **Shared with you:** it includes what others share with you. If they remove you, the copy keeps it until this device reaches the server again.

Who can read it:

- **Anyone with your unlocked device** can open SilentSuite in that browser and read the copy without signing in again. This also works without a connection, for the time given below.
- **Anyone with a copy of the browser profile** can read it too.
- **Changing your password does not stop this** while the device can't reach the server, for example when it stays offline.
  - If the app warned after the change that other sessions may still be signed in, the copy can stay readable after the device is online again.
- **Once the device reaches the server:** if the server refuses the old session, the browser removes the copy, except in the cases above where you stay signed in or the saved session stays. A password change is meant to end that session.

How long it opens without a connection:

- **Hosted service:** the app stops opening the copy seven days after the last successful account check, measured by the device's clock.
  - Opening SilentSuite after that with no connection signs you out and removes the copy. Changes waiting to sync are kept, as at any session end.
  - If the connection is only so slow that the check times out, you are signed out but the copy stays on the device.
  - These are checks the app makes when it runs. Nothing erases the copy while SilentSuite stays closed.
  - Someone who has the device can get past the limit, for example by turning its clock back before opening SilentSuite. Don't count on it to protect a lost or stolen device.
- **Self-hosted server:** there is no time limit.

How to remove it:

- **Before you give a device away, choose Log out.** Turning the switch off removes the copy but leaves you signed in, so the next person can still load your data from the server.
- **Turning the switch off** and **Log out** remove the copy.
- **A session that ends without logging out** removes it too, except in the cases above where you stay signed in or the saved session stays.

The Android app's web home has its own [offline copy](./apps/android.md#web-home).

## The Etebase Protocol

SilentSuite is built on the [Etebase protocol](https://www.etebase.com/), an open and auditable end-to-end encryption protocol. You can review the protocol specification and cryptographic design at [docs.etebase.com](https://docs.etebase.com/).
