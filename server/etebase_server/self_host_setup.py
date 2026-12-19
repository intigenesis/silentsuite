"""Opt-in setup from environment variables, for packages that can only pass variables and volumes.

With ETEBASE_SELF_HOST_SETUP=true the server image needs no configuration file, no init
container and no shell script around it:

- settings.py takes the database, allowed hosts and file locations from the environment
  (``settings_from_env``) and reads the generated credentials from files (``read_value``);
- the image entrypoint runs ``python -m etebase_server.self_host_setup`` before migrations.
  It waits for PostgreSQL, then keeps or generates the server key, the installation (owner)
  password and the registration signing key, with the same refusal rules as the package
  init scripts: never follow a link, never replace a credential next to an existing
  database, all values distinct.

Without the switch nothing in this module runs, so existing deployments are unchanged.
This module only uses the standard library at import time: settings.py imports it, and
psycopg2 is imported only by the entrypoint step.
"""

from __future__ import annotations

import os
import re
import secrets
import stat
import sys
import time

SWITCH = "ETEBASE_SELF_HOST_SETUP"
OWNER_PASSWORD = "owner-password"
REGISTRATION_SIGNING = "registration-signing"
# Credentials the package scripts generate today, as 64 lowercase hex characters.
HEX_VALUE = re.compile(r"[0-9a-f]{64}\n?")
MAX_READ = 200
DEFAULT_WAIT_SECONDS = 300
# Present once SilentSuite's migrations have run against this database.
ACCOUNT_TABLE = "myauth_user"


class SetupError(Exception):
    """A configuration or data problem the operator has to fix. Never carries a secret value."""


def enabled(environ=os.environ) -> bool:
    return environ.get(SWITCH, "").lower() in ("true", "1", "yes")


def paths(environ=os.environ) -> dict:
    # Everything the server writes lives under the one /data volume, so the image runs
    # under any UID that owns that folder (for example Unraid's 99:100).
    return {
        "secret_file": environ.get("ETEBASE_SECRET_FILE") or "/data/secret.txt",
        "credentials_dir": environ.get("ETEBASE_CREDENTIALS_DIR") or "/data/credentials",
        "static_root": environ.get("DJANGO_STATIC_ROOT") or "/data/static",
        "media_root": environ.get("DJANGO_MEDIA_ROOT") or "/data/media",
    }


def _read_password_file(path: str) -> str:
    try:
        with open(path, encoding="utf-8") as handle:
            value = handle.read(4097)
    except (OSError, UnicodeError):
        raise SetupError(f"ETEBASE_DB_PASSWORD_FILE {path} cannot be read.") from None
    value = value.rstrip("\r\n")
    if not value or len(value) > 4096:
        raise SetupError(f"ETEBASE_DB_PASSWORD_FILE {path} is empty or too long.")
    return value


def database_from_env(environ=os.environ) -> dict:
    missing = [name for name in ("ETEBASE_DB_HOST", "ETEBASE_DB_NAME", "ETEBASE_DB_USER") if not environ.get(name)]
    password = environ.get("ETEBASE_DB_PASSWORD", "")
    password_file = environ.get("ETEBASE_DB_PASSWORD_FILE", "")
    if password and password_file:
        raise SetupError("Set ETEBASE_DB_PASSWORD or ETEBASE_DB_PASSWORD_FILE, not both.")
    if password_file:
        password = _read_password_file(password_file)
    if not password:
        missing.append("ETEBASE_DB_PASSWORD")
    if missing:
        raise SetupError("Missing database settings: " + ", ".join(missing) + ".")
    port = environ.get("ETEBASE_DB_PORT") or "5432"
    if not re.fullmatch(r"[0-9]{1,5}", port) or not 1 <= int(port) <= 65535:
        raise SetupError("ETEBASE_DB_PORT must be a port number.")
    return {
        "ENGINE": "django.db.backends.postgresql",
        "HOST": environ["ETEBASE_DB_HOST"],
        "PORT": port,
        "NAME": environ["ETEBASE_DB_NAME"],
        "USER": environ["ETEBASE_DB_USER"],
        "PASSWORD": password,
    }


def allowed_hosts_from_env(environ=os.environ) -> list:
    hosts = [host.strip() for host in environ.get("ETEBASE_ALLOWED_HOSTS", "").split(",") if host.strip()]
    if not hosts:
        raise SetupError("ETEBASE_ALLOWED_HOSTS is empty. Set the host names the server answers to (or *).")
    return hosts


