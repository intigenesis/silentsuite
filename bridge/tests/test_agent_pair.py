"""Recipient CLI. All responses and credentials here are synthetic."""

import json
import os
import ssl
import stat
import subprocess
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import Mock, call

import pytest

from silentsuite_bridge import __main__ as cli
from silentsuite_bridge import agent_pair as pair

SERVER = "https://dav.example.org"
WEB = "https://app.example.org"
API = "/api/v1/outbound-caldav/pairings"
ARGS = ["pair", "--label", "Desk assistant"]
START = {
    "userCode": "01234-ABCDE",
    "verificationUrl": WEB + "/settings/external-sharing",
    "pollSecret": "S" * 43,
    "expiresAt": "2030-01-02T03:04:05.000000Z",
    "expiresIn": 600,
    "interval": 5,
}
GRANT = "cef6d47f-9fbe-4096-be59-748ae8ac4ccd"
CAL = f"/outbound-caldav/calendars/{GRANT}/"
RESULT = {
    "username": "A" * 43,
    "password": "B" * 43,
    "accessLevel": "read_only",
    "davUrl": SERVER + "/outbound-caldav/",
    "collections": [{"kind": "events", "davPath": CAL + "full/"}],
}


def reply(status, body, retry=None):
    response = Mock(status=status, length=0)
    response.getheader.return_value = retry
    response.read.return_value = body if isinstance(body, bytes) else json.dumps(body).encode()
    return response


@pytest.fixture
def client(tmp_path, monkeypatch):
    tmp_path.chmod(0o700)
    folder = tmp_path.resolve() / "agent"
    monkeypatch.setattr(pair, "user_data_dir", lambda name, author: str(folder))
    monkeypatch.setattr(pair.config, "ETEBASE_STARTUP_SERVER_URL", SERVER)
    monkeypatch.setattr(pair.config, "ETEBASE_SERVER_URL", "https://other.invalid")
    monkeypatch.setattr(pair, "stdout_is_interactive", lambda: True)
    connection = Mock()
    monkeypatch.setattr(pair, "HTTPSConnection", connection)
    clock = Mock()
    clock.monotonic.return_value = 10

    def advance(seconds):
        clock.monotonic.return_value += seconds

    clock.sleep.side_effect = advance
    monkeypatch.setattr(pair, "time", clock)
    return connection


def run(monkeypatch, args):
    monkeypatch.setattr(sys, "argv", ["silentsuite-bridge", "agent", *args])
    monkeypatch.setattr(cli, "run_server", lambda: pytest.fail("started daemon"))
    monkeypatch.setattr(cli, "configure_logging", lambda: pytest.fail("started logging"))
    with pytest.raises(SystemExit) as exc:
        cli.main()
    return exc.value.code


@pytest.mark.parametrize("args", [["--help"], ["pair", "-h"], ["pair", "--help"]])
def test_command_help(monkeypatch, capsys, client, args):
    assert run(monkeypatch, args) == 0
    assert "--handoff-file" in capsys.readouterr().out
    client.assert_not_called()


@pytest.mark.parametrize("args", [
    [], ["other"], ["pair"], ARGS + ["--login"], ARGS + ["--version"], ARGS + ["--help"],
    ARGS + ["--server"], ARGS + ["--label", "unexpected"], ARGS + ["--access", "full"],
    ARGS + ["--kinds", "notes,notes"], ARGS + ["--kinds", "events,"], ARGS + ["--kinds", "unknown"],
    ["pair", "--label", "unexpected\ninput"], ["pair", "--label", "\u202e"], ["pair", "--label", "a" * 65],
    *[ARGS + ["--server", url] for url in (
        "http://host", "https://", "https://user@host", "https://a/b", "https://a?",
        "https://a#", "https://a:0", "https://a:65536", "https://a\nb", "https://a\\b",
    )],
])
def test_bad_arguments(monkeypatch, capsys, client, args):
    assert run(monkeypatch, args) == 2
    captured = capsys.readouterr()
    assert "agent pair" in captured.err and "unexpected" not in captured.err and not captured.out
    client.assert_not_called()


