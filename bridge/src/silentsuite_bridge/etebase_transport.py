"""Outbound TLS client authentication for the Bridge's Etebase SDK.

The native SDK signs its URL hostname during login and may hold the GIL
during I/O. Use a single-origin HTTPS relay in a separate process. Only the
short-lived login process uses it as an HTTP proxy, so the SDK signs the
upstream hostname without making an unencrypted connection to that host.
"""

from __future__ import annotations

import base64
import http.client
import ipaddress
import json
import math
import multiprocessing
import os
import secrets
import ssl
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import URLError
from urllib.parse import unquote, urlsplit, urlunsplit
from urllib.request import (
    HTTPSHandler,
    build_opener,
    getproxies,
    getproxies_environment,
    proxy_bypass,
    proxy_bypass_environment,
)

import msgpack

from .tls import https_context

_LOCK = threading.Lock()
_transport = None
_MAX_BODY = 50 * 1024 * 1024
_MAX_MFA_REPLY = 1024 * 1024
_TIMEOUT = 120
# The SDK's HTTP client gives up on a request after this many seconds.
_SDK_TIMEOUT = 30
_HEADERS = ("Accept", "Authorization", "Content-Type", "User-Agent")
_SESSION_PREFIX = "bridge-mtls-v1:"


_CERT_REQUIRED = "Client certificate required"
_CERT_REJECTED = "Client certificate rejected"
_CERT_ALERTS = {
    "TLSV13_ALERT_CERTIFICATE_REQUIRED": _CERT_REQUIRED,
    "SSLV3_ALERT_BAD_CERTIFICATE": _CERT_REJECTED,
    "SSLV3_ALERT_CERTIFICATE_EXPIRED": _CERT_REJECTED,
    "SSLV3_ALERT_CERTIFICATE_REVOKED": _CERT_REJECTED,
    "TLSV1_ALERT_UNKNOWN_CA": _CERT_REJECTED,
}


class ClientCertificateError(ConnectionError):
    """The peer sent an explicit TLS alert about the Bridge client identity."""

    @property
    def user_message(self):
        if str(self) == _CERT_REQUIRED:
            return (
                "This server requires a client certificate. "
                "Configure one for this server in Bridge, then sign in again."
            )
        return ("The server rejected the Bridge client certificate. "
                "Configure a valid certificate and key, then try again.")


# The server's ``detail`` for a login that needs a second factor (``mfa_required``).
_MFA_REQUIRED_DETAIL = "A second factor is required to complete sign-in."
# The detail of a 503 ``mfa_unavailable`` reply to the login itself.
_MFA_UNAVAILABLE_DETAIL = "Second-factor authentication is temporarily unavailable on this server."
_MFA_LOGIN_PATH = "api/v1/authentication/login/"
_MFA_VERIFY_PATH = "api/v1/authentication/mfa/verify/"
MFA_INVALID_MESSAGE = "That code didn't work. Try again."


class MfaRequired(Exception):
    """The account needs a 2FA code. ``invalid`` means the last code was refused."""

    def __init__(self, invalid=False):
        super().__init__("A 2FA code is required")
        self.invalid = invalid


class MfaError(Exception):
    """The server ended a 2FA sign-in with ``code``; ``retry_after`` is in seconds."""

    def __init__(self, code, retry_after=None):
        super().__init__(code)
        self.code = code
        self.retry_after = retry_after

    @property
    def user_message(self):
        if self.code == "mfa_challenge_expired":
            return "This sign-in took too long. Sign in again."
        if self.code == "mfa_too_many_attempts":
            minutes = max(1, math.ceil((self.retry_after or 60) / 60))
            count, unit = (minutes, "minute") if minutes < 60 else (math.ceil(minutes / 60), "hour")
            return f"Too many attempts. Try again in {count} {unit}{'' if count == 1 else 's'}."
        if self.code == "mfa_unavailable":
            return "Two-factor sign-in isn't available right now. Try again later."
        if self.code == "mfa_insecure_server":
            return "Two-factor sign-in needs a secure connection. Use an https:// server address."
        if self.code == "mfa_proxy_unsupported":
            return ("Bridge can't use this proxy for two-factor sign-in. "
                    "Set an http:// proxy or add the server to NO_PROXY.")
        return "Sign-in failed. Try again."


