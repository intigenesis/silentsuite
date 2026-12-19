"""Check that a frozen Bridge binary carries the etebase native module this build tested.

Usage: python scripts/check_frozen_etebase.py <frozen-binary> --python X.Y.Z [--verify-linux-openssl]
       python scripts/check_frozen_etebase.py --installed-linux-openssl

The second form checks only the installed etebase extension (static OpenSSL
marker and linkage), for environments that test the locally built wheel without
freezing it, such as the SDK continuity lanes.

Run in the release build environment after PyInstaller. It reads the binary's
PyInstaller archive and asserts that the bundled etebase extension is the one
installed here (which the SDK continuity lanes exercise), and on Windows that
python3.dll, which abi3 extensions link against, is bundled too. Loading the module
inside the binary is checked separately by running it with --list-accounts.

On Linux and Windows PyInstaller bundles the file unchanged, so the whole file must
match. On macOS it rewrites load paths and re-signs the copy it bundles, so there the
machine code (the __TEXT,__text section) must match instead. Linux release builds
also check the OpenSSL version and linkage in the packaged Etebase ELF and
the GLIBC requirements of the standalone executable and every bundled ELF.

It also checks the bundled Python runtime: the build interpreter must be the pinned
--python version, and the bundled CPython library, _ssl extension and any separately
bundled OpenSSL library must be the build interpreter's own files. Windows and macOS
use the OpenSSL that ships with the python.org-based interpreter, so there its
version must be on the 3.5 LTS line or newer. On Linux, Python's ssl module uses the
build host's distribution OpenSSL, so its version is only printed. This proves the
binary carries the interpreter this job installed; it does not check where that
interpreter download came from (the pinned setup-python action does).
"""

from __future__ import annotations

import argparse
import hashlib
import os
import platform
import re
import struct
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import TYPE_CHECKING

import etebase.etebase_python as native

if TYPE_CHECKING:
    from PyInstaller.archive.readers import CArchiveReader


def macho_text(data: bytes) -> bytes:
    """The __TEXT,__text section of a thin 64-bit Mach-O."""
    magic, _, _, _, ncmds = struct.unpack_from("<IiiII", data, 0)
    if magic != 0xFEEDFACF:
        sys.exit(f"ERROR: not a thin 64-bit Mach-O (magic {magic:#x})")
    offset = 32
    for _ in range(ncmds):
        cmd, size = struct.unpack_from("<II", data, offset)
        if cmd == 0x19:  # LC_SEGMENT_64
            nsects = struct.unpack_from("<I", data, offset + 64)[0]
            for index in range(nsects):
                section = offset + 72 + index * 80
                name, segment = data[section : section + 16], data[section + 16 : section + 32]
                if name.rstrip(b"\0") == b"__text" and segment.rstrip(b"\0") == b"__TEXT":
                    length = struct.unpack_from("<Q", data, section + 40)[0]
                    start = struct.unpack_from("<I", data, section + 48)[0]
                    return data[start : start + length]
        offset += size
    sys.exit("ERROR: no __TEXT,__text section")


def fingerprint(data: bytes) -> str:
    return hashlib.sha256(macho_text(data) if sys.platform == "darwin" else data).hexdigest()


def macho_slices(data: bytes) -> list[bytes]:
    """The thin Mach-O images in ``data``: itself, or each slice of a universal binary."""
    magic, count = struct.unpack_from(">II", data, 0)
    if magic != 0xCAFEBABE:
        return [data]
    slices = []
    for index in range(count):
        _, _, offset, size, _ = struct.unpack_from(">iiIII", data, 8 + index * 20)
        slices.append(data[offset : offset + size])
    return slices


def runtime_fingerprints(data: bytes) -> set[str]:
    """Fingerprints that survive PyInstaller's bundling (re-signing and thinning on macOS)."""
    if sys.platform != "darwin":
        return {hashlib.sha256(data).hexdigest()}
    return {hashlib.sha256(macho_text(image)).hexdigest() for image in macho_slices(data)}


# Bundled runtime files whose provenance is checked, by file name.
_RUNTIME_NAME = re.compile(
    r"^(?:_ssl\..*(?:pyd|so)|lib(?:ssl|crypto)[-.].*|python3(?:\d+|t)?\.dll|libpython3\.\d+.*\.(?:so|dylib).*|Python)$"
)


