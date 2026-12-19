"""Opt-in setup from environment variables (ETEBASE_SELF_HOST_SETUP=true).

The entrypoint step runs against temporary folders with a fake database connection; the
settings cases load the real settings module in a fresh interpreter, like
test_settings_sendfile_root.py. The image boot (arbitrary UID, real PostgreSQL) is covered
by scripts/self-host-image-smoke.sh.
"""

from __future__ import annotations

import json
import os
import re
import stat
import subprocess
import sys
from pathlib import Path

import pytest

from etebase_server import self_host_setup as setup
from etebase_server.self_host_setup import SetupError

SERVER_DIR = Path(__file__).resolve().parents[1]
HEX64 = re.compile(r"[0-9a-f]{64}")


class FakeConnection:
    def __init__(self, initialised: bool):
        self.initialised = initialised
        self.closed = False

    def cursor(self):
        connection = self

        class Cursor:
            def __enter__(self):
                return self

            def __exit__(self, *exc):
                return False

            def execute(self, query, params):
                assert params == ("myauth_user",)

            def fetchone(self):
                return (connection.initialised,)

        return Cursor()

    def close(self):
        self.closed = True


@pytest.fixture
def data(tmp_path) -> Path:
    folder = tmp_path / "data"
    folder.mkdir()
    return folder


def _environ(data: Path, **extra) -> dict:
    environ = {
        "ETEBASE_SELF_HOST_SETUP": "true",
        "ETEBASE_DB_HOST": "silentsuite-postgres",
        "ETEBASE_DB_NAME": "silentsuite",
        "ETEBASE_DB_USER": "silentsuite",
        "ETEBASE_DB_PASSWORD": "synthetic-db-password",
        "ETEBASE_ALLOWED_HOSTS": "*",
        "ETEBASE_SECRET_FILE": str(data / "secret.txt"),
        "ETEBASE_CREDENTIALS_DIR": str(data / "credentials"),
        "DJANGO_STATIC_ROOT": str(data / "static"),
        "DJANGO_MEDIA_ROOT": str(data / "media"),
    }
    environ.update(extra)
    return environ


def _run(data: Path, initialised: bool = False, **extra) -> list:
    lines = []
    setup.run(_environ(data, **extra), connect=lambda database: FakeConnection(initialised), log=lines.append)
    return lines


def _files(data: Path) -> dict:
    return {
        "secret": data / "secret.txt",
        "owner": data / "credentials" / "owner-password",
        "signing": data / "credentials" / "registration-signing",
    }


def test_switch_is_explicit():
    assert not setup.enabled({})
    assert not setup.enabled({"ETEBASE_SELF_HOST_SETUP": "false"})
    assert setup.enabled({"ETEBASE_SELF_HOST_SETUP": "True"})


def test_first_start_generates_private_distinct_files_and_later_starts_keep_them(data):
    lines = _run(data)

    files = _files(data)
    values = {}
    for name, path in files.items():
        assert stat.S_IMODE(path.stat().st_mode) == 0o600
        values[name] = path.read_text().rstrip("\n")
        assert HEX64.fullmatch(values[name])
    assert len(set(values.values())) == 3
    assert stat.S_IMODE((data / "credentials").stat().st_mode) == 0o700
    assert (data / "static").is_dir() and (data / "media").is_dir()
    log = "\n".join(lines)
    for value in values.values():
        assert value not in log
    assert str(files["owner"]) in log

    # A later start against the now initialised database keeps every value.
    _run(data, initialised=True)
    assert {name: path.read_text().rstrip("\n") for name, path in files.items()} == values


def test_kept_files_are_made_private(data):
    _run(data)
    owner = _files(data)["owner"]
    owner.chmod(0o644)

    _run(data, initialised=True)

    assert stat.S_IMODE(owner.stat().st_mode) == 0o600


@pytest.mark.parametrize("missing", ["secret", "owner", "signing"])
def test_refuses_when_database_exists_and_a_credential_is_missing(data, missing):
    _run(data)
    files = _files(data)
    files[missing].unlink()
    before = {name: path.read_bytes() for name, path in files.items() if path.exists()}

    with pytest.raises(SetupError, match="already holds SilentSuite data.*Nothing was changed"):
        _run(data, initialised=True)

    assert not files[missing].exists()
    assert {name: path.read_bytes() for name, path in files.items() if path.exists()} == before


def test_refuses_an_invalid_credential_next_to_an_existing_database(data):
    _run(data)
    _files(data)["owner"].write_text("not-hex\n")

    with pytest.raises(SetupError, match="owner-password is missing or invalid"):
        _run(data, initialised=True)