class _MfaContinuation:
    """Finish one relayed login with a code the user already entered.

    The SDK's HTTP client gives up after 30 seconds, so the relay never waits
    for the user: each code is sent with a fresh password login, and the
    relay answers that login's ``mfa_required`` with the ``/mfa/verify/``
    reply, which the SDK reads as if ``/login/`` had returned it.
    """

    def __init__(self, method, code):
        self.method = method
        self.code = code
        self.error = None
        self._lock = threading.Lock()
        self._closed = False

    def close(self):
        """Refuse to verify from now on: no SDK is left to take the session."""
        with self._lock:
            self._closed = True

    def finish(self, challenge, send):
        """Return the reply for the SDK, or None to pass the 401 through."""
        try:
            token = msgpack.unpackb(challenge, raw=False).get("mfaToken")
        except (ValueError, TypeError, AttributeError, msgpack.UnpackException):
            return None
        if not isinstance(token, str):
            return None
        with self._lock:
            # A late login reply must not spend the code, which may be a
            # single-use recovery code, after the login worker has ended.
            if self._closed:
                return None
        status, headers, body = send(
            _MFA_VERIFY_PATH,
            msgpack.packb({"mfaToken": token, "method": self.method, "code": self.code}, use_bin_type=True),
        )
        if status != 200:
            try:
                code = msgpack.unpackb(body, raw=False).get("code")
            except (ValueError, TypeError, AttributeError, msgpack.UnpackException):
                code = None
            if code == "mfa_invalid_code":
                self.error = MfaRequired(invalid=True)
            else:
                retry_after = headers.get("Retry-After", "")
                self.error = MfaError(
                    code if isinstance(code, str) else "mfa_failed",
                    int(retry_after) if retry_after.isdigit() else None,
                )
        return status, headers.get("Content-Type"), body


def _certificate_alert(error):
    if isinstance(error, ssl.SSLError) and not isinstance(error, ssl.SSLCertVerificationError):
        return _CERT_ALERTS.get(error.reason)
    return None


class _CertificateProbeConnection(http.client.HTTPSConnection):
    def request(self, *_args, **_kwargs):
        # TLS 1.3 may finish on the client before the peer's certificate alert
        # arrives. Sending HTTP at that point can race the peer closing the
        # socket and replace the alert with a reset or broken pipe.
        self.connect()
        self.sock.recv(1)
        raise http.client.RemoteDisconnected("No client certificate alert")


class _CertificateProbeHandler(HTTPSHandler):
    def https_open(self, request):
        return self.do_open(_CertificateProbeConnection, request, context=self._context)


def _probe_client_certificate(server_url):
    """Read an explicit TLS alert without sending any HTTP request to the server.

    Keep normal server verification and urllib's HTTPS proxy handling. A
    timeout, EOF, or reset by itself says nothing about client certificates.
    """
    try:
        if _server_key(server_url) is None:
            return None
        # The handler never sends this path or any headers to the origin.
        opener = build_opener(_CertificateProbeHandler(context=https_context()))
        opener.open(server_url, timeout=2).close()
    except URLError as exc:
        return _certificate_alert(exc.reason)
    except (OSError, ValueError, http.client.HTTPException) as exc:
        return _certificate_alert(exc)
    return None


def _server_key(url, schemes=("https",)):
    server = urlsplit(url)
    if (
        server.scheme not in schemes
        or not server.hostname
        or server.username is not None
        or server.password is not None
        or server.port == 0
        or server.query
        or server.fragment
    ):
        return None
    return server.hostname, server.port or (443 if server.scheme == "https" else 80), server.path.rstrip("/")


def _mfa_server(server_url):
    """Return the server key for a code step; refuse clear text to a remote host."""
    server = _server_key(server_url, ("https", "http"))
    if server is None:
        raise ValueError("Two-factor sign-in needs an http or https server URL")
    if urlsplit(server_url).scheme == "http" and not _is_loopback(server[0]):
        # The code and the pending sign-in token never cross a network in clear
        # text. Only a server on this computer (local testing) may use http.
        raise MfaError("mfa_insecure_server")
    return server