def test_terminal(monkeypatch, capsys, client, tmp_path):
    client.return_value.getresponse.side_effect = [
        reply(201, START), reply(202, {"code": "authorization_pending"}, "6"),
        reply(429, {"code": "rate_limited"}, "11"), reply(503, {"code": "unavailable"}, "1"),
        reply(200, RESULT),
    ]
    assert run(monkeypatch, ARGS) == 0
    assert pair.time.sleep.call_args_list == [call(5), call(6), call(11), call(5)]
    for index, request in enumerate(client.return_value.request.call_args_list):
        assert request.args == ("POST", API + ("/poll" if index else ""))
        assert request.kwargs["headers"] == {"Content-Type": "application/json"}
        assert json.loads(request.kwargs["body"]) == (
            {"pollSecret": START["pollSecret"]} if index else {"label": ARGS[-1], "accessLevel": "read_only"}
        )
    for connection in client.call_args_list:
        assert connection.args == ("dav.example.org",)
        assert connection.kwargs["context"].verify_mode == ssl.CERT_REQUIRED
        assert connection.kwargs["timeout"] == 10
    saved, = (tmp_path / "agent" / "shares").iterdir()
    assert json.loads(saved.read_text()) == RESULT and "Desk" not in saved.name
    captured = capsys.readouterr()
    assert not captured.err
    for value in (START["userCode"], START["verificationUrl"], START["expiresAt"], SERVER + CAL + "full/",
                  "read_only", RESULT["davUrl"], str(saved.resolve())):
        assert value in captured.out
    for value in (START["pollSecret"], RESULT["username"], RESULT["password"]):
        assert value not in captured.out
    if os.name == "posix":
        assert stat.S_IMODE(saved.parent.stat().st_mode) == 0o700
        assert stat.S_IMODE(saved.stat().st_mode) == 0o600


def test_headless_handoff(monkeypatch, client, tmp_path, capsys):
    monkeypatch.setattr(pair, "stdout_is_interactive", lambda: False)
    monkeypatch.setenv("SILENTSUITE_LISTENER_DETAIL", "1")
    assert run(monkeypatch, ARGS) == 2
    client.assert_not_called()
    capsys.readouterr()
    handoff = tmp_path.resolve() / "challenge"
    collections = [
        {"kind": "tasks", "davPath": CAL + "tasks-1/"},
        {"kind": "contacts", "davPath": f"/outbound-caldav/addressbooks/{GRANT}/contacts-2/"},
        {"kind": "notes", "davPath": f"/outbound-caldav/notes/{GRANT}/notes-3/"},
        {"kind": "tasks", "davPath": CAL + "tasks-4/"},
    ]
    result = dict(RESULT, collections=collections)

    def serve():
        if client.call_count == 1:
            return reply(201, START)
        expected = {key: START[key] for key in ("userCode", "verificationUrl", "expiresAt")}
        assert json.loads(handoff.read_text()) == expected
        if os.name == "posix":
            assert stat.S_IMODE(handoff.stat().st_mode) == 0o600
        return reply(200, result)

    client.return_value.getresponse.side_effect = serve
    args = ARGS + ["--access", "read_write", "--kinds", "tasks,contacts,notes",
                   "--handoff-file", str(handoff), "--web-origin", WEB]
    assert run(monkeypatch, args) == 0
    first = client.return_value.request.call_args_list[0]
    assert json.loads(first.kwargs["body"]) == {
        "label": ARGS[-1], "accessLevel": "read_write", "kinds": ["tasks", "contacts", "notes"],
    }
    assert not handoff.exists()
    saved, = (tmp_path / "agent" / "shares").iterdir()
    assert json.loads(saved.read_text()) == result
    captured = capsys.readouterr()
    assert captured.out.strip() == str(saved.resolve()) and not captured.err


