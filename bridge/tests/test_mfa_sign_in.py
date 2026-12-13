"""Two-factor sign-in: relay continuation, CLI prompt and browser steps."""

import base64
import http.client
import json
import os
import select
import socket
import ssl
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import MagicMock, patch
from urllib.parse import urlencode, urlsplit
from urllib.request import _proxy_bypass_macosx_sysconf, _proxy_bypass_winreg_override, urlopen

import msgpack
import pytest

import silentsuite_bridge.auth_browser as auth_browser
from silentsuite_bridge import auth_cli, config, etebase_transport
from silentsuite_bridge.auth_browser import AuthenticatedAccount, AuthenticationError
from tests.test_listener_isolation import _generate_localhost_certificate, _has_openssl

LOGIN_REPLY = msgpack.packb({"token": "fixture"}, use_bin_type=True)


def _reply(handler, status, body, headers=()):
    payload = msgpack.packb(body, use_bin_type=True)
    handler.send_response(status)
    handler.send_header("Content-Type", "application/msgpack")
    for name, value in headers:
        handler.send_header(name, value)
    handler.send_header("Content-Length", str(len(payload)))
    handler.end_headers()
    handler.wfile.write(payload)


def _verify_reply(handler, body):
    """The server's /mfa/verify/ answers, keyed by the submitted code."""
    code = body["code"]
    if code in {"123456", "K7M2-QX9D-AAAA-BBBB"}:
        handler.send_response(200)
        handler.send_header("Content-Type", "application/msgpack")
        handler.send_header("Content-Length", str(len(LOGIN_REPLY)))
        handler.end_headers()
        handler.wfile.write(LOGIN_REPLY)
    elif code == "locked":
        _reply(handler, 429, {"code": "mfa_too_many_attempts", "detail": "Too many"}, [("Retry-After", "90")])
    elif code == "expired":
        _reply(handler, 401, {"code": "mfa_challenge_expired", "detail": "Expired"})
    else:
        _reply(handler, 401, {"code": "mfa_invalid_code", "detail": "Invalid"})


def _start_mfa_upstream(tls=None, gate=None):
    requests = []

    class Upstream(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):  # noqa: N802
            body = msgpack.unpackb(self.rfile.read(int(self.headers["Content-Length"])), raw=False)
            requests.append((self.path, body))
            if self.path == "/base/api/v1/authentication/login/":
                if gate is not None:
                    gate.wait(10)
                _reply(self, 401, {
                    "code": "mfa_required", "detail": etebase_transport._MFA_REQUIRED_DETAIL,
                    "mfaToken": "pending-token", "methods": ["totp", "recovery"],
                })
            elif self.path == "/base/api/v1/authentication/mfa/verify/":
                _verify_reply(self, body)
            else:
                _reply(self, 201, {"echo": True})

    server = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
    if tls is not None:
        server.socket = tls.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, requests


@pytest.fixture
def mfa_upstream():
    server, requests = _start_mfa_upstream()
    try:
        yield server, requests
    finally:
        server.shutdown()
        server.server_close()


def _relayed_post(upstream, continuation, api_path):
    relay, (_, login_url) = etebase_transport._bind_relay(
        ("127.0.0.1", upstream.server_port, "/base"), None, continuation,
    )
    threading.Thread(target=relay.serve_forever, daemon=True).start()
    target = urlsplit(login_url)
    try:
        # Proxy-form request, as the SDK in the login worker sends it.
        connection = http.client.HTTPConnection("127.0.0.1", relay.server_port, timeout=5)
        connection.request(
            "POST", login_url + api_path, msgpack.packb({"fixture": 1}),
            {"Host": target.netloc, "Content-Type": "application/msgpack"},
        )
        response = connection.getresponse()
        return response.status, response.read()
    finally:
        relay.shutdown()
        relay.server_close()


def test_relay_answers_mfa_required_with_the_verify_reply(mfa_upstream):
    upstream, requests = mfa_upstream
    continuation = etebase_transport._MfaContinuation("totp", "123456")

    assert _relayed_post(upstream, continuation, "api/v1/authentication/login/") == (200, LOGIN_REPLY)
    assert continuation.error is None
    assert requests[1] == (
        "/base/api/v1/authentication/mfa/verify/",
        {"mfaToken": "pending-token", "method": "totp", "code": "123456"},
    )