def _is_loopback(hostname):
    if hostname.lower() == "localhost":
        return True
    try:
        return ipaddress.ip_address(hostname).is_loopback
    except ValueError:
        return False


def _bypasses_proxy(hostname, port):
    """Whether NO_PROXY (or the system bypass list) covers this server."""
    environment = getproxies_environment()
    if not environment:
        # The macOS and Windows exception lists match the whole input against
        # names like "*.example.test", so they get the host without a port.
        # They also strip a trailing ":digits" as a port, so IPv6 is bracketed.
        return bool(proxy_bypass(f"[{hostname}]" if ":" in hostname else hostname))
    if ":" not in hostname:
        # Host and port, as urllib checks a netloc: "host:port" entries match too.
        return bool(proxy_bypass_environment(f"{hostname}:{port}", environment))
    # urllib reads the last group of a bare IPv6 address as a port, so it gets
    # the bracketed form; a bare IPv6 NO_PROXY entry is compared as an address.
    if proxy_bypass_environment(f"[{hostname}]:{port}", environment):
        return True
    address = ipaddress.ip_address(hostname)
    for entry in environment.get("no", "").split(","):
        try:
            if ipaddress.ip_address(entry.strip()) == address:
                return True
        except ValueError:
            pass
    return False


def _upstream_proxy(scheme, server):
    """Return (host, port, headers) of the user's proxy for this server, or None.

    The password step's SDK applied the user's proxy and bypass settings. The
    code step's SDK talks only to the local relay, so the relay applies them.
    """
    proxies = getproxies()
    proxy_url = proxies.get(scheme) or proxies.get("all")
    if not proxy_url or _bypasses_proxy(server[0], server[1]):
        return None
    try:
        proxy = urlsplit(proxy_url if "://" in proxy_url else f"http://{proxy_url}")
        port = proxy.port or 80
    except ValueError:
        proxy = None
    # Only a CONNECT tunnel through an http:// proxy to an https server keeps the
    # code inside TLS that is verified against the server. Anything else fails closed.
    if scheme != "https" or proxy is None or proxy.scheme != "http" or not proxy.hostname:
        raise MfaError("mfa_proxy_unsupported")
    headers = {}
    if proxy.username is not None:
        credentials = f"{unquote(proxy.username)}:{unquote(proxy.password or '')}".encode()
        headers["Proxy-Authorization"] = "Basic " + base64.b64encode(credentials).decode("ascii")
    return proxy.hostname, port, headers


def _start_worker(target, *args):
    ctx = multiprocessing.get_context("spawn")
    receive, send = ctx.Pipe(duplex=False)
    process = ctx.Process(target=target, args=(send, *args), daemon=True)
    try:
        process.start()
    except BaseException:
        receive.close()
        raise
    finally:
        send.close()
    return process, receive


def _receive_worker(receive, timeout):
    with receive:
        if receive.poll(timeout):
            try:
                return receive.recv()
            except EOFError:
                pass
    raise ConnectionError("Bridge mTLS worker did not respond")


def _stop_worker(process):
    if process.is_alive():
        process.terminate()
    process.join()
    process.close()


def _relay(server_url):
    enrolled_url = os.environ.get("SILENTSUITE_BRIDGE_MTLS_SERVER_URL")
    if not enrolled_url:
        return None
    enrolled = _server_key(enrolled_url)
    if enrolled is None:
        raise ValueError("SILENTSUITE_BRIDGE_MTLS_SERVER_URL must be an HTTPS server URL")
    if _server_key(server_url) != enrolled:
        return None

    global _transport
    with _LOCK:
        if _transport is not None:
            server, process, address = _transport
            if server == enrolled and process.is_alive():
                return address
            _stop_worker(process)
            _transport = None

        cert = os.environ.get("SILENTSUITE_BRIDGE_MTLS_CERT")
        key = os.environ.get("SILENTSUITE_BRIDGE_MTLS_KEY")
        if not cert or not key:
            raise ClientCertificateError(_CERT_REQUIRED)
        # Require the SDK's regular requests to the local sync relay to bypass
        # system proxies. The isolated login worker sets its own proxy instead.
        no_proxy_values = [os.environ[name] for name in ("NO_PROXY", "no_proxy") if name in os.environ]
        if not no_proxy_values or any(
            "127.0.0.1" not in {host.strip() for host in value.split(",")} for value in no_proxy_values
        ):
            raise ValueError("Add 127.0.0.1 to NO_PROXY for Bridge mTLS")
        process, pipe = _start_worker(_relay_worker, enrolled, cert, key)
        try:
            address = _receive_worker(pipe, 15)
            if address is None:
                raise ValueError("Could not load the Bridge mTLS certificate and key or start the relay")
        except BaseException:
            _stop_worker(process)
            raise
        _transport = enrolled, process, address
        return address


