<div align="center">

<img src="./.github/assets/logo-shield.svg" alt="SilentSuite arrows mark" width="82" />

# SilentSuite

**Your day, private by design**

Keep your calendar, tasks, contacts and notes in sync with end-to-end encryption.

[**Create a free account**](https://app.silentsuite.io/signup) · [**Self-host for free**](#self-host) · [Documentation](https://docs.silentsuite.io)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/day-dark.png" />
  <img src="./.github/assets/day-light.png" alt="SilentSuite showing the same week on a laptop and the daily agenda on a phone" width="100%" />
</picture>

</div>

SilentSuite is an open-source organizer for the web and Android. You can keep using familiar calendar and contacts apps, choose where your data lives and export a copy whenever you need it.

## One account for your day

<picture>
  <source media="(max-width: 720px) and (prefers-color-scheme: dark)" srcset="./.github/assets/tools-mobile-dark.png" />
  <source media="(max-width: 720px)" srcset="./.github/assets/tools-mobile-light.png" />
  <source media="(prefers-color-scheme: dark)" srcset="./.github/assets/tools-dark.png" />
  <img src="./.github/assets/tools-light.png" alt="Calendar with week and month views, tasks that sync to your phone, Markdown notes and favorite contacts" width="100%" />
</picture>

### Features

- **Share a calendar or list.** Invite someone to your family calendar or shopping list while keeping your other collections private.
- **Plan across time zones.** Set an event’s time zone and add a reminder before it starts.
- **Search contacts offline.** Find someone by name, phone number, email or organization.
- **Bring your own data.** Import calendars from ICS files and contacts from vCards.

## Get started

[Create a free hosted account](https://app.silentsuite.io/signup), or [self-host](#self-host) for free with every feature unlocked. Both use the same open protocol.

| Hosted plan | Price | What you get |
| --- | --- | --- |
| **Free** | €0, no card and no time limit | One calendar, one address book, one task list and one notebook with up to 10 notes. You can also accept one encrypted share. |
| **Premium** | €36 a year | More collections and notes, encrypted shares with others and the Desktop Bridge. |

€36 a year is the Early Adopter price. The future Standard price is €48 a year. Card payments renew each year until you cancel. New accounts can request a full refund within 14 days of their first payment. [Compare plans](https://silentsuite.io/#pricing)

| Platform | How to connect |
| --- | --- |
| [Web](https://app.silentsuite.io) | Sign in from a browser. Import calendars and contacts from ICS and vCard files. |
| [Android](https://docs.silentsuite.io/user-guide/apps/android) | Install from [Google Play](https://play.google.com/store/apps/details?id=io.silentsuite.android), [F-Droid](https://f-droid.org/packages/io.silentsuite.android/) or a signed APK. Choose which calendars, address books and task lists to sync. |
| [Desktop Bridge](https://docs.silentsuite.io/user-guide/apps/dav-bridge) | Connect Thunderbird, Apple Calendar and other CalDAV or CardDAV clients through the local Bridge. Hosted accounts need Premium. |

Find the signed Android APK, desktop downloads and checksums in the [latest release](https://github.com/silentsuite-io/silentsuite/releases/latest).

### Self-host

Install a published release with the installer:

```bash
curl -fsSL https://raw.githubusercontent.com/silentsuite-io/silentsuite/main/self-host/install.sh | bash
```

It verifies the release bundle and the server image, then writes `.env` (with the verified image digest) and `etebase-server.ini` before it starts anything. A plain clone has neither file, so `docker compose up` in `self-host/` will not start the stack on its own.

Next steps, including the reverse proxy: [Quick Start](https://docs.silentsuite.io/self-hosting/quick-start). Full guide: [Self-host SilentSuite](https://docs.silentsuite.io/self-hosting/)

## What stays private

Your device encrypts each record before uploading it. Your other devices use your keys to read it. By default, the sync server sees an encrypted record where you see a name, appointment or note.

- **Hosted accounts.** The service can see account and billing records, IP addresses, storage usage and sync timing.
- **Local apps.** The Bridge decrypts records on your computer. Android apps with permission can read the local copies you sync.
- **[External sharing](https://docs.silentsuite.io/user-guide/external-sharing).** This experimental option creates a readable server copy of each collection you connect to an outside app. Availability sharing exposes busy times. Scheduling also exposes bookings.

SilentSuite is in public beta and has not completed an independent security audit. Read the [security model](https://silentsuite.io/security) or [report a vulnerability privately](./SECURITY.md).

## Contribute

Start with the [contributing guide](./CONTRIBUTING.md) and [good first issues](https://github.com/silentsuite-io/silentsuite/contribute). Testing a calendar client, improving a [translation](./TRANSLATING.md) or correcting a setup guide helps other people get started.

Thanks to everyone who has contributed to SilentSuite and to the [Etebase](https://www.etebase.com/) and [EteSync](https://www.etesync.com/) projects it builds on.

<a href="https://github.com/silentsuite-io/silentsuite/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=silentsuite-io/silentsuite" alt="GitHub contributors to SilentSuite" />
</a>

## GitHub stars

<a href="https://www.star-history.com/#silentsuite-io/silentsuite&Date">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date&amp;theme=dark" />
    <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date" />
    <img src="https://api.star-history.com/svg?repos=silentsuite-io/silentsuite&amp;type=Date" alt="SilentSuite GitHub stars over time" width="100%" />
  </picture>
</a>

## License

SilentSuite is a multi-license repository:

- **Server, web client, self-host, and documentation** ([`server/`](./server/), [`apps/web/`](./apps/web/), [`self-host/`](./self-host/), and the docs tree): [AGPL-3.0-only](./LICENSE).
- **Bridge** ([`bridge/`](./bridge/)): see [`bridge/LICENSE`](./bridge/LICENSE) (GNU AGPL v3 or later).
- **Android sync adapter** ([`android/`](./android/)): [GPL-3.0-only](./android/LICENSE), reflecting its Android/EteSync/DAVx5/bitfire lineage.
- A subtree may include a `LICENSE` statement of its own; see that file for the applicable terms for the subtree.

[Third-party logo notices](./apps/docs/app-logo-notices.md)
