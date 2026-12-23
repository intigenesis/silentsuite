# Configuration Reference

Compose and container runtime settings are environment variables in the `.env` file, which `install.sh` generates. The hostnames the server accepts and the server's own database connection come from `etebase-server.ini`, which the installer also generates and mounts into the container (see below). The PostgreSQL credentials in `.env` configure the database container and must match the `[database]` section of that ini file.

## Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `SILENTSUITE_SERVER_IMAGE` | Yes | -- | The verified server image digest the installer wrote. Compose has no default and refuses to start without it. Do not edit by hand. |
| `SERVER_PORT` | No | `3735` | Host loopback port Docker publishes the server on (`127.0.0.1:SERVER_PORT`). Your reverse proxy forwards traffic here. |
| `DATABASE_PASSWORD` | Yes | -- | Password for the PostgreSQL `silentsuite` user. Must match the `password` in the `[database]` section of `etebase-server.ini`. |
| `SUPER_USER` | No | `admin` | Username for the Django admin panel at `https://your-domain/admin/`. |
| `SUPER_PASS` | No | -- | Password for the Django admin panel; the installer generates one. When both `SUPER_USER` and `SUPER_PASS` are set, the container creates that admin login on first start if it does not exist yet. These credentials only open the admin panel; they are not a SilentSuite account you can sign in with from the app. |
| `ETEBASE_DISABLE_SIGNUP` | No | `false` | `false` allows new registrations (needed for your first signup). `./close-signups.sh` sets it to `true`. |
| `ETEBASE_BOOTSTRAP_ADMIN_TOKEN` | No | empty | One-time token the first signup must pass as `?bootstrap_token=...` in the server URL while the server has no users. The installer generates it; leaving it empty does not protect the first signup. |
| `ETEBASE_DISABLE_DJANGO_ADMIN` | No | `true` | Hides the Django `/admin/` panel. Set to `false` to enable it; see [Admin Dashboard](./admin-dashboard.md) before exposing it. |
| `TRUSTED_PROXY_IPS` | No | `127.0.0.1` | Comma-separated reverse proxy IPs allowed to set `X-Forwarded-*` headers. Prefer exact addresses. CIDR subnets are also accepted, but trusting an address or subnet is only safe if nothing except your proxy can reach the server from it. Never use `*`. The installer writes `127.0.0.1,docker-gateway`: `docker-gateway` is the Docker network gateway a proxy on the host connects from through the `127.0.0.1` port, looked up each time the server starts. Remove it if you publish the port on any other address. |
| `ETEBASE_MAX_AUTH_REQUEST_BYTES` | No | `65536` | Largest request body, in bytes, accepted for sign-up, login, password change and billing-link requests. Allowed range: `65536` to `1073741824`. |
| `ETEBASE_MAX_REQUEST_BYTES` | No | `67108864` | Largest request body, in bytes, accepted for the app's other sync API requests (collections, items, members and invitations), including sync batches and attachment uploads. Allowed range: `1048576` to `1073741824`. |
| `ETEBASE_MFA_ENROLLMENT_ENABLED` | No | `false` | Allows accounts to enroll an authenticator app as a second factor. Turning it off stops new enrollment only; accounts that already enrolled still need their second factor. See [Multi-factor authentication](#multi-factor-authentication). |
| `ETEBASE_MFA_ENCRYPTION_KEY` | For 2FA | empty | Base64url-encoded 32-byte key that encrypts authenticator secrets at rest. With no key the server refuses enrollment. Generate it once, back it up with the database and never commit it. |
| `ETEBASE_WEBAUTHN_ORIGIN` | No | empty | One HTTPS web origin for [experimental security keys](#security-keys-for-web-sign-in). Leave empty to disable them. |
| `ETEBASE_CALENDAR_WAKE_ORIGIN` | No | empty | The public ntfy server for [faster Android calendar updates](#faster-android-calendar-updates), such as `https://push.example.org`. Leave empty to turn them off. |

After changing a server runtime setting in `.env` (`ETEBASE_DISABLE_SIGNUP`, `ETEBASE_BOOTSTRAP_ADMIN_TOKEN`, `ETEBASE_DISABLE_DJANGO_ADMIN`, `TRUSTED_PROXY_IPS`, `ETEBASE_MAX_AUTH_REQUEST_BYTES`, `ETEBASE_MAX_REQUEST_BYTES`, `ETEBASE_MFA_ENROLLMENT_ENABLED`, `ETEBASE_MFA_ENCRYPTION_KEY`, `ETEBASE_WEBAUTHN_ORIGIN`, `ETEBASE_CALENDAR_WAKE_ORIGIN`, `SERVER_PORT`), recreate the server container:

```bash
docker compose up -d --force-recreate server
```

**Request size limits.** The server refuses a request body larger than its limit with HTTP 413 and stops reading it. A limit that is not a whole number within its allowed range stops the server at startup. A 413 can come from three places:

- An app request that fails with error code `request_too_large`: raise `ETEBASE_MAX_AUTH_REQUEST_BYTES` (sign-up, login, password change) or `ETEBASE_MAX_REQUEST_BYTES` (sync and uploads), then recreate the server container.
- A billing-link request answered with `{"detail": "Request body too large"}`: raise `ETEBASE_MAX_AUTH_REQUEST_BYTES`.
- A 413 page from your reverse proxy: raise the proxy's own limit, for example `client_max_body_size` in nginx, to at least the server limit you need.

These settings apply only to the app's sync API listed above. They do not cover the installation-owner login or the Django `/admin/` panel. They limit how many bytes the server accepts per request; they do not limit the server's total memory use.

`SUPER_USER` and `SUPER_PASS` are creation-only. When both are set, the container creates a Django admin login at startup only if no user with that username exists yet. Editing `SUPER_PASS` in `.env` and recreating the container does not change an existing user's password, and choosing a new `SUPER_USER` creates an additional login without renaming or retiring the existing one. To change an existing admin password, run the reset command against the existing username (replace `admin` with your actual admin username if it differs):

```bash
docker exec -it silentsuite-server python manage.py changepassword admin
```

See [Admin Dashboard](./admin-dashboard.md) for the admin panel itself.

The PostgreSQL values (`DATABASE_NAME`, `DATABASE_USER`, `DATABASE_PASSWORD`) are different. They initialize a fresh database the first time the PostgreSQL volume is created; an existing database keeps its stored name, user, and password regardless of what `.env` or `etebase-server.ini` later say. Changing them on an existing installation requires making the corresponding change inside PostgreSQL first, then updating `.env` and the `[database]` section of the ini to match. Recreating containers alone does not apply such a change, and the server will fail to start on a mismatched password. Never delete the database volume to apply a configuration change; that destroys every account and sync row.

## Multi-factor authentication

The self-hosted enrollment option is experimental and off by default. Once you enable it, each user can set up two-factor authentication (2FA) in **Settings → Security** in the web or desktop app. The authenticator code protects sign-in. Your password still unlocks your encrypted data.

To allow enrollment, generate an encryption key once:

```bash
openssl rand -base64 32 | tr '+/' '-_' | tr -d '='
```

Add both values to `.env`, then recreate the server container:

```bash
ETEBASE_MFA_ENROLLMENT_ENABLED=true
ETEBASE_MFA_ENCRYPTION_KEY=<generated-key>
```

`ETEBASE_MFA_ENROLLMENT_ENABLED` only controls new enrollment. Once an account has confirmed a second factor, every sign-in to it needs that factor, whatever the flag says. The server stores authenticator secrets encrypted with `ETEBASE_MFA_ENCRYPTION_KEY`, never in plaintext. Back the key up together with the database and keep it as private as the database password: restoring the database without the key leaves enrolled accounts unable to sign in. Changing the key is not supported yet, because existing secrets stay encrypted with the key that created them.

Set these values only after your installation runs a release whose `docker-compose.yml` passes them to the server. The updater accepts a target that adds them only while `.env` leaves them unset.

### Security keys for web sign-in

Security keys are experimental and off by default. They offer another way to finish sign-in after the password. Users still need an authenticator app or recovery code to manage keys. A security key alone cannot recover the account.

Upgrade first. Once Compose passes `ETEBASE_WEBAUTHN_ORIGIN` to the server, set it in `.env` and recreate the server container. Choose the exact origin users open in their browser.

| Where users open the web app | Setting | Relying party ID |
| --- | --- | --- |
| Hosted web app with your API at `https://sync.example.org` | `ETEBASE_WEBAUTHN_ORIGIN=https://app.silentsuite.io` | `app.silentsuite.io` |
| Your web app and API at the same origin | `ETEBASE_WEBAUTHN_ORIGIN=https://cloud.example.org` | `cloud.example.org` |

The hosted option relies on a domain controlled by SilentSuite. Keep the web origin in the API's CORS allowlist and forward the browser's `Origin` header unchanged. Check that the web app's Permissions Policy allows `publickey-credentials-create` and `publickey-credentials-get`.

Use one HTTPS DNS name with any nondefault browser port. Omit paths, trailing slashes and wildcards. Other web origins can still use codes. An empty or invalid setting disables all key operations and leaves authenticator and recovery codes available.

To add a key, users need an active authenticator and a compatible web client with security keys enabled under **Settings → Experimental**. Turning off `ETEBASE_MFA_ENROLLMENT_ENABLED` stops new registrations. Users can still sign in with existing keys and remove them.

Before changing hosts, warn users, verify code sign-in and let them remove obsolete keys. A new hostname requires fresh registration. A port change keeps the same relying party ID. Either change interrupts pending key requests.

To roll back, clear the origin on every server and verify code sign-in. Keep the upgraded schema, registered keys and MFA settings. Leave keys off until pending requests expire and all servers run a compatible version.

## Faster Android calendar updates

This option is experimental and off by default. Android phones normally look for calendar changes on a schedule. With this option your server can tell a phone that one of its calendars changed, through an [ntfy](https://ntfy.sh) server that you choose. The phone then runs a normal sync. Android can still delay that sync to save battery.

Upgrade first. Then set the ntfy server in `.env` and recreate the server container:

```bash
ETEBASE_CALENDAR_WAKE_ORIGIN=https://push.example.org
```

Use `https://` and a lowercase domain name, without a port, path or trailing slash. Any other value stops the server at startup.

**What you need**

- An ntfy server that is reachable on port 443 with a valid certificate. The name must resolve only to public addresses, including one IPv4 address, also from inside your own network. SilentSuite refuses a name that resolves to a private address.
- If your ntfy server denies anonymous access, allow anonymous writes to topics that start with `up`.
- A SilentSuite Android version that offers the option, and the ntfy app on the phone with this server set as its default server. Exclude the ntfy app from battery optimization.

The feature is being tested with ntfy server 2.38.4 and ntfy for Android 1.25.2. All users of your SilentSuite server use the same ntfy server. Each phone can register up to 200 calendars, each user up to 5 phones and each server up to 200 phones.

**Who learns what**

- Your SilentSuite server stores which collections the phone syncs as calendars, and the phone's push address. It still cannot read their names or contents.
- The ntfy server sees the push address, your server's IP address and when a change was announced. The message is encrypted for the phone and names no account, calendar or event.

To turn it off for everyone, clear the setting and recreate the server container. The server then deletes all registered push addresses. If you go back to an older release instead, that release ignores them.

If updates do not arrive, look for `calendar_wake=` in the server log:

| Log entry | Meaning |
|---|---|
| `private_origin` | The ntfy name resolves to a private address, or to no public IPv4 address. |
| `unreachable` | The ntfy server did not answer in time, refused the connection, redirected or was overloaded. |
| `rejected` | The ntfy server refused a message. Check its access rules. |

## Advanced Variables

These have sensible defaults and rarely need changing:

| Variable | Default | Description |
|---|---|---|
| `DATABASE_NAME` | `silentsuite` | PostgreSQL database name. Must match `name` in the `[database]` section of `etebase-server.ini`. |
| `DATABASE_USER` | `silentsuite` | PostgreSQL username. Must match `user` in the `[database]` section of `etebase-server.ini`. |
| `PROXY_NETWORK` | unset | Recorded by the installer when you name a Docker reverse-proxy network. The network itself is wired by the generated `docker-compose.override.yml`. |

To allow the SilentSuite desktop app to connect when you set your own `CORS_ALLOWED_ORIGINS`, add `silentsuite-desktop://app` to the sync server’s comma-separated list.

## Host Settings: `etebase-server.ini`

The domain the server accepts and the database connection are read from `etebase-server.ini`, mounted read-only at `/etc/etebase-server/etebase-server.ini` inside the container. The installer writes the domain you entered into `[allowed_hosts]`. There is no `ALLOWED_HOSTS` or `DOMAIN` variable in `.env`; setting one has no effect.

```ini
[allowed_hosts]
allowed_host1 = sync.example.com
allowed_host2 = localhost
```

To change the domain, edit this section (add `allowed_hostN = your.domain`) and restart the server:

```bash
docker compose restart server
```

## Example .env

Replace both image placeholders with the values from the verified `server-image.json`. Keep the `sha256:` prefix in `indexDigest`.

```bash
SILENTSUITE_SERVER_IMAGE=<imageRepository>@<indexDigest>
SERVER_PORT=3735
TRUSTED_PROXY_IPS=127.0.0.1,docker-gateway
DATABASE_PASSWORD=<generated>
SUPER_USER=admin
SUPER_PASS=<generated>
ETEBASE_DISABLE_SIGNUP=false
ETEBASE_BOOTSTRAP_ADMIN_TOKEN=<generated>
ETEBASE_DISABLE_DJANGO_ADMIN=true
```

## Security

The `.env` file contains secrets. Restrict its permissions:

```bash
chmod 600 .env
```

Never commit `.env` to version control. It is already listed in `.gitignore`.