def _relay_worker(send, enrolled, cert, key):
    with send:
        try:
            tls = https_context()
            tls.load_cert_chain(cert, key)
            listener, address = _bind_relay(enrolled, tls)
        except (OSError, ValueError):
            send.send(None)
            return
        send.send(address)
    with listener:
        listener.serve_forever()


def _login_worker(send, proxy, url, server_url, username, password):
    from etebase import Account, Client, etebase_python

    with send:
        # The URL is HTTP only between this SDK worker and its explicit local
        # proxy. The proxy checks the exact request target, verifies TLS to the
        # server and applies the user's own proxy settings upstream.
        for key in list(os.environ):
            if key.lower() in {"http_proxy", "https_proxy", "all_proxy", "no_proxy"}:
                del os.environ[key]
        os.environ["HTTP_PROXY"] = proxy
        try:
            account = Account.login(Client("silentsuite-bridge", url), username, password)
            account.force_server_url(server_url)
            send.send(("ok", account.save(None)))
        except etebase_python.Error as exc:
            detail = str(exc)
            # Do not let SDK URLs, relay capabilities, or arbitrary remote
            # error text escape the isolated worker.
            if detail in {_CERT_REQUIRED, _CERT_REJECTED}:
                send.send(("client_certificate", detail))
                return
            if detail not in {
                "User not found", "Wrong password for user.", "Unauthorized", "NotFound",
                _MFA_REQUIRED_DETAIL, _MFA_UNAVAILABLE_DETAIL,
            }:
                detail = "Temporary server error" if detail.startswith("error sending request") else "Sign-in failed"
            send.send(("error", detail))


def login_session(account_class, client_class, server_url, username, password, mfa=None):
    """Sign in and return the session to store.

    Raise ``MfaRequired`` when the account needs a 2FA code; call again with
    ``mfa=(method, code)``, where method is "totp" or "recovery".
    """
    relay = _relay(server_url)
    if relay is None and mfa is None:
        from etebase import etebase_python

        try:
            return account_class.login(client_class("silentsuite-bridge", server_url), username, password).save(None)
        except etebase_python.Error as exc:
            detail = str(exc)
            if detail == _MFA_REQUIRED_DETAIL:
                # Refuse an insecure server before asking for a code it can't take.
                _mfa_server(server_url)
                raise MfaRequired() from exc
            if detail == _MFA_UNAVAILABLE_DETAIL:
                raise MfaError("mfa_unavailable") from exc
            if detail.startswith(("error sending request", "request or response body error")):
                # The SDK's transport suffix varies with the OS/TLS backend.
                # Only a verified alert from the fresh HTTPS connection is specific.
                suffix = detail.rpartition("): ")[2].lower()
                if any(marker in suffix for marker in ("channel closed", "tls", "eof", "connection reset")):
                    if alert := _probe_client_certificate(server_url):
                        raise ClientCertificateError(alert) from exc
            raise

    listener = continuation = None
    if mfa is None:
        relay_url, login_url = relay
    else:
        # A login with a code goes through a relay in this process, which
        # posts the code when the server asks for it. The SDK runs in the
        # worker, so this relay never waits on a native call in its own process.
        server = _mfa_server(server_url)
        scheme = urlsplit(server_url).scheme
        tls = https_context() if scheme == "https" else None
        upstream_proxy = None
        if relay is not None:
            # An enrolled mTLS server is reached directly, as its password step was.
            tls.load_cert_chain(os.environ["SILENTSUITE_BRIDGE_MTLS_CERT"], os.environ["SILENTSUITE_BRIDGE_MTLS_KEY"])
        else:
            upstream_proxy = _upstream_proxy(scheme, server)
        continuation = _MfaContinuation(*mfa)
        listener, (relay_url, login_url) = _bind_relay(server, tls, continuation, upstream_proxy)
        threading.Thread(target=listener.serve_forever, daemon=True).start()
    proxy = urlunsplit(("http", urlsplit(relay_url).netloc, "", "", ""))
    try:
        process, pipe = _start_worker(_login_worker, proxy, login_url, server_url, username, password)
        try:
            result, session = _receive_worker(pipe, _TIMEOUT)
        finally:
            if continuation is not None:
                continuation.close()
            _stop_worker(process)
    finally:
        if listener is not None:
            listener.shutdown()
            listener.server_close()
    if continuation is not None and continuation.error is not None:
        raise continuation.error
    if result == "client_certificate":
        raise ClientCertificateError(session)
    if result != "ok":
        if session == _MFA_REQUIRED_DETAIL:
            raise MfaRequired()
        if session == _MFA_UNAVAILABLE_DETAIL:
            raise MfaError("mfa_unavailable")
        from etebase import etebase_python

        raise etebase_python.Error(session)
    if relay is None:
        # Same SDK session as a direct login: the worker restored the real URL.
        return session

    # This provenance marker is written only after real SDK login and stores
    # its original server independently of the mutable account URL setting.
    return _SESSION_PREFIX + json.dumps([server_url, session], separators=(",", ":"))