def test_relay_accepts_a_recovery_code(mfa_upstream):
    upstream, requests = mfa_upstream
    continuation = etebase_transport._MfaContinuation("recovery", "K7M2-QX9D-AAAA-BBBB")

    assert _relayed_post(upstream, continuation, "api/v1/authentication/login/")[0] == 200
    assert requests[1][1]["method"] == "recovery"


@pytest.mark.parametrize(("code", "error_type", "server_code", "retry_after"), [
    ("000000", etebase_transport.MfaRequired, None, None),
    ("locked", etebase_transport.MfaError, "mfa_too_many_attempts", 90),
    ("expired", etebase_transport.MfaError, "mfa_challenge_expired", None),
])
def test_relay_records_why_the_code_failed(mfa_upstream, code, error_type, server_code, retry_after):
    upstream, _ = mfa_upstream
    continuation = etebase_transport._MfaContinuation("totp", code)

    status, _ = _relayed_post(upstream, continuation, "api/v1/authentication/login/")

    assert status in {401, 429}
    assert isinstance(continuation.error, error_type)
    if server_code is None:
        assert continuation.error.invalid is True
    else:
        assert (continuation.error.code, continuation.error.retry_after) == (server_code, retry_after)


def test_relay_passes_other_requests_through(mfa_upstream):
    upstream, requests = mfa_upstream
    continuation = etebase_transport._MfaContinuation("totp", "123456")

    status, body = _relayed_post(upstream, continuation, "api/v1/authentication/login_challenge/")

    assert (status, msgpack.unpackb(body)) == (201, {"echo": True})
    assert [path for path, _ in requests] == ["/base/api/v1/authentication/login_challenge/"]


def _login_worker_with_timeout(timeout):
    """Stand in for the SDK login worker, which stops waiting after ``timeout``."""
    def start(_target, relay_proxy, login_url, *_args):
        relay = urlsplit(relay_proxy)
        connection = http.client.HTTPConnection(relay.hostname, relay.port, timeout=timeout)
        try:
            connection.request(
                "POST", login_url + "api/v1/authentication/login/", msgpack.packb({"fixture": 1}),
                {"Host": urlsplit(login_url).netloc, "Content-Type": "application/msgpack"},
            )
            response = connection.getresponse()
            ok = (response.status, response.read()) == (200, LOGIN_REPLY)
        except TimeoutError:
            ok = False
        finally:
            connection.close()
        return None, ("ok", "session") if ok else ("error", "Unauthorized")
    return start


@pytest.mark.parametrize("worker_waits", [False, True])
def test_a_late_login_reply_spends_the_code_only_while_the_worker_waits(monkeypatch, worker_waits):
    gate = threading.Event()
    upstream, requests = _start_mfa_upstream(gate=gate)
    finished = threading.Event()
    finish = etebase_transport._MfaContinuation.finish

    def spy(self, challenge, send):
        try:
            return finish(self, challenge, send)
        finally:
            finished.set()

    monkeypatch.setattr(etebase_transport._MfaContinuation, "finish", spy)
    monkeypatch.setattr(etebase_transport, "_start_worker", _login_worker_with_timeout(10 if worker_waits else 0.3))
    monkeypatch.setattr(etebase_transport, "_receive_worker", lambda result, _timeout: result)
    monkeypatch.setattr(etebase_transport, "_stop_worker", lambda _process: None)
    url = f"http://127.0.0.1:{upstream.server_port}/base"
    try:
        if worker_waits:
            # Positive control: the 401 arrives late, but the worker still waits for it.
            threading.Timer(0.3, gate.set).start()
            assert etebase_transport.login_session(
                None, None, url, "a@example.com", "pw", ("recovery", "K7M2-QX9D-AAAA-BBBB"),
            ) == "session"
            assert finished.wait(5)
            assert [path for path, _ in requests] == MFA_PATHS
        else:
            with pytest.raises(Exception, match="Unauthorized"):
                etebase_transport.login_session(
                    None, None, url, "a@example.com", "pw", ("recovery", "K7M2-QX9D-AAAA-BBBB"),
                )
            # The worker has ended; only now does the server answer the login.
            gate.set()
            assert finished.wait(5)
            assert [path for path, _ in requests] == MFA_PATHS[:1]
    finally:
        gate.set()
        upstream.shutdown()
        upstream.server_close()


def test_initial_login_reports_unavailable_2fa():
    class Account:
        @staticmethod
        def login(*_args):
            raise auth_browser._etebase_sdk.Error(etebase_transport._MFA_UNAVAILABLE_DETAIL)

    with pytest.raises(etebase_transport.MfaError) as raised:
        etebase_transport.login_session(Account, lambda *_: None, "https://server.test", "a@example.com", "pw")
    assert raised.value.code == "mfa_unavailable"
    assert auth_browser._auth_error_message(raised.value) == (
        "Two-factor sign-in isn't available right now. Try again later."
    )