def loaded_windows_module(name: str) -> Path | None:
    """Path of a DLL this process has loaded, or None (same lookup as the spec)."""
    import ctypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.GetModuleHandleW.restype = ctypes.c_void_p
    kernel32.GetModuleHandleW.argtypes = [ctypes.c_wchar_p]
    kernel32.GetModuleFileNameW.restype = ctypes.c_uint32
    kernel32.GetModuleFileNameW.argtypes = [ctypes.c_void_p, ctypes.c_wchar_p, ctypes.c_uint32]
    handle = kernel32.GetModuleHandleW(name)
    if not handle:
        return None
    buffer = ctypes.create_unicode_buffer(32768)
    length = kernel32.GetModuleFileNameW(handle, buffer, len(buffer))
    return Path(buffer.value[:length]) if length else None


def build_runtime_files() -> dict[str, list[Path]]:
    """The build interpreter's runtime files, by base name."""
    import ssl  # noqa: F401 (loads _ssl and, on Linux, the libssl it links)

    roots = {Path(sys.base_prefix)}
    paths: set[Path] = set()
    if sys.platform == "linux":
        # Libraries outside the prefix (the distribution's libssl) are found where
        # this process loaded them from.
        for line in Path("/proc/self/maps").read_text().splitlines():
            parts = line.split(None, 5)
            if len(parts) == 6 and parts[5].startswith("/"):
                paths.add(Path(parts[5]))
    if sys.platform == "win32":
        import cryptography.hazmat.bindings._rust  # noqa: F401 (loads python3t.dll if abi3t)

        for name in ("python3.dll", "python3t.dll"):
            loaded = loaded_windows_module(name)
            if loaded:
                paths.add(loaded)
    for root in roots:
        for directory, _, names in os.walk(root):
            paths.update(Path(directory) / name for name in names if _RUNTIME_NAME.match(name))
    found: dict[str, list[Path]] = {}
    for path in paths:
        if _RUNTIME_NAME.match(path.name) and path.is_file():
            found.setdefault(path.name, []).append(path)
    return found


def check_python_runtime(archive: CArchiveReader, expected: str) -> None:
    import ssl

    if platform.python_version() != expected:
        sys.exit(f"ERROR: build interpreter is Python {platform.python_version()}, not the pinned {expected}")
    print(f"build interpreter Python {platform.python_version()}, {ssl.OPENSSL_VERSION}")
    if sys.platform in ("win32", "darwin") and ssl.OPENSSL_VERSION_INFO[:2] < (3, 5):
        sys.exit(f"ERROR: the interpreter's {ssl.OPENSSL_VERSION} is older than the OpenSSL 3.5 LTS line")
    local = build_runtime_files()
    checked = []
    for name, (_, _, _, _, kind) in archive.toc.items():
        base = name.replace("\\", "/").rsplit("/", 1)[-1]
        # "n" entries are symbolic links (macOS framework layout), not file contents.
        if kind == "n" or not _RUNTIME_NAME.match(base):
            continue
        bundled = runtime_fingerprints(archive.extract(name))
        candidates = local.get(base, [])
        if not any(bundled <= runtime_fingerprints(path.read_bytes()) for path in candidates):
            sys.exit(f"ERROR: bundled {name} does not match the build interpreter's {base} ({candidates})")
        checked.append(base)
    if not any(base.startswith("_ssl.") for base in checked):
        sys.exit("ERROR: no bundled _ssl extension found")
    print(f"bundled Python runtime files match the build interpreter: {sorted(checked)}")


def check_linux_openssl(installed: Path, frozen: bytes) -> None:
    expected_version = b"3.5.10"
    # OpenSSL exposes the bare release string and the full version text. Check the
    # bytes in this extension, where the private static library is linked.
    if not re.search(rb"(?:\x00|OpenSSL )" + re.escape(expected_version) + rb"(?:\x00| )", frozen):
        sys.exit(f"ERROR: frozen etebase lacks the OpenSSL {expected_version.decode()} version marker")
    # The caller already proved the installed file and archive member are identical.
    dynamic = subprocess.check_output(["readelf", "--dynamic", str(installed)], text=True)
    if re.search(r"\(NEEDED\).*\[lib(?:ssl|crypto)(?:-[^\]]+)?\.so(?:[.\]])", dynamic):
        sys.exit("ERROR: frozen etebase dynamically links OpenSSL")
    print(f"frozen etebase contains static OpenSSL {expected_version.decode()}")



def glibc_requirement(elf: Path) -> tuple[int, ...]:
    versions = subprocess.check_output(
        ["readelf", "--version-info", str(elf)], env={**os.environ, "LC_ALL": "C"}, text=True
    )
    names = re.findall(r"\bName: GLIBC_(\d+(?:\.\d+)+)\b", versions)
    return max((tuple(map(int, name.split("."))) for name in names), default=(0,))