def restore(account_class, client_class, server_url, session, *, offline=False):
    if not session.startswith(_SESSION_PREFIX):
        # The native SDK uses the URL embedded in older blobs; never redirect
        # those blobs to a certificate-enrolled server on the basis of metadata.
        return account_class.restore(client_class("silentsuite-bridge", server_url), session, None)

    original_url, sdk_session = json.loads(session[len(_SESSION_PREFIX):])
    if not _server_key(original_url) or _server_key(original_url) != _server_key(server_url):
        raise ValueError("The Bridge mTLS session belongs to a different server; sign in again")
    if offline:
        # Computing an invitation fingerprint is a local SDK operation.
        return account_class.restore(client_class("silentsuite-bridge", original_url), sdk_session, None)
    relay = _relay(original_url)
    if relay is None:
        raise ValueError("The original Bridge mTLS server is no longer enrolled; sign in again")
    account = account_class.restore(client_class("silentsuite-bridge", original_url), sdk_session, None)
    account.force_server_url(relay[0])
    return account


def _bind_relay(server, tls, mfa=None, proxy=None):
    hostname, port, base_path = server
    capability = secrets.token_urlsafe(32)
    login_capability = secrets.token_urlsafe(32)
    authority_host = f"[{hostname}]" if ":" in hostname else hostname.encode("idna").decode("ascii")
    login_authority = f"{authority_host}:{port}" if port != 80 else authority_host
    # A code relay serves only the SDK in the login worker, which stops
    # reading after _SDK_TIMEOUT; waiting longer upstream only delays a reply
    # nobody takes.
    timeout = 120 if mfa is None else _SDK_TIMEOUT

    def _connect():
        if tls is None:
            return http.client.HTTPConnection(hostname, port, timeout=timeout)
        if proxy is None:
            return http.client.HTTPSConnection(hostname, port, context=tls, timeout=timeout)
        # CONNECT tunnel: the proxy sees only host and port; TLS is still
        # verified against the server's own name.
        proxy_host, proxy_port, proxy_headers = proxy
        connection = http.client.HTTPSConnection(proxy_host, proxy_port, context=tls, timeout=timeout)
        connection.set_tunnel(hostname, port, proxy_headers)
        return connection

    def _send(api_path, body, request_headers):
        """POST one msgpack request upstream and return status, headers and body."""
        headers = {name: request_headers[name] for name in ("Accept", "User-Agent") if name in request_headers}
        headers["Content-Type"] = "application/msgpack"
        connection = _connect()
        try:
            connection.request("POST", f"{base_path}/{api_path}", body, headers)
            response = connection.getresponse()
            payload = response.read(_MAX_MFA_REPLY + 1)
            if len(payload) > _MAX_MFA_REPLY:
                raise ValueError("2FA reply is too large")
            reply_headers = {name: response.getheader(name, "") for name in ("Content-Type", "Retry-After")}
            return response.status, reply_headers, payload
        finally:
            connection.close()

    class RelayHandler(BaseHTTPRequestHandler):
        def setup(self):
            self.request.settimeout(120)
            super().setup()

        def log_message(self, *_args):
            # The path is a capability and SDK requests carry account credentials.
            pass

        def _forward(self):
            try:
                request = urlsplit(self.path)
            except ValueError:
                self.send_error(400)
                return
            token, _, api_path = request.path[1:].partition("/")
            host = self.headers.get_all("Host")
            is_sync = (
                not request.scheme and not request.netloc
                and host == [f"127.0.0.1:{self.server.server_port}"]
                and secrets.compare_digest(token.encode(), capability.encode())
            )
            is_login = (
                request.scheme == "http" and request.netloc == login_authority
                and host == [login_authority]
                and secrets.compare_digest(token.encode(), login_capability.encode())
            )
            if (
                not (is_sync or is_login)
                or not api_path.startswith("api/v1/")
                or any(part in {".", ".."} or "/" in part or "\\" in part for part in map(unquote, api_path.split("/")))
            ):
                self.send_error(404)
                return

            lengths = self.headers.get_all("Content-Length", [])
            if self.headers.get("Transfer-Encoding") or len(lengths) > 1:
                self.send_error(400)
                return
            try:
                size = int(lengths[0]) if lengths else 0
            except ValueError:
                self.send_error(400)
                return
            if not 0 <= size <= _MAX_BODY:
                self.send_error(413)
                return

            path = f"{base_path}/{api_path}"
            if request.query:
                path += f"?{request.query}"
            headers = {name: self.headers[name] for name in _HEADERS if name in self.headers}
            upstream = _connect()
            try:
                body = self.rfile.read(size) if lengths else None
                if body is not None and len(body) != size:
                    self.send_error(400)
                    return
                upstream.request(self.command, path, body, headers)
                response = upstream.getresponse()
                reply = None
                if (
                    mfa is not None and is_login and self.command == "POST"
                    and api_path == _MFA_LOGIN_PATH and response.status == 401
                ):
                    challenge = response.read(_MAX_MFA_REPLY + 1)
                    upstream.close()
                    if len(challenge) <= _MAX_MFA_REPLY:
                        reply = mfa.finish(challenge, lambda target, data: _send(target, data, headers))
                    reply = reply or (401, response.getheader("Content-Type"), challenge)
            except (OSError, ValueError, http.client.HTTPException) as exc:
                upstream.close()
                alert = _certificate_alert(exc)
                if alert:
                    payload = msgpack.packb({"detail": alert}, use_bin_type=True)
                    self.send_response(502)
                    self.send_header("Content-Type", "application/msgpack")
                    self.send_header("Content-Length", str(len(payload)))
                    self.end_headers()
                    self.wfile.write(payload)
                else:
                    self.send_error(502, "Could not reach the mTLS server")
                return
            if reply is not None:
                status, content_type, payload = reply
                self.send_response(status)
                if content_type:
                    self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)
                return
            try:
                self.send_response(response.status)
                if content_type := response.getheader("Content-Type"):
                    self.send_header("Content-Type", content_type)
                if response.length is not None:
                    self.send_header("Content-Length", str(response.length))
                self.end_headers()
                while chunk := response.read(65536):
                    self.wfile.write(chunk)
            except (OSError, http.client.HTTPException):
                # The client sees a truncated response if the upstream closes early.
                self.close_connection = True
            finally:
                upstream.close()

        # Handler names are dispatched by BaseHTTPRequestHandler.
        do_GET = do_POST = do_PUT = do_PATCH = do_DELETE = _forward  # noqa: N815

    listener = ThreadingHTTPServer(("127.0.0.1", 0), RelayHandler)
    return listener, (
        f"http://127.0.0.1:{listener.server_port}/{capability}/",
        f"http://{login_authority}/{login_capability}/",
    )
