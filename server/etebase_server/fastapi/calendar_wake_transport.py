"""One HTTPS POST to the operator's push server, at an address checked to be public."""

import http.client
import socket
import ssl
import subprocess
from threading import Timer
from time import monotonic

from etebase_server.hosted_caldav.parsing.external_dav_parse import ProviderError, _retry_after
from etebase_server.hosted_caldav.transport import _resolve

PORT = 443


class PushUnavailable(Exception):
    """A problem with the push server itself, not with one registration. Holds a fixed code only."""

    def __init__(self, code):
        super().__init__(code)
        self.code = code


def resolve(host):
    """Return one public IPv4 address. Refuse the host if any of its addresses is not public."""
    try:
        return _resolve(host)
    except ProviderError:
        raise PushUnavailable("private_origin") from None
    except (OSError, ValueError, subprocess.SubprocessError):
        raise PushUnavailable("unreachable") from None


def _tls_context():
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
    context.minimum_version = ssl.TLSVersion.TLSv1_2
    context.load_default_certs()
    return context


def _shut(handle):
    try:
        handle.shutdown(socket.SHUT_RDWR)
    except OSError:
        pass


def post(host, address, target, body, deadline):
    """Send `body` and return the status and Retry-After seconds. The response body is not read."""
    try:
        remaining = deadline - monotonic()
        if remaining <= 0:
            raise TimeoutError
        context = _tls_context()
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as raw:
            raw.settimeout(remaining)
            raw.connect((address, PORT))
            if raw.getpeername() != (address, PORT):
                raise PushUnavailable("private_origin")
            # A socket timeout restarts with every received byte. This is a hard limit: it shuts the
            # connection down through a second handle, because signals only work on the main thread.
            with raw.dup() as handle:
                timer = Timer(max(0, deadline - monotonic()), _shut, (handle,))
                timer.daemon = True
                timer.start()
                try:
                    with context.wrap_socket(raw, server_hostname=host) as tls:
                        answer = _exchange(host, tls, target, body)
                        # http.client takes headers cut off by the timer for complete ones.
                        if monotonic() >= deadline:
                            raise TimeoutError
                        return answer
                finally:
                    timer.cancel()
                    timer.join()
    except (OSError, ValueError, http.client.HTTPException):
        raise PushUnavailable("unreachable") from None


def _exchange(host, tls, target, body):
    connection = http.client.HTTPConnection(host, PORT)
    connection.auto_open = 0  # Never reconnect through hostname resolution.
    connection.sock = tls
    try:
        connection.request("POST", target, body=body, headers={
            "Host": host,
            "Connection": "close",
            "Content-Encoding": "aes128gcm",
            "Content-Type": "application/octet-stream",
            "TTL": "3600",
        })
        with connection.getresponse() as response:
            return response.status, _retry_after(response.getheader("Retry-After"))
    finally:
        connection.close()
