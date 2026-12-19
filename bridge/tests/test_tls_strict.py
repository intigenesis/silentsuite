"""Real TLS handshakes pinning the certificate rules of tls.https_context().

The Bridge keeps Python's strict X.509 checks (VERIFY_X509_STRICT) and partial
chains (VERIFY_X509_PARTIAL_CHAIN) on every interpreter, including a 3.12 source
install. Two leaves that differ only in the Authority Key Identifier show the
strict rule at work. A chain trusted through its intermediate alone shows partial
chains.
"""

from __future__ import annotations

import datetime
import socket
import ssl
import threading

import pytest
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from silentsuite_bridge import tls

NOW = datetime.datetime.now(datetime.timezone.utc)


def _name(common_name):
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, common_name)])


def _key_usage(ca):
    return x509.KeyUsage(
        digital_signature=not ca,
        content_commitment=False,
        key_encipherment=False,
        data_encipherment=False,
        key_agreement=False,
        key_cert_sign=ca,
        crl_sign=ca,
        encipher_only=False,
        decipher_only=False,
    )


def _certificate(subject, key, issuer=None, issuer_key=None, *, ca, aki=True):
    issuer = issuer or subject
    issuer_key = issuer_key or key
    builder = (
        x509.CertificateBuilder()
        .subject_name(_name(subject))
        .issuer_name(_name(issuer))
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(NOW - datetime.timedelta(minutes=5))
        .not_valid_after(NOW + datetime.timedelta(hours=1))
        .add_extension(x509.BasicConstraints(ca=ca, path_length=None), critical=True)
        .add_extension(_key_usage(ca), critical=True)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
    )
    if not ca:
        builder = builder.add_extension(
            x509.SubjectAlternativeName([x509.DNSName("localhost")]), critical=False
        ).add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]), critical=False)
    if aki:
        builder = builder.add_extension(
            x509.AuthorityKeyIdentifier.from_issuer_public_key(issuer_key.public_key()), critical=False
        )
    return builder.sign(issuer_key, hashes.SHA256())


def _pem(*certificates):
    return b"".join(c.public_bytes(serialization.Encoding.PEM) for c in certificates)


@pytest.fixture(scope="module")
def pki(tmp_path_factory):
    directory = tmp_path_factory.mktemp("pki")
    root_key, intermediate_key, leaf_key = (ec.generate_private_key(ec.SECP256R1()) for _ in range(3))
    root = _certificate("Bridge test root", root_key, ca=True)
    intermediate = _certificate("Bridge test intermediate", intermediate_key, "Bridge test root", root_key, ca=True)
    files = {
        "root": _pem(root),
        "intermediate": _pem(intermediate),
        # A and B differ only in the Authority Key Identifier.
        "leaf_a": _pem(_certificate("localhost", leaf_key, "Bridge test root", root_key, ca=False)),
        "leaf_b": _pem(_certificate("localhost", leaf_key, "Bridge test root", root_key, ca=False, aki=False)),
        "leaf_c": _pem(_certificate("localhost", leaf_key, "Bridge test intermediate", intermediate_key, ca=False)),
        "key": leaf_key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        ),
    }
    paths = {}
    for name, data in files.items():
        paths[name] = directory / f"{name}.pem"
        paths[name].write_bytes(data)
    return paths


def _handshake(pki, leaf, trusted):
    """Serve ``leaf`` on 127.0.0.1 and connect as the Bridge would, trusting ``trusted``."""
    server_context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server_context.load_cert_chain(pki[leaf], pki["key"])
    listener = socket.create_server(("127.0.0.1", 0))
    port = listener.getsockname()[1]

    def serve():
        connection, _ = listener.accept()
        try:
            with server_context.wrap_socket(connection, server_side=True):
                pass
        except (ssl.SSLError, OSError):
            pass

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    try:
        client_context = tls.https_context()
        client_context.load_verify_locations(cafile=pki[trusted])
        with socket.create_connection(("127.0.0.1", port), timeout=10) as raw:
            with client_context.wrap_socket(raw, server_hostname="localhost") as connection:
                return connection.version()
    finally:
        thread.join(timeout=10)
        listener.close()


def test_well_formed_chain_is_accepted(pki):
    assert _handshake(pki, "leaf_a", "root")


def test_leaf_without_authority_key_identifier_is_rejected(pki):
    with pytest.raises(ssl.SSLCertVerificationError) as error:
        _handshake(pki, "leaf_b", "root")
    assert "Missing Authority Key Identifier" in error.value.verify_message


def test_trusted_intermediate_anchors_the_chain(pki):
    assert _handshake(pki, "leaf_c", "intermediate")
