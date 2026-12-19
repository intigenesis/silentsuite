"""Check certificate and hostname verification of the installed Etebase build.

Usage: python scripts/check_linux_etebase_tls.py

Run in the Linux release build environment after scripts/check_frozen_etebase.py,
which proves the installed etebase extension is the one bundled in the binary.
Etebase does its own TLS (Rust native-tls on the statically linked OpenSSL), so
Python's ssl settings do not apply to it. This exercises that stack offline
against a local HTTPS server and a throwaway CA:

  1. a certificate from an untrusted CA is rejected;
  2. a trusted certificate (CA given through SSL_CERT_FILE) for another host name
     is rejected;
  3. a trusted certificate for the right host name is accepted.

Each case runs in a fresh interpreter, so no TLS state carries over between them.
A rejection counts only if no request reached the server (the handshake failed)
and the error names certificate or host name verification, so an unrelated
connection error cannot pass as a TLS rejection.
"""

from __future__ import annotations

import datetime
import http.server
import os
import re
import ssl
import subprocess
import sys
import tempfile
import threading
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

PROBE = """
import sys
import etebase
try:
    result = etebase.Account.is_etebase_server(etebase.Client("tls-check", sys.argv[1]))
except Exception as error:
    print(f"rejected: {type(error).__name__}: {error}")
    sys.exit(3)
print(f"accepted: {result}")
sys.exit(0 if result is True else 4)
"""


def _name(common_name: str) -> x509.Name:
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])


def make_ca(directory: Path, label: str) -> tuple[x509.Certificate, ec.EllipticCurvePrivateKey, Path]:
    key = ec.generate_private_key(ec.SECP256R1())
    now = datetime.datetime.now(datetime.timezone.utc)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(_name(f"Bridge TLS check {label} CA"))
        .issuer_name(_name(f"Bridge TLS check {label} CA"))
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(hours=1))
        .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=False,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=False,
                key_cert_sign=True,
                crl_sign=True,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(key, hashes.SHA256())
    )
    path = directory / f"{label}-ca.pem"
    path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    return certificate, key, path


def make_leaf(directory: Path, ca: x509.Certificate, ca_key, host: str, label: str) -> tuple[Path, Path]:
    key = ec.generate_private_key(ec.SECP256R1())
    now = datetime.datetime.now(datetime.timezone.utc)
    certificate = (
        x509.CertificateBuilder()
        .subject_name(_name(host))
        .issuer_name(ca.subject)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(hours=1))
        .add_extension(x509.SubjectAlternativeName([x509.DNSName(host)]), critical=False)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(x509.ExtendedKeyUsage([x509.oid.ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(ca_key.public_key()), critical=False
        )
        .sign(ca_key, hashes.SHA256())
    )
    cert_path = directory / f"{label}.pem"
    key_path = directory / f"{label}.key"
    cert_path.write_bytes(certificate.public_bytes(serialization.Encoding.PEM))
    key_path.write_bytes(
        key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        )
    )
    return cert_path, key_path


# What native-tls/OpenSSL reports for both an untrusted chain and a host name
# mismatch (OpenSSL checks the name during chain verification).
VERIFY_ERROR = re.compile(r"SSL routines:tls_post_process_server_certificate:certificate verify failed")


class _IsEtebase(http.server.BaseHTTPRequestHandler):
    served = 0

    def do_GET(self) -> None:  # noqa: N802 (http.server naming)
        type(self).served += 1
        found = self.path.rstrip("/").endswith("/api/v1/authentication/is_etebase")
        self.send_response(200 if found else 404)
        self.send_header("Content-Length", "0")
        self.end_headers()

    def log_message(self, *args) -> None:
        pass


def serve(cert: Path, key: Path) -> http.server.HTTPServer:
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _IsEtebase)
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(cert, key)
    server.socket = context.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def probe(port: int, cert_file: Path, home: Path) -> tuple[int, str]:
    env = {key: value for key, value in os.environ.items() if not key.startswith("SSL_CERT_")}
    env["SSL_CERT_FILE"] = str(cert_file)
    # An empty directory, so only SSL_CERT_FILE can supply trust.
    env["SSL_CERT_DIR"] = str(home)
    result = subprocess.run(
        [sys.executable, "-c", PROBE, f"https://localhost:{port}/"],
        env=env,
        capture_output=True,
        text=True,
        timeout=60,
    )
    return result.returncode, (result.stdout + result.stderr).strip()


def main() -> None:
    with tempfile.TemporaryDirectory() as scratch:
        directory = Path(scratch)
        empty = directory / "empty"
        empty.mkdir()
        trusted, trusted_key, trusted_pem = make_ca(directory, "trusted")
        untrusted, untrusted_key, _ = make_ca(directory, "untrusted")
        cases = [
            ("untrusted CA", make_leaf(directory, untrusted, untrusted_key, "localhost", "untrusted"), False),
            ("wrong host name", make_leaf(directory, trusted, trusted_key, "other.invalid", "wronghost"), False),
            ("trusted CA and host name", make_leaf(directory, trusted, trusted_key, "localhost", "good"), True),
        ]
        failed = False
        for label, (cert, key), should_pass in cases:
            _IsEtebase.served = 0
            server = serve(cert, key)
            try:
                code, output = probe(server.server_address[1], trusted_pem, empty)
            finally:
                server.shutdown()
                server.server_close()
            served = _IsEtebase.served
            if should_pass:
                ok = code == 0 and served == 1
            else:
                ok = code == 3 and served == 0 and bool(VERIFY_ERROR.search(output))
            print(f"{'ok  ' if ok else 'FAIL'} {label}: exit {code}, requests served {served}: {output}")
            failed |= not ok
        if failed:
            sys.exit("ERROR: Etebase TLS verification check failed")
    print("Etebase TLS verification check passed")


if __name__ == "__main__":
    main()