@pytest.mark.parametrize("bad", [
    {"userCode": "00000-OOOOO"}, {"interval": 1}, {"expiresIn": 600.0}, {"expiresAt": "bad"},
    {"pollSecret": "unexpected"}, {"extra": True},
    *[{"verificationUrl": url} for url in (
        WEB + "/settings/external-sharing?", WEB + "/settings/external-sharing#",
        WEB + "//settings/external-sharing", "https://other.invalid/settings/external-sharing",
        "https://user@app.example.org/settings/external-sharing",
    )],
])
def test_bad_challenge(monkeypatch, client, capsys, bad):
    client.return_value.getresponse.return_value = reply(201, START | bad)
    assert run(monkeypatch, ARGS + ["--web-origin", WEB]) == 1
    assert client.call_count == 1 and not capsys.readouterr().out


@pytest.mark.parametrize("bad", [
    {"password": "short"}, {"username": "." * 43}, {"davUrl": WEB + "/outbound-caldav/"},
    {"accessLevel": "read_write"}, {"extra": "unexpected"}, {"collections": []},
    {"collections": [{"kind": "tasks", "davPath": CAL + "tasks-1/"}]},
    {"collections": [{"kind": "events", "davPath": CAL + "events-1/"}]},
    {"collections": [{"kind": "events", "davPath": CAL + "full/", "uid": "unexpected"}]},
    *[{"collections": [{"kind": "events", "davPath": CAL + "events-1/"}, {"kind": "events", "davPath": path}]}
      for path in (CAL + "events-1/", CAL + "events-2/?", CAL.replace("cef6", "0ef6") + "events-2/")],
])
def test_reject_bad_pickup(monkeypatch, client, tmp_path, capsys, bad):
    client.return_value.getresponse.side_effect = [reply(201, START), reply(200, RESULT | bad)]
    assert run(monkeypatch, ARGS + ["--kinds", "events"]) == 1
    assert client.call_count == 2 and not list((tmp_path / "agent" / "shares").iterdir())
    assert "revoke" in capsys.readouterr().err


@pytest.mark.parametrize("failure,exit_code,reason", [
    (reply(403, {"code": "access_denied"}), 1, "denied"),
    (reply(410, {"code": "invalid_or_expired"}), 1, "expired"),
    (reply(404, {"code": "not_found"}), 1, "disabled"),
    (reply(302, b"unexpected"), 1, "revoke"), (reply(503, b"unexpected", "10"), 1, "revoke"),
    (reply(500, {}), 1, "revoke"), (reply(200, b""), 1, "revoke"),
    (reply(200, b" " * 8192 + json.dumps(RESULT).encode()), 1, "revoke"),
    (reply(200, b'{"username":"unexpected",' + json.dumps(RESULT).encode()[1:]), 1, "revoke"),
    (TimeoutError("unexpected"), 1, "revoke"), (ssl.SSLError("unexpected"), 1, "revoke"),
    (ConnectionResetError("unexpected"), 1, "revoke"), (KeyboardInterrupt(), 130, "revoke"),
    (reply(429, {"code": "rate_limited"}, "600"), 1, "expired"),
])
def test_stop_and_clean_up(monkeypatch, client, tmp_path, capsys, failure, exit_code, reason):
    handoff = tmp_path.resolve() / "challenge"
    client.return_value.getresponse.side_effect = [reply(201, START), failure]
    assert run(monkeypatch, ARGS + ["--handoff-file", str(handoff)]) == exit_code
    assert client.call_count == 2 and not handoff.exists()
    assert not list((tmp_path / "agent" / "shares").iterdir())
    captured = capsys.readouterr()
    assert not captured.out and reason in captured.err
    for value in ("unexpected", START["userCode"], START["pollSecret"], RESULT["username"], RESULT["password"]):
        assert value not in captured.err


def test_preflight_existing_handoff(monkeypatch, client, tmp_path):
    handoff = tmp_path.resolve() / "existing"
    handoff.write_text("untouched")
    assert run(monkeypatch, ARGS + ["--handoff-file", str(handoff)]) == 1
    assert handoff.read_text() == "untouched"
    client.assert_not_called()


