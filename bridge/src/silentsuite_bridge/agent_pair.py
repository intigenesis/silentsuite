"""One-shot DAV pairing without a Bridge account or a local listener."""

import json
import os
import re
import secrets
import stat
import sys
import time
from contextlib import contextmanager, nullcontext
from datetime import datetime
from http.client import HTTPSConnection
from pathlib import Path
from urllib.parse import urlsplit
from uuid import UUID

from appdirs import user_data_dir

from . import config, tls
from .operator_output import stdout_is_interactive

_USAGE = """Usage: silentsuite-bridge agent pair --label NAME [--access read_only|read_write]
       [--kinds events,tasks,contacts,notes] [--server HTTPS_ORIGIN]
       [--web-origin HTTPS_ORIGIN] [--handoff-file PATH]"""
_HELP = """Request a separate DAV login. The owner chooses which collections to share.
Access defaults to read_only. Use --kinds to limit the kinds you can request.
Use --web-origin to require a specific web app for approval.
With redirected output, supply a new --handoff-file in a private directory.
Send only the code, settings URL and deadline to the owner over a trusted channel.
Keep the saved login private.
https://docs.silentsuite.io/user-guide/external-sharing#connect-an-ai-agent"""
_RECOVERY = "Check External sharing and revoke any matching share before pairing again."
_API = "/api/v1/outbound-caldav/pairings"
_SETTINGS = "/settings/external-sharing"
_HOMES = {"events": "calendars", "tasks": "calendars", "contacts": "addressbooks", "notes": "notes"}
_SECRET = re.compile(r"[A-Za-z0-9_-]{43}")
_CODE = re.compile(r"[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}")
_LIMIT = 8192


def _origin(value):
    if not re.fullmatch(r"https://(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(?::[0-9]{1,5})?/?", value):
        raise ValueError
    parsed = urlsplit(value)
    if parsed.port == 0:
        raise ValueError
    if ":" not in parsed.hostname and not all(
        re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
        for label in parsed.hostname.split(".")
    ):
        raise ValueError
    return value.removesuffix("/")


def _options(args):
    if args[:1] != ["pair"] or len(args) % 2 != 1:
        raise ValueError
    options = {}
    for key, value in zip(args[1::2], args[2::2], strict=True):
        if key not in ("--label", "--access", "--kinds", "--server", "--web-origin", "--handoff-file"):
            raise ValueError
        if key in options or not value or value.startswith("-"):
            raise ValueError
        options[key] = value
    label = options.get("--label", "")
    access = options.get("--access", "read_only")
    if not 1 <= len(label) <= 64 or not label.isprintable() or label != label.strip():
        raise ValueError
    if access not in ("read_only", "read_write"):
        raise ValueError
    request = {"label": label, "accessLevel": access}
    if "--kinds" in options:
        kinds = options["--kinds"].split(",")
        if len(set(kinds)) != len(kinds) or not set(kinds) <= _HOMES.keys():
            raise ValueError
        request["kinds"] = kinds
    server = _origin(options.get("--server", config.ETEBASE_STARTUP_SERVER_URL))
    web = _origin(options["--web-origin"]) if "--web-origin" in options else None
    handoff = Path(options["--handoff-file"]).absolute() if "--handoff-file" in options else None
    return server, web, request, handoff


def _unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError
    return result