def read_value(path: str):
    """The file's bytes (at most MAX_READ + 1), or None when it does not exist.

    Refuses links, hard-linked files and anything that is not a regular file, like the
    package init scripts, and tightens a readable file to 0600.
    """
    try:
        descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return None
    except OSError:
        raise SetupError(f"{path} is not a plain file (links are refused). Restore the folder from your backup.") from None
    with os.fdopen(descriptor, "rb") as handle:
        info = os.fstat(handle.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
            raise SetupError(f"{path} is not a plain file (links are refused). Restore the folder from your backup.")
        if stat.S_IMODE(info.st_mode) & 0o077:
            try:
                os.fchmod(handle.fileno(), 0o600)
            except OSError:
                raise SetupError(f"{path} is readable by others and cannot be made private.") from None
        return handle.read(MAX_READ + 1)


def hex_value(raw):
    """A generated credential, or None when missing or not 64 lowercase hex characters."""
    if raw is None:
        return None
    try:
        text = raw.decode("ascii")
    except UnicodeError:
        return None
    return text.rstrip("\n") if HEX_VALUE.fullmatch(text) else None


def secret_key_value(raw):
    """The Django key file: 64 hex when generated here; a kept file from another setup may differ."""
    if raw is None or len(raw) > MAX_READ:
        return None
    try:
        text = raw.decode("ascii").strip()
    except UnicodeError:
        return None
    return text or None


def read_credential(path: str, kind=hex_value) -> str:
    """For settings.py: the value, or a configuration error. Settings never generate anything."""
    value = kind(read_value(path))
    if value is None:
        raise SetupError(f"{path} is missing or invalid. The image entrypoint creates it on first start.")
    return value


def settings_from_env(environ=os.environ) -> dict:
    if environ.get("ETEBASE_OWNER_PASSWORD") or environ.get("ETEBASE_REGISTRATION_TOKEN"):
        raise SetupError(
            f"{SWITCH} keeps the installation password and signing key in files; "
            "unset ETEBASE_OWNER_PASSWORD and ETEBASE_REGISTRATION_TOKEN."
        )
    locations = paths(environ)
    credentials = locations["credentials_dir"]
    return {
        "database": database_from_env(environ),
        "allowed_hosts": allowed_hosts_from_env(environ),
        **locations,
        "secret_key": read_credential(locations["secret_file"], secret_key_value),
        "owner_password": read_credential(os.path.join(credentials, OWNER_PASSWORD)),
        "registration_token": read_credential(os.path.join(credentials, REGISTRATION_SIGNING)),
    }


def prepare_folder(path: str) -> None:
    """Create a missing folder (0700); refuse links; say clearly when this user cannot write."""
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        try:
            os.mkdir(path, 0o700)
        except OSError as error:
            raise SetupError(f"Cannot create {path} ({error.strerror}). {_ownership_hint(os.path.dirname(path))}") from None
        info = os.lstat(path)
    if not stat.S_ISDIR(info.st_mode):
        raise SetupError(f"{path} is not a plain folder (links are refused). Restore the folder from your backup.")
    if not os.access(path, os.W_OK | os.X_OK):
        raise SetupError(f"{path} is not writable. {_ownership_hint(path)}")


def _ownership_hint(path: str) -> str:
    return (
        f"The server runs as user {os.getuid()}:{os.getgid()}; give it the host folder mounted at {path} "
        f"(for example chown -R {os.getuid()}:{os.getgid()} on that folder)."
    )


def _fsync_dir(path: str) -> None:
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def write_value(path: str, value: str) -> None:
    """Write atomically with mode 0600 through an exclusively created temporary file."""
    temporary = f"{path}.{secrets.token_hex(8)}.tmp"
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    try:
        with os.fdopen(descriptor, "w", encoding="ascii") as handle:
            handle.write(value + "\n")
            handle.flush()
            os.fchmod(handle.fileno(), 0o600)
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except BaseException:
        if os.path.lexists(temporary):
            os.unlink(temporary)
        raise
    _fsync_dir(os.path.dirname(path) or ".")


def wait_for_database(connect, timeout: float, describe: str, retry_on=(Exception,), sleep=time.sleep, clock=time.monotonic, log=print):
    """Connect, retrying with a doubling delay (1 s up to 10 s) until `timeout` seconds have passed.

    Unraid has no start order guarantee and PostgreSQL may still be initialising on first
    install, so the server waits here instead of relying on restart loops.
    """
    deadline = clock() + timeout
    delay = 1.0
    while True:
        try:
            return connect()
        except retry_on as error:
            reason = (str(error).strip().splitlines() or [type(error).__name__])[0]
            remaining = deadline - clock()
            if remaining <= 0:
                raise SetupError(f"PostgreSQL at {describe} did not answer within {int(timeout)} s ({reason}).") from None
            log(f"[setup] waiting for PostgreSQL at {describe}: {reason}")
            sleep(min(delay, remaining))
            delay = min(delay * 2, 10.0)


def database_initialised(connection) -> bool:
    with connection.cursor() as cursor:
        cursor.execute("SELECT to_regclass(%s) IS NOT NULL", (ACCOUNT_TABLE,))
        return bool(cursor.fetchone()[0])


def ensure_credentials(locations: dict, initialised: bool, log=print) -> None:
    """Keep valid credentials, generate missing ones on a new database, refuse otherwise.

    Mirrors the package init scripts: a database that SilentSuite already set up never gets
    new keys or a new installation password silently (that would lock out or confuse the
    owner and change the login salts), and the three values must all differ.
    """
    credentials = locations["credentials_dir"]
    files = {
        "secret": (locations["secret_file"], secret_key_value),
        OWNER_PASSWORD: (os.path.join(credentials, OWNER_PASSWORD), hex_value),
        REGISTRATION_SIGNING: (os.path.join(credentials, REGISTRATION_SIGNING), hex_value),
    }
    values = {name: kind(read_value(path)) for name, (path, kind) in files.items()}
    invalid = [files[name][0] for name, value in values.items() if value is None]
    if initialised and invalid:
        raise SetupError(
            "The database already holds SilentSuite data but " + ", ".join(invalid)
            + " is missing or invalid. Restore the folder from your backup. Nothing was changed."
        )
    kept = [value for value in values.values() if value is not None]
    if len(set(kept)) != len(kept):
        raise SetupError("The server key, installation password and signing key must all differ. Nothing was changed.")
    for name, (path, kind) in files.items():
        if values[name] is None:
            values[name] = secrets.token_hex(32)
            write_value(path, values[name])
            log(f"[setup] generated {path}")
    for name, (path, kind) in files.items():
        if kind(read_value(path)) != values[name]:
            raise SetupError(f"{path} could not be written.")
    if len(set(values.values())) != len(values):
        raise SetupError("The generated credentials collided; start the server again.")


def run(environ=os.environ, connect=None, retry_on=(Exception,), log=print) -> None:
    for name in ("ETEBASE_OWNER_PASSWORD", "ETEBASE_REGISTRATION_TOKEN"):
        if environ.get(name):
            raise SetupError(f"{SWITCH} keeps the installation password and signing key in files; unset {name}.")
    database = database_from_env(environ)
    allowed_hosts_from_env(environ)
    raw_wait = environ.get("ETEBASE_DB_WAIT_SECONDS") or str(DEFAULT_WAIT_SECONDS)
    if not re.fullmatch(r"[0-9]{1,4}", raw_wait):
        raise SetupError("ETEBASE_DB_WAIT_SECONDS must be a whole number of seconds (at most 9999).")
    locations = paths(environ)
    for folder in (
        os.path.dirname(locations["secret_file"]) or ".",
        locations["credentials_dir"],
        locations["static_root"],
        locations["media_root"],
    ):
        prepare_folder(folder)
    # Read (and refuse links) before touching the network, so a bad folder fails fast.
    for path in (
        locations["secret_file"],
        os.path.join(locations["credentials_dir"], OWNER_PASSWORD),
        os.path.join(locations["credentials_dir"], REGISTRATION_SIGNING),
    ):
        read_value(path)
    describe = f"{database['HOST']}:{database['PORT']}"
    connection = wait_for_database(lambda: connect(database), int(raw_wait), describe, retry_on=retry_on, log=log)
    try:
        initialised = database_initialised(connection)
    finally:
        connection.close()
    ensure_credentials(locations, initialised, log=log)
    log(
        "[setup] ready. The installation password is in "
        + os.path.join(locations["credentials_dir"], OWNER_PASSWORD)
    )


def _connect_postgres(database: dict):
    import psycopg2

    return psycopg2.connect(
        host=database["HOST"], port=database["PORT"], dbname=database["NAME"],
        user=database["USER"], password=database["PASSWORD"], connect_timeout=5,
    )


def main() -> int:
    os.umask(0o077)
    try:
        import psycopg2

        run(connect=_connect_postgres, retry_on=(psycopg2.OperationalError,), log=lambda line: print(line, flush=True))
    except SetupError as error:
        print(f"[setup] {error} Not starting.", file=sys.stderr, flush=True)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