@pytest.mark.skipif(os.name == "nt", reason="POSIX mode and symlink checks")
@pytest.mark.parametrize("unsafe", ["insecure", "link", "ancestor"])
def test_unsafe_result_directory(monkeypatch, client, tmp_path, unsafe):
    agent = tmp_path.resolve() / "agent"
    if unsafe == "ancestor":
        agent.symlink_to(tmp_path.resolve())
    else:
        agent.mkdir(mode=0o700)
        shares = agent / "shares"
        if unsafe == "link":
            shares.symlink_to(tmp_path.resolve())
        else:
            shares.mkdir()
            shares.chmod(0o750)
    assert run(monkeypatch, ARGS) == 1
    client.assert_not_called()


def test_save_failure(monkeypatch, client, tmp_path, capsys):
    client.return_value.getresponse.side_effect = [reply(201, START), reply(200, RESULT)]
    monkeypatch.setattr(pair.os, "fsync", Mock(side_effect=OSError("unexpected")))
    assert run(monkeypatch, ARGS) == 1
    assert client.call_count == 2 and not list((tmp_path / "agent" / "shares").iterdir())
    captured = capsys.readouterr()
    assert "revoke" in captured.err and "unexpected" not in captured.err


@pytest.mark.skipif(sys.platform != "linux", reason="Linux source and packaged CLI smoke test")
def test_pair_entrypoint(tmp_path):
    from tests.test_listener_isolation import _generate_localhost_certificate

    root = tmp_path.resolve()
    root.chmod(0o700)
    cert, key = _generate_localhost_certificate(root)
    handoff = root / "challenge"
    calls = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):  # noqa: N802
            calls.append(self.path)
            assert "Cookie" not in self.headers and "Authorization" not in self.headers
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            if self.path == API:
                assert body == {"label": ARGS[-1], "accessLevel": "read_only"}
                self.send_response(201)
                data = START
            else:
                assert self.path == API + "/poll" and body == {"pollSecret": START["pollSecret"]}
                assert json.loads(handoff.read_text())["userCode"] == START["userCode"]
                self.send_response(200)
                data = result
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps(data).encode())

    with HTTPServer(("127.0.0.1", 0), Handler) as server:
        origin = f"https://127.0.0.1:{server.server_port}"
        result = dict(RESULT, davUrl=origin + "/outbound-caldav/")
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(cert, key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        binary = os.environ.get("SILENTSUITE_PACKAGED_BINARY")
        cmd = [binary] if binary else [sys.executable, str(Path(__file__).resolve().parents[1] / "entrypoint.py")]
        env = dict(
            os.environ, SSL_CERT_FILE=str(cert), XDG_DATA_HOME=str(root), SILENTSUITE_DATA_DIR=str(root / "owner"),
        )
        try:
            proc = subprocess.run(
                [*cmd, "agent", *ARGS, "--server", origin, "--web-origin", WEB, "--handoff-file", str(handoff)],
                env=env, capture_output=True, text=True, timeout=35,
            )
        finally:
            server.shutdown()
            thread.join()
    assert proc.returncode == 0 and not proc.stderr
    assert calls == [API, API + "/poll"]
    assert not handoff.exists() and not (root / "owner").exists()
    saved, = (root / "silentsuite-agent" / "shares").iterdir()
    assert proc.stdout.strip() == str(saved) and json.loads(saved.read_text()) == result


def test_deadline_includes_start(monkeypatch, client):
    def delayed():
        if client.call_count == 1:
            pair.time.monotonic.return_value += 593
            return reply(201, START)
        return reply(202, {"code": "authorization_pending"}, "5")

    client.return_value.getresponse.side_effect = delayed
    assert run(monkeypatch, ARGS) == 1
    assert client.call_count == 2 and client.call_args.kwargs["timeout"] == 2
    pair.time.sleep.assert_called_once_with(5)


def test_refuse_late_collision(monkeypatch, client, tmp_path):
    target = tmp_path.resolve() / "agent" / "shares" / ("a" * 32 + ".json")
    monkeypatch.setattr(pair.secrets, "token_hex", lambda _: "a" * 32)

    def serve():
        if client.call_count == 1:
            return reply(201, START)
        target.write_text("untouched")
        return reply(200, RESULT)

    client.return_value.getresponse.side_effect = serve
    assert run(monkeypatch, ARGS) == 1
    assert list(target.parent.iterdir()) == [target] and target.read_text() == "untouched"