def _post(server, path, body, deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError
    connection = HTTPSConnection(urlsplit(server).netloc, timeout=min(10, remaining), context=tls.https_context())
    try:
        connection.request("POST", path, body=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
        response = connection.getresponse()
        raw = response.read(_LIMIT + 1)
        if len(raw) > _LIMIT or response.length not in (0, None) or time.monotonic() >= deadline:
            raise ValueError
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique_object)
        return response.status, data, response.getheader("Retry-After")
    finally:
        connection.close()


def _challenge(data, web):
    if set(data) != {"userCode", "verificationUrl", "expiresAt", "expiresIn", "interval", "pollSecret"}:
        raise ValueError
    url = data["verificationUrl"]
    if not url.endswith(_SETTINGS) or url != _origin(url.removesuffix(_SETTINGS)) + _SETTINGS:
        raise ValueError
    if web and url != web + _SETTINGS:
        raise ValueError
    if not _CODE.fullmatch(data["userCode"]) or not _SECRET.fullmatch(data["pollSecret"]):
        raise ValueError
    if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?Z", data["expiresAt"]):
        raise ValueError
    datetime.fromisoformat(data["expiresAt"])
    for key, expected in (("expiresIn", 600), ("interval", 5)):
        if type(data[key]) is not int or data[key] != expected:
            raise ValueError
    return {key: data[key] for key in ("userCode", "verificationUrl", "expiresAt")}


def _validate_login(data, server, request):
    if set(data) != {"username", "password", "davUrl", "accessLevel", "collections"}:
        raise ValueError
    if not _SECRET.fullmatch(data["username"]) or not _SECRET.fullmatch(data["password"]):
        raise ValueError
    if data["davUrl"] != server + "/outbound-caldav/":
        raise ValueError
    if data["accessLevel"] not in ("read_only", request["accessLevel"]):
        raise ValueError
    sources = data["collections"]
    if not isinstance(sources, list) or not 1 <= len(sources) <= 8:
        raise ValueError
    grant = UUID(sources[0]["davPath"].split("/")[3])
    if grant.version != 4:
        raise ValueError
    for position, source in enumerate(sources, 1):
        kind = source["kind"]
        if set(source) != {"kind", "davPath"} or kind not in request.get("kinds", _HOMES):
            raise ValueError
        # The single-calendar form predates support for mixed collections.
        folder = "full" if kind == "events" and len(sources) == 1 else f"{kind}-{position}"
        if source["davPath"] != f"/outbound-caldav/{_HOMES[kind]}/{grant}/{folder}/":
            raise ValueError


def _check_directory(directory, create):
    # Check each component before descending. Only the private leaf may
    # hold files. On Windows the profile supplies the access controls.
    if not directory.is_absolute() or ".." in directory.parts or not str(directory).isprintable():
        raise ValueError
    if os.name == "nt" and directory.drive.startswith("\\"):
        raise ValueError
    for part in (*reversed(directory.parents), directory):
        try:
            info = part.lstat()
        except FileNotFoundError:
            if not create:
                raise
            part.mkdir(mode=0o700)
            info = part.lstat()
        if not stat.S_ISDIR(info.st_mode):
            raise ValueError
        if os.name == "nt":
            if info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
                raise ValueError
        elif part == directory:
            if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
                raise ValueError
        elif info.st_uid not in (0, os.getuid()) or (info.st_mode & 0o022 and not info.st_mode & stat.S_ISVTX):
            raise ValueError


def _is_reserved(path):
    # Python 3.15 removed Path.is_reserved(); os.path.isreserved() replaces it
    # from 3.13 on Windows. Like the old check, look at the file name only (the
    # parent directory was checked above). Keep the fallback for 3.12 source installs.
    isreserved = getattr(os.path, "isreserved", None)
    return isreserved(path.name) if isreserved else path.is_reserved()


@contextmanager
def _private_file(path, *, transient=False):
    """Preflight before starting, then publish a complete file without replacing anything."""
    _check_directory(path.parent, create=not transient)
    if os.name == "nt" and (_is_reserved(path) or ":" in path.name):
        raise ValueError
    if path.name in ("", "..") or os.path.lexists(path):
        raise FileExistsError
    temp = path.with_name(f".{secrets.token_hex(16)}.tmp")
    fd = os.open(temp, os.O_CREAT | os.O_EXCL | os.O_WRONLY | getattr(os, "O_BINARY", 0), 0o600)
    identity = None
    saved = False
    try:
        with os.fdopen(fd, "wb") as stream:
            identity = os.fstat(fd)

            def save(payload):
                nonlocal saved
                stream.write(json.dumps(payload).encode() + b"\n")
                stream.flush()
                os.fsync(stream.fileno())
                stream.close()
                if os.name == "nt":
                    os.rename(temp, path)  # Windows refuses an existing destination.
                else:
                    os.link(temp, path)
                    temp.unlink()
                    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
                    try:
                        os.fsync(directory)
                    finally:
                        os.close(directory)
                saved = True

            yield save
    finally:
        cleanup = (temp, path) if transient or not saved else (temp,)
        for candidate in cleanup:
            try:
                if identity is not None and os.path.samestat(identity, candidate.lstat()):
                    candidate.unlink()
            except FileNotFoundError:
                pass


def _fail(message):
    print(message, file=sys.stderr)
    return 1


def _pair(server, web, request, handoff):
    folder = Path(user_data_dir("silentsuite-agent", "silentsuite")) / "shares"
    target = folder / f"{secrets.token_hex(16)}.json"
    with _private_file(target) as save_login, (
        _private_file(handoff, transient=True) if handoff else nullcontext()
    ) as save_challenge:
        deadline = time.monotonic() + 600
        status, start, _ = _post(server, _API, request, deadline)
        if status == 404:
            return _fail("Agent pairing is disabled or unsupported on this server.")
        if status != 201:
            return _fail("Could not start pairing.")
        challenge = _challenge(start, web)
        if save_challenge:
            save_challenge(challenge)
        else:
            print(f"Code: {challenge['userCode']}\nOpen: {challenge['verificationUrl']}\n"
                  f"Expires: {challenge['expiresAt']}", flush=True)

        delay = start["interval"]
        while time.monotonic() + delay < deadline:
            time.sleep(delay)
            if time.monotonic() >= deadline:
                break
            status, data, retry = _post(server, _API + "/poll", {"pollSecret": start["pollSecret"]}, deadline)
            if status == 200:
                _validate_login(data, server, request)
                save_login(data)
                if not handoff:
                    print(f"Access: {data['accessLevel']}\nDAV: {data['davUrl']}")
                    for source in data["collections"]:
                        print(f"{source['kind']}: {server}{source['davPath']}")
                    print("Login saved to ", end="")
                print(target, flush=True)
                return 0
            if status == 403 and data == {"code": "access_denied"}:
                return _fail("The owner denied this request.")
            if status == 410 and data == {"code": "invalid_or_expired"}:
                return _fail("Pairing is invalid or expired. " + _RECOVERY)
            if status == 404:
                return _fail("Agent pairing is disabled or unsupported on this server. " + _RECOVERY)
            pending = {202: "authorization_pending", 429: "rate_limited", 503: "unavailable"}
            if status not in pending or data != {"code": pending[status]} or not re.fullmatch(r"[0-9]+", retry or ""):
                raise ValueError
            delay = max(start["interval"], int(retry))
        return _fail("Pairing expired before the next poll. " + _RECOVERY)


def main(args):
    if args in (["--help"], ["-h"], ["pair", "--help"], ["pair", "-h"]):
        print(_USAGE, _HELP, sep="\n\n")
        return 0
    try:
        server, web, request, handoff = _options(args)
    except ValueError:
        print(_USAGE, file=sys.stderr)
        return 2
    if not handoff and not stdout_is_interactive():
        print("Redirected output requires --handoff-file in a private directory.", file=sys.stderr)
        return 2
    try:
        return _pair(server, web, request, handoff)
    except KeyboardInterrupt:
        print("Pairing interrupted. " + _RECOVERY, file=sys.stderr)
        return 130
    except Exception:
        # Even exception text can contain a response body or a private path.
        return _fail("Could not complete pairing. " + _RECOVERY)
