"""The push request against a local TLS server, with name resolution and trust replaced."""

import datetime
import socket
import ssl
import time
from threading import Thread
from unittest.mock import Mock

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat
from cryptography.x509.oid import NameOID

from etebase_server.hosted_caldav import transport as dav_transport

from . import calendar_wake_transport as transport

HOST = "push.example.org"
TARGET = "/upAbCdEfGh1234?up=1"


@pytest.fixture(scope="module")
def certificate(tmp_path_factory):
    key = ec.generate_private_key(ec.SECP256R1())
    name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, HOST)])
    now = datetime.datetime.now(datetime.timezone.utc)
    cert = (
        x509.CertificateBuilder()
        .subject_name(name)
        .issuer_name(name)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(days=1))
        .not_valid_after(now + datetime.timedelta(days=1))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName(HOST)]), critical=False)
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .sign(key, hashes.SHA256())
    )
    path = tmp_path_factory.mktemp("tls") / "server.pem"
    path.write_bytes(
        cert.public_bytes(Encoding.PEM)
        + key.private_bytes(Encoding.PEM, PrivateFormat.PKCS8, NoEncryption())
    )
    return str(path)


@pytest.fixture
def serve(certificate, monkeypatch):
    """Start a server that answers one connection with `reply` and records the request."""
    listeners, threads = [], []

    def start(reply, trusted=True):
        listener = socket.create_server(("127.0.0.1", 0))
        listener.settimeout(10)
        listeners.append(listener)
        received = []

        def run():
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.minimum_version = ssl.TLSVersion.TLSv1_2
            context.load_cert_chain(certificate)
            try:
                raw, _ = listener.accept()
                raw.settimeout(10)
                with context.wrap_socket(raw, server_side=True) as tls:
                    data = b""
                    while not data.endswith(b"payload"):
                        data += tls.recv(4096)
                    received.append(data)
                    for part in reply:
                        tls.sendall(part)
            except OSError:
                pass  # The client hung up, which some tests want.

        thread = Thread(target=run, daemon=True)
        thread.start()
        threads.append(thread)
        monkeypatch.setattr(transport, "PORT", listener.getsockname()[1])
        if trusted:
            monkeypatch.setattr(transport, "_tls_context", lambda: ssl.create_default_context(cafile=certificate))
        return received

    yield start
    for listener in listeners:
        listener.close()
    for thread in threads:
        thread.join(10)


def _post(seconds=5):
    return transport.post(HOST, "127.0.0.1", TARGET, b"payload", time.monotonic() + seconds)


@pytest.mark.parametrize("head, expected", [
    (b"200 OK", (200, None)),
    (b"302 Found\r\nLocation: https://elsewhere.example.org/", (302, None)),
    (b"410 Gone", (410, None)),
    (b"429 Too Many Requests\r\nRetry-After: 120", (429, 120)),
    (b"503 Unavailable\r\nRetry-After: soon", (503, None)),
    (b"507 Insufficient Storage", (507, None)),
])
def test_status_without_following_redirects(serve, head, expected):
    received = serve([b"HTTP/1.1 " + head + b"\r\nContent-Length: 0\r\n\r\n"])
    assert _post() == expected
    head, body = received[0].split(b"\r\n\r\n")
    lines = head.decode().split("\r\n")
    fields = {name.lower(): value for name, value in (line.split(": ", 1) for line in lines[1:])}
    assert lines[0] == f"POST {TARGET} HTTP/1.1"
    assert body == b"payload"
    assert fields.pop("accept-encoding", "identity") == "identity"
    assert fields == {
        "host": HOST, "connection": "close", "content-encoding": "aes128gcm", "ttl": "3600",
        "content-type": "application/octet-stream", "content-length": "7",
    }


def test_untrusted_certificate(serve):
    received = serve([], trusted=False)
    with pytest.raises(transport.PushUnavailable) as error:
        _post()
    assert error.value.code == "unreachable" and not received


def _drip():
    yield b"HTTP/1.1 200 OK\r\n"
    for _ in range(100):
        time.sleep(0.1)
        yield b"X-Slow: 1\r\n"


def _endless_header():
    yield b"HTTP/1.1 200 OK\r\nX-Large: "
    for _ in range(100):
        yield b"x" * 4096


@pytest.mark.parametrize("reply", [_drip, _endless_header, lambda: [b"not http\r\n\r\n"], lambda: []])
def test_bad_answers_end_within_the_limit(serve, reply):
    serve(reply())
    started = time.monotonic()
    with pytest.raises(transport.PushUnavailable) as error:
        _post(seconds=1)
    assert error.value.code == "unreachable"
    assert time.monotonic() - started < 3


def test_no_connection_after_the_deadline(monkeypatch):
    connect = Mock()
    monkeypatch.setattr(transport.socket, "socket", connect)
    with pytest.raises(transport.PushUnavailable):
        _post(seconds=-1)
    connect.assert_not_called()


@pytest.mark.parametrize("answer, code", [
    (b"10.0.0.1\n", "private_origin"),
    (b"8.8.8.8\n127.0.0.1\n", "private_origin"),
    (b"2606:4700:4700::1111\n", "private_origin"),
    (OSError(), "unreachable"),
    (dav_transport.subprocess.TimeoutExpired("lookup", 3), "unreachable"),
    (dav_transport.subprocess.CalledProcessError(1, "lookup"), "unreachable"),
])
def test_only_public_addresses(monkeypatch, answer, code):
    run = Mock(side_effect=answer) if isinstance(answer, Exception) else Mock(return_value=Mock(stdout=answer))
    monkeypatch.setattr(dav_transport.subprocess, "run", run)
    with pytest.raises(transport.PushUnavailable) as error:
        transport.resolve(HOST)
    assert error.value.code == code


def test_public_address(monkeypatch):
    monkeypatch.setattr(dav_transport.subprocess, "run", Mock(return_value=Mock(stdout=b"8.8.8.8\n")))
    assert transport.resolve(HOST) == "8.8.8.8"
