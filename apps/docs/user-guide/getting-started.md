# Getting Started

Set up SilentSuite and start syncing your calendar, contacts, tasks, and notes with end-to-end encryption.

## 1. Create an Account

1. Go to [app.silentsuite.io](https://app.silentsuite.io).
2. Click **Sign Up** and enter your email address.
3. Open the verification link in your email within 15 minutes. If you open it on another device or browser, enter your email address again when prompted. The plan step stays locked until you open the link.
4. Choose a strong password.
5. Choose your plan: **Continue for free** or **Get Premium now** for €36 a year. Free needs no card and has no time limit, and you can upgrade later. Card payments for Premium renew each year until you cancel. New accounts can request a full refund within 14 days of their first payment. See [what each plan includes](./faq.md#is-silentsuite-free).

Self-hosting is free with every feature unlocked and skips the email verification and plan steps. Expand **Advanced Settings** on the signup page and enter your server URL before submitting. See the [Self-Hosting guide](/self-hosting/) for the server side.

Your password is used to derive your encryption keys locally on your device. It never leaves your device, and the server never sees it.

**Important:** There is no password reset. Your encryption keys are derived from your password, so if you forget it, your data cannot be recovered. Use a password manager.

## 2. Set Up Your First Device

After creating your account, you can use SilentSuite immediately in the web app. Add calendar events, contacts, and tasks right from your browser, and turn on experimental [Notes](./notes.md#turn-on-notes) under **Settings → Experimental** if you want them. You can also [install the web app](./apps/web.md) on your computer or phone.

To sync with other apps and devices, see the [Apps & Integrations](./apps/index.md) page for supported Android and desktop setup guides. On Android, install SilentSuite from Google Play, the [official F-Droid package](https://f-droid.org/packages/io.silentsuite.android), Obtainium, Zapstore or GitHub Releases, and keep updating through the channel you installed from. In **Settings → Mobile app**, the QR code opens the [Android installation guide](https://docs.silentsuite.io/user-guide/apps/android), while the separate APK link opens the latest GitHub Release. iOS is not supported yet; a native app is [planned](./apps/ios.md).

## 3. Add Your Data

Once set up, you can start adding:

- **Calendar events** -- see [Calendar](./calendar.md)
- **Contacts** -- see [Contacts](./contacts.md)
- **Tasks** -- see [Tasks](./tasks.md)
- **Notes** (experimental) -- see [Notes](./notes.md)

Your devices encrypt your data before syncing. With [External sharing](./external-sharing.md), the server keeps a readable copy of each collection you share with an outside app. For scheduling, it keeps combined busy times and bookings instead.

## 4. Add More Devices

To sync across multiple devices, sign in with the same account on each device. Your encryption keys are derived from your password on each device independently -- the server never sees them.

## 5. Confirm Sync Works

Create an event on one device and sync it. On the other device, start a manual sync or wait for the next scheduled sync. Android defaults to one hour and the Bridge to 15 minutes. If the event still doesn't appear:

- Check that both devices are signed in to the **same** account.
- Check that both devices report a successful sync in their status indicator.
- See the [FAQ](./faq.md) for common issues.