def test_direct_login_reports_that_a_code_is_needed():
    class Account:
        @staticmethod
        def login(*_args):
            raise auth_browser._etebase_sdk.Error(etebase_transport._MFA_REQUIRED_DETAIL)

    with pytest.raises(etebase_transport.MfaRequired) as raised:
        etebase_transport.login_session(Account, lambda *_: None, "https://server.test", "a@example.com", "pw")
    assert raised.value.invalid is False


@pytest.mark.parametrize(("seconds", "text"), [
    (None, "1 minute"), (30, "1 minute"), (90, "2 minutes"), (3600, "1 hour"), (3 * 3600 - 5, "3 hours"),
])
def test_lockout_message_rounds_retry_after_up(seconds, text):
    error = etebase_transport.MfaError("mfa_too_many_attempts", seconds)
    assert error.user_message == f"Too many attempts. Try again in {text}."


def test_cli_asks_for_a_code_until_the_server_accepts_it(monkeypatch, capsys):
    # Only the email is read with echo; the password and every code are hidden.
    answers = iter(["secret", "000000", "r", "K7M2-QX9D-AAAA-BBBB"])
    calls = []

    def login_session(*args):
        mfa = args[5]
        calls.append(mfa)
        if mfa is None:
            raise etebase_transport.MfaRequired()
        if mfa == ("totp", "000000"):
            raise etebase_transport.MfaRequired(invalid=True)
        return "stored-session"

    monkeypatch.setattr(config, "ensure_data_dir", lambda: None)
    monkeypatch.setattr("builtins.input", lambda _prompt: "alice@example.com")
    monkeypatch.setattr(auth_cli.getpass, "getpass", lambda _prompt: next(answers))
    monkeypatch.setattr(etebase_transport, "login_session", login_session)
    monkeypatch.setattr(
        auth_cli, "store_authenticated_account",
        lambda *_args: type("Result", (), {"username": "alice@example.com", "dav_password": None})(),
    )

    auth_cli.manual_login()

    assert calls == [None, ("totp", "000000"), ("recovery", "K7M2-QX9D-AAAA-BBBB")]
    assert "That code didn't work. Try again." in capsys.readouterr().out


@pytest.mark.parametrize(("answers", "error", "message"), [
    (["secret", ""], None, "Error: Authentication failed."),
    (["secret", "123456"], etebase_transport.MfaError("mfa_too_many_attempts", 120),
     "Error: Too many attempts. Try again in 2 minutes."),
])
def test_cli_stops_on_cancel_or_lockout(monkeypatch, capsys, answers, error, message):
    answers = iter(answers)

    def login_session(*args):
        if args[5] is None:
            raise etebase_transport.MfaRequired()
        raise error

    monkeypatch.setattr(config, "ensure_data_dir", lambda: None)
    monkeypatch.setattr("builtins.input", lambda _prompt: "alice@example.com")
    monkeypatch.setattr(auth_cli.getpass, "getpass", lambda _prompt: next(answers))
    monkeypatch.setattr(etebase_transport, "login_session", login_session)

    with pytest.raises(SystemExit):
        auth_cli.manual_login()
    assert message in capsys.readouterr().out


@pytest.fixture
def browser_login(monkeypatch):
    calls = []
    outcome = {}

    def authenticate(email, password, server_url=None, mfa=None):
        calls.append(mfa)
        outcome.setdefault("servers", []).append(server_url)
        if mfa is None:
            raise etebase_transport.MfaRequired()
        if mfa[1] in outcome:
            raise outcome[mfa[1]]
        if mfa[1] != "123456":
            if "late" in outcome:
                outcome["late"]()
            raise etebase_transport.MfaRequired(invalid=True)
        return AuthenticatedAccount(email, server_url or "https://server.test")

    monkeypatch.setattr(auth_browser, "authenticate_and_store_account", authenticate)
    monkeypatch.setattr(auth_browser, "_pending_sign_ins", {})
    return calls, outcome