def test_a_new_database_regenerates_only_the_missing_credential(data):
    _run(data)
    files = _files(data)
    kept = files["owner"].read_text()
    files["signing"].unlink()

    _run(data, initialised=False)

    assert files["owner"].read_text() == kept
    assert HEX64.fullmatch(files["signing"].read_text().rstrip("\n"))


def test_refuses_equal_credentials(data):
    _run(data)
    files = _files(data)
    files["signing"].write_text(files["owner"].read_text())

    with pytest.raises(SetupError, match="must all differ"):
        _run(data, initialised=True)


def test_refuses_a_symbolic_link_instead_of_a_credential(data, tmp_path):
    _run(data)
    target = tmp_path / "elsewhere"
    target.write_text("a" * 64 + "\n")
    owner = _files(data)["owner"]
    owner.unlink()
    owner.symlink_to(target)

    with pytest.raises(SetupError, match="links are refused"):
        _run(data, initialised=False)

    assert owner.is_symlink() and target.read_text() == "a" * 64 + "\n"


def test_refuses_a_hard_linked_credential(data, tmp_path):
    _run(data)
    os.link(_files(data)["secret"], tmp_path / "second-name")

    with pytest.raises(SetupError, match="links are refused"):
        _run(data, initialised=True)


@pytest.mark.parametrize("folder", ["credentials", "media", "static"])
def test_refuses_a_symbolic_link_instead_of_a_folder(data, tmp_path, folder):
    target = tmp_path / "elsewhere"
    target.mkdir()
    (data / folder).symlink_to(target)

    with pytest.raises(SetupError, match="not a plain folder"):
        _run(data)

    assert list(target.iterdir()) == []


@pytest.mark.skipif(os.geteuid() == 0, reason="root can write anywhere")
def test_explains_a_folder_this_user_cannot_write(data):
    (data / "credentials").mkdir(mode=0o500)
    try:
        with pytest.raises(SetupError, match=r"not writable.*chown -R"):
            _run(data)
    finally:
        (data / "credentials").chmod(0o700)


def test_refuses_signup_credentials_from_the_environment(data):
    with pytest.raises(SetupError, match="unset ETEBASE_OWNER_PASSWORD"):
        _run(data, ETEBASE_OWNER_PASSWORD="b" * 64)


def test_database_settings_from_environment(tmp_path):
    environ = _environ(tmp_path, ETEBASE_DB_PORT="5433")
    assert setup.database_from_env(environ) == {
        "ENGINE": "django.db.backends.postgresql",
        "HOST": "silentsuite-postgres",
        "PORT": "5433",
        "NAME": "silentsuite",
        "USER": "silentsuite",
        "PASSWORD": "synthetic-db-password",
    }

    password_file = tmp_path / "db-password"
    password_file.write_text("from-a-file\n")
    environ = _environ(tmp_path, ETEBASE_DB_PASSWORD="", ETEBASE_DB_PASSWORD_FILE=str(password_file))
    database = setup.database_from_env(environ)
    assert database["PASSWORD"] == "from-a-file" and database["PORT"] == "5432"


@pytest.mark.parametrize(
    "change, message",
    [
        ({"ETEBASE_DB_HOST": ""}, "Missing database settings: ETEBASE_DB_HOST"),
        ({"ETEBASE_DB_PASSWORD": ""}, "Missing database settings: ETEBASE_DB_PASSWORD"),
        ({"ETEBASE_DB_PASSWORD_FILE": "/nonexistent"}, "not both"),
        ({"ETEBASE_DB_PORT": "70000"}, "port number"),
    ],
)
def test_database_settings_are_checked(tmp_path, change, message):
    with pytest.raises(SetupError, match=message):
        setup.database_from_env(_environ(tmp_path, **change))


def test_database_password_never_appears_in_errors(tmp_path):
    with pytest.raises(SetupError) as raised:
        setup.database_from_env(_environ(tmp_path, ETEBASE_DB_PORT="x"))
    assert "synthetic-db-password" not in str(raised.value)