def check_linux_glibc(binary: Path, archive: CArchiveReader) -> None:
    # Maximum version needed by the previous standalone release on each architecture.
    floors = {"x86_64": (2, 35), "aarch64": (2, 38)}
    machine = platform.machine()
    if machine not in floors:
        sys.exit(f"ERROR: no frozen Bridge GLIBC floor is recorded for {machine}")
    floor = floors[machine]
    highest = glibc_requirement(binary)
    if highest == (0,):
        sys.exit("ERROR: no GLIBC version requirements found for the frozen executable")
    highest_member = binary.name
    with tempfile.TemporaryDirectory() as scratch:
        # Keep one member at a time. This also covers feature-specific native
        # libraries PyInstaller may load after the basic CLI smoke.
        elf = Path(scratch) / "member.elf"
        for name, (_, _, _, _, kind) in archive.toc.items():
            if kind not in {"b", "x"}:
                continue
            data = archive.extract(name)
            if not data.startswith(b"\x7fELF"):
                continue
            elf.write_bytes(data)
            needed = glibc_requirement(elf)
            if needed > highest:
                highest, highest_member = needed, name
    highest_text = ".".join(map(str, highest))
    floor_text = ".".join(map(str, floor))
    if highest > floor:
        sys.exit(f"ERROR: {highest_member} requires GLIBC {highest_text}, above {machine} floor {floor_text}")
    print(f"frozen Bridge requires at most GLIBC {highest_text} on {machine} (limit {floor_text})")

def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", nargs="?")
    parser.add_argument("--python", help="the pinned interpreter version, e.g. 3.15.3")
    parser.add_argument("--verify-linux-openssl", action="store_true")
    parser.add_argument("--installed-linux-openssl", action="store_true")
    args = parser.parse_args()
    if args.installed_linux_openssl:
        if sys.platform != "linux" or args.binary or args.verify_linux_openssl:
            parser.error("--installed-linux-openssl takes no binary and requires Linux")
        installed = Path(native.__file__)
        check_linux_openssl(installed, installed.read_bytes())
        print(f"installed {installed} is the locally built static-OpenSSL etebase")
        return
    if not args.binary or not args.python:
        parser.error("a frozen binary and --python are required")
    # Imported here so the --installed-linux-openssl form also runs where
    # PyInstaller is not installed (the SDK continuity stacks).
    from PyInstaller.archive.readers import CArchiveReader

    if args.verify_linux_openssl and sys.platform != "linux":
        parser.error("--verify-linux-openssl requires a Linux release build")
    binary = args.binary
    archive = CArchiveReader(binary)
    pyz = archive.open_embedded_archive("PYZ.pyz")
    backend = {
        "linux": "keyring.backends.SecretService",
        "darwin": "keyring.backends.macOS",
        "win32": "keyring.backends.Windows",
    }[sys.platform]
    for module in (backend, "silentsuite_bridge.external_host_store", "cryptography.hazmat.primitives.ciphers.aead"):
        if module not in pyz.toc:
            sys.exit(f"ERROR: frozen Bridge lacks {module}")
    if not any(name.replace("\\", "/").startswith("cryptography/hazmat/bindings/_rust.") for name in archive.toc):
        sys.exit("ERROR: frozen Bridge lacks the cryptography native binding")
    bundled = [name for name in archive.toc if Path(name).name.startswith("etebase_python.")]
    if len(bundled) != 1:
        sys.exit(f"ERROR: expected one bundled etebase extension, found {bundled}")
    installed = Path(native.__file__)
    what = "__TEXT,__text sha256" if sys.platform == "darwin" else "sha256"
    frozen = archive.extract(bundled[0])
    frozen_sha = fingerprint(frozen)
    installed_sha = fingerprint(installed.read_bytes())
    print(f"bundled {bundled[0]} {what} {frozen_sha}")
    print(f"installed {installed} {what} {installed_sha}")
    if frozen_sha != installed_sha:
        sys.exit("ERROR: the bundled etebase extension is not the installed one")
    if args.verify_linux_openssl:
        check_linux_openssl(installed, frozen)
        check_linux_glibc(Path(binary), archive)
    if sys.platform == "win32" and not any(Path(name).name.lower() == "python3.dll" for name in archive.toc):
        sys.exit("ERROR: python3.dll (needed by the abi3 etebase extension) is not bundled")
    if sys.platform == "win32":
        import cryptography.hazmat.bindings._rust  # noqa: F401 (loads python3t.dll if abi3t)

        if loaded_windows_module("python3t.dll") and not any(
            Path(name).name.lower() == "python3t.dll" for name in archive.toc
        ):
            sys.exit("ERROR: python3t.dll (needed by abi3t extensions such as cryptography's) is not bundled")
    check_python_runtime(archive, args.python)
    print("frozen etebase extension check passed")


if __name__ == "__main__":
    main()