def test_browser_sign_in_rotates_the_attempt_until_the_code_works(browser_login):
    calls, _ = browser_login

    pending = auth_browser.sign_in("alice@example.com", "secret")
    assert isinstance(pending, auth_browser.PendingMfa) and pending.error is None

    retry = auth_browser.continue_sign_in(pending.attempt, "totp", "000000")
    assert retry.error == "That code didn't work. Try again."
    assert retry.attempt != pending.attempt

    # The rejected attempt id is gone: it cannot start another login.
    with pytest.raises(AuthenticationError, match="took too long"):
        auth_browser.continue_sign_in(pending.attempt, "totp", "123456")
    assert len(calls) == 2

    account = auth_browser.continue_sign_in(retry.attempt, "totp", " 123456 ")
    assert account.username == "alice@example.com"
    assert calls == [None, ("totp", "000000"), ("totp", "123456")]
    assert auth_browser._pending_sign_ins == {}


def test_browser_sign_in_keeps_the_server_it_started_with(browser_login, monkeypatch):
    _, outcome = browser_login
    monkeypatch.setattr(config, "ETEBASE_SERVER_URL", "https://first.example.test")

    pending = auth_browser.sign_in("alice@example.com", "secret", "")
    monkeypatch.setattr(config, "ETEBASE_SERVER_URL", "https://second.example.test")
    retry = auth_browser.continue_sign_in(pending.attempt, "totp", "000000")
    auth_browser.continue_sign_in(retry.attempt, "totp", "123456")

    assert outcome["servers"] == ["https://first.example.test"] * 3


def test_browser_sign_in_expires_and_cancels(browser_login, monkeypatch):
    clock = [1000.0]
    monkeypatch.setattr(auth_browser.time, "monotonic", lambda: clock[0])

    pending = auth_browser.sign_in("alice@example.com", "secret")
    clock[0] += auth_browser.MFA_WINDOW_SECONDS + 1
    with pytest.raises(AuthenticationError, match="This sign-in took too long. Sign in again."):
        auth_browser.continue_sign_in(pending.attempt, "totp", "123456")

    pending = auth_browser.sign_in("alice@example.com", "secret")
    auth_browser.cancel_sign_in(pending.attempt)
    with pytest.raises(AuthenticationError, match="took too long"):
        auth_browser.continue_sign_in(pending.attempt, "totp", "123456")


def test_a_rejected_code_after_the_deadline_is_not_kept(browser_login, monkeypatch):
    _, outcome = browser_login
    clock = [1000.0]
    monkeypatch.setattr(auth_browser.time, "monotonic", lambda: clock[0])
    outcome["late"] = lambda: clock.__setitem__(0, clock[0] + auth_browser.MFA_WINDOW_SECONDS + 1)

    pending = auth_browser.sign_in("alice@example.com", "secret")
    with pytest.raises(AuthenticationError, match="took too long"):
        auth_browser.continue_sign_in(pending.attempt, "totp", "000000")
    assert auth_browser._pending_sign_ins == {}


def test_an_idle_sign_in_is_dropped_without_another_request(browser_login, monkeypatch):
    monkeypatch.setattr(auth_browser, "MFA_WINDOW_SECONDS", 0.05)

    auth_browser.sign_in("alice@example.com", "secret")
    assert len(auth_browser._pending_sign_ins) == 1
    deadline = time.monotonic() + 5
    while auth_browser._pending_sign_ins and time.monotonic() < deadline:
        time.sleep(0.02)
    assert auth_browser._pending_sign_ins == {}


def test_closing_the_sign_in_page_drops_its_pending_sign_ins(browser_login):
    page = MagicMock()
    page.authenticated_email = None
    auth_browser.sign_in("alice@example.com", "secret", owner=page)
    dashboard = auth_browser.sign_in("bob@example.com", "secret")
    event = MagicMock()
    event.wait.return_value = False  # the page times out

    with (
        patch.object(auth_browser.config, "ensure_data_dir"),
        patch.object(auth_browser, "BoundedAuthHTTPServer", return_value=page),
        patch.object(auth_browser.threading, "Event", return_value=event),
        patch.object(auth_browser.threading, "Thread"),
        patch.object(auth_browser.webbrowser, "open"),
    ):
        assert auth_browser.browser_login() is None

    assert list(auth_browser._pending_sign_ins) == [dashboard.attempt]
    # An attempt from one page cannot be used from another.
    with pytest.raises(AuthenticationError, match="took too long"):
        auth_browser.continue_sign_in(dashboard.attempt, "totp", "123456", owner=page)


def test_browser_sign_in_ends_on_lockout(browser_login):
    _, outcome = browser_login
    outcome["locked"] = AuthenticationError(
        etebase_transport.MfaError("mfa_too_many_attempts", 3600).user_message,
    )

    pending = auth_browser.sign_in("alice@example.com", "secret")
    with pytest.raises(AuthenticationError, match="Too many attempts. Try again in 1 hour."):
        auth_browser.continue_sign_in(pending.attempt, "totp", "locked")
    assert auth_browser._pending_sign_ins == {}