class Clock:
    def __init__(self):
        self.now = 0.0
        self.sleeps = []

    def time(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


def test_waits_for_the_database_with_a_bounded_backoff():
    clock = Clock()
    attempts = []

    def connect():
        attempts.append(clock.now)
        if len(attempts) < 4:
            raise ConnectionRefusedError("connection refused")
        return "connected"

    lines = []
    result = setup.wait_for_database(connect, 300, "db:5432", sleep=clock.sleep, clock=clock.time, log=lines.append)

    assert result == "connected"
    assert clock.sleeps == [1.0, 2.0, 4.0]
    assert all("waiting for PostgreSQL at db:5432" in line for line in lines)


def test_gives_up_waiting_for_the_database_after_the_timeout():
    clock = Clock()

    def connect():
        raise ConnectionRefusedError("connection refused")

    with pytest.raises(SetupError, match=r"db:5432 did not answer within 30 s \(connection refused\)"):
        setup.wait_for_database(connect, 30, "db:5432", sleep=clock.sleep, clock=clock.time, log=lambda line: None)

    assert clock.now == 30
    assert max(clock.sleeps) == 10.0


def test_a_failed_wait_writes_no_credentials(data):
    def connect(database):
        raise ConnectionRefusedError("connection refused")

    with pytest.raises(SetupError, match="did not answer within 0 s"):
        setup.run(_environ(data, ETEBASE_DB_WAIT_SECONDS="0"), connect=connect, log=lambda line: None)

    assert not any(path.exists() for path in _files(data).values())


# Settings in a fresh interpreter: environment keys that would leak in from the test run.
_SCRUBBED_ENV = (
    "DJANGO_MEDIA_ROOT", "DJANGO_STATIC_ROOT", "DJANGO_SETTINGS_MODULE", "ETEBASE_EASY_CONFIG_PATH",
    "ETEBASE_DB_PATH", "PYTHONPATH", "ETEBASE_OWNER_PASSWORD", "ETEBASE_REGISTRATION_TOKEN",
)

_PROBE = """
import json
from django.conf import settings
db = settings.DATABASES["default"]
print(json.dumps({
    "engine": db["ENGINE"], "host": db.get("HOST"), "name": db["NAME"],
    "allowed_hosts": settings.ALLOWED_HOSTS, "secret_key": settings.SECRET_KEY,
    "owner_password": settings.ETEBASE_OWNER_PASSWORD,
    "registration_token": settings.ETEBASE_REGISTRATION_TOKEN,
    "media_root": settings.MEDIA_ROOT, "sendfile_root": settings.SENDFILE_ROOT,
    "signup_mode": settings.ETEBASE_SIGNUP_MODE,
}))
"""


def _settings(tmp_path: Path, environ: dict) -> subprocess.CompletedProcess:
    env = {k: v for k, v in os.environ.items() if k not in _SCRUBBED_ENV and not k.startswith("ETEBASE_DB_")}
    env["DJANGO_SETTINGS_MODULE"] = "etebase_server.settings"
    env["PYTHONPATH"] = str(SERVER_DIR)
    env.update(environ)
    cwd = tmp_path / "cwd"
    cwd.mkdir(exist_ok=True)
    return subprocess.run(
        [sys.executable, "-c", _PROBE], cwd=str(cwd), env=env, capture_output=True, text=True, timeout=60, check=False
    )


def test_settings_read_the_environment_and_generated_files(data, tmp_path):
    _run(data)
    files = _files(data)

    completed = _settings(tmp_path, _environ(data, ETEBASE_ALLOWED_HOSTS="cloud.example, localhost"))

    assert completed.returncode == 0, completed.stderr[-4000:]
    result = json.loads(completed.stdout.strip().splitlines()[-1])
    assert result == {
        "engine": "django.db.backends.postgresql",
        "host": "silentsuite-postgres",
        "name": "silentsuite",
        "allowed_hosts": ["cloud.example", "localhost"],
        "secret_key": files["secret"].read_text().strip(),
        "owner_password": files["owner"].read_text().strip(),
        "registration_token": files["signing"].read_text().strip(),
        "media_root": str(data / "media"),
        "sendfile_root": str(data / "media"),
        "signup_mode": "owner",
    }


def test_settings_never_generate_a_missing_credential(data, tmp_path):
    _run(data)
    _files(data)["owner"].unlink()

    completed = _settings(tmp_path, _environ(data))

    assert completed.returncode != 0
    assert "owner-password is missing or invalid" in completed.stderr
    assert not _files(data)["owner"].exists()


def test_without_the_switch_the_environment_database_is_ignored(data, tmp_path):
    # Without the switch the key file comes from the configuration file, as before.
    ini = tmp_path / "etebase-server.ini"
    ini.write_text(f"[global]\nsecret_file = {tmp_path / 'ini-secret.txt'}\n")
    environ = _environ(
        data, ETEBASE_SELF_HOST_SETUP="", ETEBASE_DB_PATH=str(tmp_path / "unused.sqlite3"), ETEBASE_EASY_CONFIG_PATH=str(ini)
    )

    completed = _settings(tmp_path, environ)

    assert completed.returncode == 0, completed.stderr[-4000:]
    result = json.loads(completed.stdout.strip().splitlines()[-1])
    assert result["engine"] == "django.db.backends.sqlite3"
    assert result["owner_password"] == ""
    assert result["allowed_hosts"] == []
    assert not any(path.exists() for path in _files(data).values())