def test_mfa_errors_map_to_user_messages():
    for code, message in [
        ("mfa_challenge_expired", "This sign-in took too long. Sign in again."),
        ("mfa_unavailable", "Two-factor sign-in isn't available right now. Try again later."),
    ]:
        assert auth_browser._auth_error_message(etebase_transport.MfaError(code)) == message


def test_dashboard_login_returns_and_finishes_the_code_step(browser_login, monkeypatch):
    from silentsuite_bridge.radicale import storage
    from silentsuite_bridge.web import Web, _dashboard_csrf_token
    from tests.test_web_dashboard import _post_environ

    monkeypatch.setattr(storage, "refresh_sync_thread", lambda _username: None)
    web = Web.__new__(Web)

    def post(path, payload):
        status, _, body = web.post(
            _post_environ(body=json.dumps(payload).encode(), csrf_token=_dashboard_csrf_token), "", path, None,
        )
        return status, json.loads(body)

    status, step = post("/.web/api/accounts/login", {"email": "alice@example.com", "password": "secret"})
    assert status == 200 and step["mfaRequired"] is True and "secret" not in json.dumps(step)

    status, retry = post("/.web/api/accounts/login/mfa", {"attempt": step["attempt"], "method": "totp", "code": "1"})
    assert (status, retry["error"]) == (200, "That code didn't work. Try again.")

    status, done = post("/.web/api/accounts/login/mfa", {"attempt": retry["attempt"], "method": "totp", "code": "123456"})
    assert status == 200 and done["ok"] is True

    status, step = post("/.web/api/accounts/login", {"email": "alice@example.com", "password": "secret"})
    assert post("/.web/api/accounts/login/mfa", {"attempt": step["attempt"], "cancel": True}) == (
        200, {"ok": True, "cancelled": True},
    )
    status, gone = post("/.web/api/accounts/login/mfa", {"attempt": step["attempt"], "method": "totp", "code": "123456"})
    assert (status, gone["error"]) == (401, "This sign-in took too long. Sign in again.")


def test_real_sdk_finishes_sign_in_through_the_mfa_relay(tmp_path):
    """The installed SDK reads the relayed /mfa/verify/ reply as its login reply."""
    user = {}
    events = []
    errors = []
    username, password = "fixture@example.test", "fixture-password"

    class Server(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_POST(self):  # noqa: N802
            try:
                self.handle_etebase_request()
            except Exception as exc:
                errors.append(exc)
                self.send_error(500)

        def login_reply(self):
            _reply(self, 200, {
                "token": "fixture",
                "user": {
                    "username": username, "email": username,
                    "pubkey": user["pubkey"], "encryptedContent": user["encryptedContent"],
                },
            })

        def handle_etebase_request(self):
            endpoint = urlsplit(self.path).path.removeprefix("/api/v1/")
            body = msgpack.unpackb(self.rfile.read(int(self.headers["Content-Length"])), raw=False)
            events.append(endpoint)
            if endpoint == "authentication/login_challenge/":
                if not user:
                    return _reply(self, 401, {"detail": "User not properly init"})
                return _reply(self, 200, {"salt": user["salt"], "challenge": os.urandom(32), "version": 1})
            if endpoint == "authentication/signup/":
                user.update(body)
                return self.login_reply()
            if endpoint == "authentication/login/":
                return _reply(self, 401, {
                    "code": "mfa_required", "detail": etebase_transport._MFA_REQUIRED_DETAIL,
                    "mfaToken": "pending-token", "methods": ["totp", "recovery"],
                })
            if endpoint == "authentication/mfa/verify/":
                assert body["mfaToken"] == "pending-token"
                if body["code"] == "123456":
                    return self.login_reply()
                return _verify_reply(self, body)
            raise AssertionError(f"Unexpected operation: {endpoint}")

    with ThreadingHTTPServer(("127.0.0.1", 0), Server) as upstream:
        thread = threading.Thread(target=upstream.serve_forever, daemon=True)
        thread.start()
        url = f"http://localhost:{upstream.server_port}/"
        env = {key: value for key, value in os.environ.items() if not key.lower().endswith("_proxy")}
        env.update({
            "SILENTSUITE_DATA_DIR": str(tmp_path), "NO_PROXY": "127.0.0.1,localhost",
            "PYTHON_KEYRING_BACKEND": "keyring.backends.null.Keyring",
        })
        # conftest mocks Etebase in pytest; this process imports the installed SDK.
        script = """
import sys
from etebase import Account, Client
from silentsuite_bridge import etebase_transport as transport

url, username, password = sys.argv[1:]
transport.login_session(Account, Client, url, username, password)  # provisions the fixture account
for mfa, invalid in ((None, False), (("totp", "000000"), True)):
    try:
        transport.login_session(Account, Client, url, username, password, mfa)
    except transport.MfaRequired as exc:
        assert exc.invalid is invalid
    else:
        raise AssertionError("Sign-in finished without a valid code")
try:
    transport.login_session(Account, Client, url, username, password, ("totp", "locked"))
except transport.MfaError as exc:
    assert (exc.code, exc.retry_after) == ("mfa_too_many_attempts", 90)
else:
    raise AssertionError("Lockout was not reported")
session = transport.login_session(Account, Client, url, username, password, ("totp", "123456"))
assert not session.startswith("bridge-mtls-v1:")
Account.restore(Client("silentsuite-bridge", url), session, None)
"""
        try:
            result = subprocess.run(
                [sys.executable, "-c", script, url, username, password],
                env=env, capture_output=True, text=True, timeout=90,
            )
            assert result.returncode == 0, (result.stderr, errors)
        finally:
            upstream.shutdown()
            thread.join()
    assert not errors
    assert events.count("authentication/mfa/verify/") == 3


def _raise_mfa_required(*_args):
    raise auth_browser._etebase_sdk.Error(etebase_transport._MFA_REQUIRED_DETAIL)


@pytest.mark.parametrize("url", ["http://server.test/", "http://192.0.2.10:8000/", "http://localhost.server.test/"])
def test_two_factor_sign_in_refuses_clear_text_to_a_remote_server(url):
    account = type("Account", (), {"login": staticmethod(_raise_mfa_required)})
    # Refused when the server first asks for a code, and again if a code is sent anyway.
    for mfa in (None, ("totp", "123456")):
        with pytest.raises(etebase_transport.MfaError) as raised:
            etebase_transport.login_session(account, lambda *_: None, url, "a@example.com", "pw", mfa)
        assert raised.value.code == "mfa_insecure_server"
    assert auth_browser._auth_error_message(raised.value) == (
        "Two-factor sign-in needs a secure connection. Use an https:// server address."
    )


@pytest.mark.parametrize("url", ["http://localhost:8000/", "http://127.0.0.1:8000/", "http://[::1]:8000/"])
def test_two_factor_sign_in_allows_http_on_this_computer(url):
    assert etebase_transport._mfa_server(url)[1] == 8000


@pytest.fixture
def no_proxy_settings(monkeypatch):
    for name in list(os.environ):
        if name.lower().endswith("_proxy"):
            monkeypatch.delenv(name)
    monkeypatch.delenv("SILENTSUITE_BRIDGE_MTLS_SERVER_URL", raising=False)


@pytest.fixture
def https_mfa_upstream(tmp_path, monkeypatch, no_proxy_settings):
    if not _has_openssl():
        pytest.skip("openssl required to generate test certificates")
    cert, key = _generate_localhost_certificate(tmp_path)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(cert, key)
    server, requests = _start_mfa_upstream(tls)
    monkeypatch.setattr(etebase_transport, "https_context", lambda: ssl.create_default_context(cafile=str(cert)))
    try:
        yield f"https://localhost:{server.server_port}/base", requests
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture
def connect_proxy():
    """An HTTP proxy that only tunnels CONNECT, recording each target and its credentials."""
    tunnels = []

    class Proxy(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_CONNECT(self):  # noqa: N802
            self.close_connection = True
            tunnels.append((self.path, self.headers.get("Proxy-Authorization")))
            host, _, port = self.path.rpartition(":")
            with socket.create_connection((host, int(port)), timeout=5) as upstream:
                self.send_response(200)
                self.end_headers()
                peers = {self.connection: upstream, upstream: self.connection}
                while readable := select.select(list(peers), [], [], 5)[0]:
                    for sock in readable:
                        data = sock.recv(65536)
                        if not data:
                            return
                        peers[sock].sendall(data)

    server = ThreadingHTTPServer(("127.0.0.1", 0), Proxy)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    try:
        yield server.server_port, tunnels
    finally:
        server.shutdown()
        server.server_close()


@pytest.fixture
def fake_sdk_worker(monkeypatch):
    """Stand in for the SDK login worker: one proxy-form login through the code relay."""
    def start(_target, relay_proxy, login_url, *_args):
        relay = urlsplit(relay_proxy)
        connection = http.client.HTTPConnection(relay.hostname, relay.port, timeout=10)
        try:
            connection.request(
                "POST", login_url + "api/v1/authentication/login/", msgpack.packb({"fixture": 1}),
                {"Host": urlsplit(login_url).netloc, "Content-Type": "application/msgpack"},
            )
            response = connection.getresponse()
            ok = (response.status, response.read()) == (200, LOGIN_REPLY)
        finally:
            connection.close()
        return None, ("ok", "session") if ok else ("error", "Unauthorized")

    monkeypatch.setattr(etebase_transport, "_start_worker", start)
    monkeypatch.setattr(etebase_transport, "_receive_worker", lambda result, _timeout: result)
    monkeypatch.setattr(etebase_transport, "_stop_worker", lambda _process: None)


MFA_PATHS = ["/base/api/v1/authentication/login/", "/base/api/v1/authentication/mfa/verify/"]


def test_code_step_goes_through_the_users_proxy(https_mfa_upstream, connect_proxy, fake_sdk_worker, monkeypatch):
    url, requests = https_mfa_upstream
    proxy_port, tunnels = connect_proxy
    monkeypatch.setenv("HTTPS_PROXY", f"http://user:p%40ss@127.0.0.1:{proxy_port}")

    session = etebase_transport.login_session(None, None, url, "a@example.com", "pw", ("totp", "123456"))

    assert session == "session"
    authorization = "Basic " + base64.b64encode(b"user:p@ss").decode()
    # The login and the verify each tunnel to the server; TLS stays end to end.
    assert tunnels == [(f"localhost:{urlsplit(url).port}", authorization)] * 2
    assert [path for path, _ in requests] == MFA_PATHS


def test_code_step_skips_the_proxy_for_a_bypassed_server(
    https_mfa_upstream, connect_proxy, fake_sdk_worker, monkeypatch,
):
    url, requests = https_mfa_upstream
    proxy_port, tunnels = connect_proxy
    monkeypatch.setenv("HTTPS_PROXY", f"http://127.0.0.1:{proxy_port}")
    monkeypatch.setenv("NO_PROXY", "localhost")

    assert etebase_transport.login_session(None, None, url, "a@example.com", "pw", ("totp", "123456")) == "session"
    assert tunnels == []
    assert [path for path, _ in requests] == MFA_PATHS


@pytest.mark.parametrize(("url", "no_proxy", "bypassed"), [
    ("https://private.test:8443/", "private.test:8443", True),
    ("https://private.test:8443/", "private.test:9443", False),
    ("https://private.test/", "private.test:8443", False),
    ("https://[2001:db8::1]/", "2001:db8::1", True),
    ("https://[2001:db8::1]:8443/", "[2001:db8::1]:8443", True),
    ("https://[2001:db8::1:2]/", "2001:db8::1", False),
    ("https://[2001:db8::1:2]/", "[2001:db8::1]", False),
    ("https://[2001:db8::1]:8443/", "[2001:db8::1]:9443", False),
])
def test_code_step_matches_no_proxy_on_the_full_server_address(no_proxy_settings, monkeypatch, url, no_proxy, bypassed):
    monkeypatch.setenv("HTTPS_PROXY", "http://127.0.0.1:3128")
    monkeypatch.setenv("NO_PROXY", no_proxy)

    proxy = etebase_transport._upstream_proxy("https", etebase_transport._mfa_server(url))

    assert proxy == (None if bypassed else ("127.0.0.1", 3128, {}))


@pytest.mark.parametrize(("exception", "bypassed"), [
    ("*.internal.test", True),
    ("vault.internal.test", True),
    ("other.test", False),
])
def test_code_step_matches_system_proxy_exceptions_on_the_host_name(
    no_proxy_settings, monkeypatch, exception, bypassed,
):
    # Without proxy environment variables, macOS and Windows use their system
    # settings, whose exceptions match the whole host name with wildcards.
    settings = {"exclude_simple": False, "exceptions": [exception]}
    monkeypatch.setattr(etebase_transport, "getproxies_environment", dict)
    monkeypatch.setattr(etebase_transport, "getproxies", lambda: {"https": "http://127.0.0.1:3128"})
    monkeypatch.setattr(
        etebase_transport, "proxy_bypass",
        lambda host: _proxy_bypass_macosx_sysconf(host, settings),
    )

    server = etebase_transport._mfa_server("https://vault.internal.test/")

    assert etebase_transport._upstream_proxy("https", server) == (None if bypassed else ("127.0.0.1", 3128, {}))


@pytest.mark.parametrize(("url", "override", "bypassed"), [
    ("https://vault.internal.test/", "*.internal.test", True),
    ("https://[2001:db8::1:2]/", "2001:db8::1", False),
])
def test_code_step_matches_windows_proxy_overrides_on_the_whole_host(
    no_proxy_settings, monkeypatch, url, override, bypassed,
):
    # The Windows matcher strips a trailing ":digits" as a port, which must not
    # shorten an IPv6 address into one that is on the override list.
    monkeypatch.setattr(etebase_transport, "getproxies_environment", dict)
    monkeypatch.setattr(etebase_transport, "getproxies", lambda: {"https": "http://127.0.0.1:3128"})
    monkeypatch.setattr(
        etebase_transport, "proxy_bypass", lambda host: _proxy_bypass_winreg_override(host, override),
    )

    proxy = etebase_transport._upstream_proxy("https", etebase_transport._mfa_server(url))

    assert proxy == (None if bypassed else ("127.0.0.1", 3128, {}))


@pytest.mark.parametrize(("url", "variable", "proxy"), [
    ("https://server.test/", "HTTPS_PROXY", "socks5://127.0.0.1:1080"),
    ("https://server.test/", "ALL_PROXY", "https://127.0.0.1:3128"),
    ("http://localhost:8000/", "HTTP_PROXY", "http://127.0.0.1:3128"),
])
def test_code_step_fails_closed_on_a_proxy_it_cannot_use(no_proxy_settings, monkeypatch, url, variable, proxy):
    monkeypatch.setenv(variable, proxy)

    with pytest.raises(etebase_transport.MfaError) as raised:
        etebase_transport.login_session(None, None, url, "a@example.com", "pw", ("totp", "123456"))
    assert raised.value.user_message == (
        "Bridge can't use this proxy for two-factor sign-in. Set an http:// proxy or add the server to NO_PROXY."
    )


def test_a_timer_that_cannot_start_leaves_no_password_behind(browser_login, monkeypatch):
    def refuse(_self):
        raise RuntimeError("can't start new thread")

    monkeypatch.setattr(auth_browser.threading.Timer, "start", refuse)

    with pytest.raises(RuntimeError):
        auth_browser.sign_in("alice@example.com", "secret")
    assert auth_browser._pending_sign_ins == {}


def test_a_failed_code_request_clears_the_code_field():
    page = auth_browser.AUTH_PAGE_HTML
    failure = page[page.index("} catch (err) {"):page.index("} finally {", page.index("} catch (err) {"))]
    assert "mfaCode.value = '';" in failure


def test_leaving_the_setup_page_cancels_its_code_step(browser_login):
    server = auth_browser.BoundedAuthHTTPServer(("127.0.0.1", 0), auth_browser.AuthCallbackHandler)
    server.csrf_token = "expected-token"
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    origin = f"http://127.0.0.1:{server.server_address[1]}"

    def cancel(fields, request_origin=origin):
        # The pagehide request: a form POST carrying the page's Origin.
        connection = http.client.HTTPConnection("127.0.0.1", server.server_address[1], timeout=5)
        try:
            connection.request("POST", "/auth/mfa", urlencode(fields), {
                "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8", "Origin": request_origin,
            })
            response = connection.getresponse()
            return response.status, response.read()
        finally:
            connection.close()

    try:
        page = auth_browser.AUTH_PAGE_HTML
        assert "addEventListener('pagehide'" in page and "keepalive: true" in page
        assert "sendBeacon" not in page

        pending = auth_browser.sign_in("alice@example.com", "secret", owner=server)
        fields = {"csrf_token": "expected-token", "attempt": pending.attempt, "cancel": "1"}
        assert cancel({**fields, "csrf_token": "wrong"})[0] == 403
        # A beacon under no-referrer arrives with "Origin: null"; it stays refused.
        assert cancel(fields, "null")[0] == 403
        assert pending.attempt in auth_browser._pending_sign_ins

        status, body = cancel(fields)
        assert (status, json.loads(body)) == (200, {"success": False, "cancelled": True})
        assert auth_browser._pending_sign_ins == {}

        # The listener is still serving the sign-in page after the cancel.
        with urlopen(origin + "/", timeout=5) as response:
            assert response.status == 200
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
