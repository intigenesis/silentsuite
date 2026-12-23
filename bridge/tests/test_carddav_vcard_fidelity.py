"""A contact keeps its field values when it is served over CardDAV and saved back.

Real Radicale WSGI application, storage backend and local cache; the Etebase SDK
managers are scripted (``test_carddav_remote_delete_convergence``). The checks
compare unfolded wire text and stored text. Parsing the text with vobject again
would hide exactly the losses these tests look for.

Each case reads a book that also holds a healthy contact, because one card must
never cost the client the rest of the address book.
"""
import base64
import re
import xml.etree.ElementTree as ET

import pytest
import vobject

from silentsuite_bridge import config
from silentsuite_bridge.radicale import storage as bridge_storage
from tests.test_carddav_remote_delete_convergence import (
    COLLECTION_UID,
    _bridge,
    _remote_collection,
    _remote_item,
    _service,
)
from tests.test_macos_dav_discovery import (
    CARDDAV,
    DAV,
    USERNAME,
    _basic_auth,
    _request,
)
from tests.test_vcard_nickname_list import _call

CARD = "card.vcf"
HEALTHY = "healthy.vcf"
# base64 of b"synthetic-media-bytes"
MEDIA = "c3ludGhldGljLW1lZGlhLWJ5dGVz"


def _content(uid, *extra, version="3.0"):
    names = {_name(line) for line in extra}
    lines = [f"UID:{uid}", "FN:Synthetic Person", "N:Person;Synthetic;;;"]
    lines = [line for line in lines if _name(line) not in names] + list(extra)
    return "\r\n".join(["BEGIN:VCARD", f"VERSION:{version}", *lines, "END:VCARD"]) + "\r\n"


def _name(line):
    """Property name without its group."""
    return re.split("[;:]", line, maxsplit=1)[0].rpartition(".")[2].upper()


def _lines(text, name):
    """Unfolded content lines of one property; the case of ENCODING=b is free."""
    unfolded = re.sub(r"\r?\n[ \t]", "", text)
    return [
        re.sub(r";ENCODING=B(?=[;:])", ";ENCODING=b", line)
        for line in re.split(r"\r?\n", unfolded)
        if _name(line) == name
    ]


def _book(tmp_path, monkeypatch, *lines, version="3.0"):
    app, database, user, remote, _direct = _bridge(tmp_path, monkeypatch)
    # On by default; it would decorate the served FN.
    monkeypatch.setattr(config, "E2EE_LOCK_PREFIX", False)
    items = [
        _remote_item(
            f"remote-{uid}",
            content,
            meta={"name": uid, "dav_href": f"{uid}.vcf"},
            etag=f"etag-{uid}",
        )
        for uid, content in (
            ("healthy", _content("healthy")),
            ("card", _content("card", *lines, version=version)),
        )
    ]
    remote.queue_collection_page(_remote_collection("col-1"), stoken="list-1")
    remote.queue_item_page(*items, stoken="items-1")
    _service(database, user, remote).sync()
    return app, items[1]


def _multiget(app):
    """Return the status and each served href's vCard text, or None for invalid XML."""
    hrefs = "".join(
        f"<d:href>/{USERNAME}/{COLLECTION_UID}/{href}</d:href>" for href in (HEALTHY, CARD)
    )
    body = (
        '<?xml version="1.0" encoding="utf-8"?>'
        '<cr:addressbook-multiget xmlns:d="DAV:" xmlns:cr="urn:ietf:params:xml:ns:carddav">'
        f"<d:prop><d:getetag /><cr:address-data /></d:prop>{hrefs}</cr:addressbook-multiget>"
    ).encode()
    status, _headers, response_body = _request(
        app,
        f"/{USERNAME}/{COLLECTION_UID}/",
        method="REPORT",
        body=body,
        depth="1",
        auth=_basic_auth(),
    )
    if not status.startswith("207"):
        return status, {}
    try:
        root = ET.fromstring(response_body)
    except ET.ParseError:
        return status, None
    return status, {
        response.findtext(f"{DAV}href", "").rsplit("/", 1)[-1]: response.findtext(
            f".//{CARDDAV}address-data"
        )
        for response in root.findall(f"{DAV}response")
    }


def _edit(app, served):
    """Save a served card with one unrelated new line, like a desktop client."""
    edited = served.replace("END:VCARD", "ROLE:Edited\r\nEND:VCARD")
    return _call(app, "PUT", CARD, edited.encode())[0]


def _observe_read(app, item, name):
    """Everything a client sees for the card, so a failure shows its whole effect."""
    stored = item.content
    multiget_status, served = _multiget(app)
    get_status, get_body = _call(app, "GET", CARD)
    return {
        "multiget": multiget_status[:3],
        "valid xml": served is not None,
        "healthy contact": "FN:Synthetic Person" in ((served or {}).get(HEALTHY) or ""),
        "multiget lines": _lines((served or {}).get(CARD) or "", name),
        "get": get_status[:3],
        "get lines": _lines(get_body, name) if get_status.startswith("200") else [],
        "stored unchanged": item.content == stored,
    }


def _intact(line):
    return {
        "multiget": "207",
        "valid xml": True,
        "healthy contact": True,
        "multiget lines": [line],
        "get": "200",
        "get lines": [line],
        "stored unchanged": True,
    }


# Lines that must arrive exactly as stored.
VERBATIM = [
    pytest.param("NOTE:Plain\\, escaped\\; text", id="control-escaped-note"),
    pytest.param("ORG:One\\, Two\\; Three;Unit", id="control-escaped-org"),
    pytest.param("ORG:;Unit;", id="empty-org-components"),
    pytest.param("URL:https://example.test/map?q=1,2", id="comma-url"),
    pytest.param(f"KEY:data:application/octet-stream;base64,{MEDIA}", id="comma-key-data-uri"),
    pytest.param("PHOTO;VALUE=uri:https://example.test/a,b.jpg", id="comma-photo-uri"),
    pytest.param("GENDER:O;synthetic text", id="semicolon-gender"),
    pytest.param("TEL;VALUE=uri:tel:+12025550124;ext=32", id="semicolon-tel-extension"),
    pytest.param("UID:urn:example:a\\,b", id="escaped-uid"),
    pytest.param("PRODID;ENCODING=BASE64:QQ==", id="base64-label-prodid"),
    pytest.param("CATEGORIES;ENCODING=BASE64:QQ==", id="base64-label-categories"),
    pytest.param("item1.CATEGORIES:One,Two", id="grouped-categories"),
]

# (stored line, line a client must receive)
CONVERTED = [
    pytest.param("NOTE:one, two", "NOTE:one\\, two", id="comma-note"),
    pytest.param("FN:Person, Synthetic", "FN:Person\\, Synthetic", id="comma-fn"),
    pytest.param("UID:urn:example:a,b", "UID:urn:example:a\\,b", id="comma-uid"),
    pytest.param(
        "PRODID:-//Example, Inc.//EN", "PRODID:-//Example\\, Inc.//EN", id="comma-prodid"
    ),
    pytest.param("ORG:Smith, Jones", "ORG:Smith\\, Jones", id="comma-org"),
    pytest.param(
        "ORG:Smith, Jones;Research, Lab",
        "ORG:Smith\\, Jones;Research\\, Lab",
        id="comma-org-unit",
    ),
    *(
        pytest.param(
            f"{name};ENCODING=BASE64;TYPE=X-TEST:{MEDIA}",
            f"{name};ENCODING=b;TYPE=X-TEST:{MEDIA}",
            id=f"base64-label-{name.lower()}",
        )
        for name in ("PHOTO", "LOGO", "SOUND", "KEY")
    ),
    pytest.param("SOUND;ENCODING=b:%%%", "SOUND:%%%", id="tolerated-bad-base64"),
    pytest.param(
        # 16 base64 characters once ":" is ignored, so a lenient decoder accepts it.
        "PHOTO;ENCODING=b:file:///photos/ab",
        "PHOTO;VALUE=uri:file:///photos/ab",
        id="tolerated-file-uri",
    ),
    pytest.param(
        "NOTE;ENCODING=8BIT:Synthetic note", "NOTE;ENCODING=8BIT:Synthetic note", id="text-8bit"
    ),
    pytest.param(
        f"NOTE;ENCODING=BASE64:{MEDIA}", f"NOTE;ENCODING=BASE64:{MEDIA}", id="text-base64"
    ),
    pytest.param("NOTE;ENCODING=QUOTED-PRINTABLE:caf=E9", "NOTE:caf=E9", id="qp-wrong-bytes"),
    pytest.param(
        "NOTE;ENCODING=quoted-printable:caf=C3=A9", "NOTE:café", id="qp-lower-case"
    ),
    pytest.param("X-TEST;ENCODING=QUOTED-PRINTABLE:a=00b", "X-TEST:a=00b", id="qp-xml-control"),
    pytest.param(
        "N;ENCODING=QUOTED-PRINTABLE:Ex=3Bample;Ren=C3=A9;;;",
        "N:Ex\\;ample;René;;;",
        id="qp-separator-n",
    ),
    pytest.param(
        "ADR;ENCODING=QUOTED-PRINTABLE:;;Rue=3B 1;Town;;;",
        "ADR:;;Rue\\; 1;Town;;;",
        id="qp-separator-adr",
    ),
    pytest.param(
        "ORG;ENCODING=QUOTED-PRINTABLE:A=3BB;Unit", "ORG:A\\;B;Unit", id="qp-separator-org"
    ),
]


@pytest.mark.parametrize("line", VERBATIM)
def test_line_is_served_as_stored(tmp_path, monkeypatch, line):
    app, item = _book(tmp_path, monkeypatch, line)
    observed = _observe_read(app, item, _name(line))
    assert observed == _intact(line), f"observed {observed!r}"


@pytest.mark.parametrize("line, wire", CONVERTED)
def test_line_is_served_in_readable_form(tmp_path, monkeypatch, line, wire):
    app, item = _book(tmp_path, monkeypatch, line)
    observed = _observe_read(app, item, _name(line))
    assert observed == _intact(wire), f"observed {observed!r}"


@pytest.mark.parametrize("line", VERBATIM)
def test_unrelated_client_edit_keeps_the_line(tmp_path, monkeypatch, line):
    app, item = _book(tmp_path, monkeypatch, line)
    get_status, served = _call(app, "GET", CARD)
    assert get_status.startswith("200"), f"GET {get_status}"

    put_status = _edit(app, served)

    stored = item.content.decode()
    observed = {
        "put": put_status[:1],
        "edit": _lines(stored, "ROLE"),
        "line": _lines(stored, _name(line)),
    }
    assert observed == {"put": "2", "edit": ["ROLE:Edited"], "line": [line]}, (
        f"observed {observed!r}"
    )


@pytest.mark.parametrize("version", ["3.0", "4.0"])
@pytest.mark.parametrize("line, wire", CONVERTED)
def test_converted_line_survives_an_unrelated_edit(tmp_path, monkeypatch, line, wire, version):
    app, item = _book(tmp_path, monkeypatch, line, version=version)
    name = _name(line)
    _status, served = _call(app, "GET", CARD)
    assert _lines(served, name) == [wire]

    assert _edit(app, served).startswith("2")

    stored = item.content.decode()
    assert _lines(stored, "ROLE") == ["ROLE:Edited"]
    assert _lines(stored, name) == [wire]
    assert _observe_read(app, item, name) == _intact(wire)


FILE_URI = "file:///home/u/x.jpg"
# (stored value, served value, served parameters)
MEDIA_VALUES = [
    pytest.param(MEDIA, MEDIA, ";ENCODING=b;TYPE=X-TEST", id="valid"),
    pytest.param("TQ====", "TQ==", ";ENCODING=b;TYPE=X-TEST", id="extra-padding"),
    pytest.param("TQ", "TQ", ";TYPE=X-TEST", id="missing-padding"),
    pytest.param("%%%", "%%%", ";TYPE=X-TEST", id="no-base64"),
    pytest.param("====", "====", ";TYPE=X-TEST", id="only-padding"),
    pytest.param("c3lu*dGhl", "c3lu*dGhl", ";ENCODING=b;TYPE=X-TEST", id="foreign-character"),
    pytest.param(FILE_URI, FILE_URI, ";TYPE=X-TEST;VALUE=uri", id="file-uri"),
]


@pytest.mark.parametrize("name", ["PHOTO", "LOGO", "SOUND", "KEY"])
@pytest.mark.parametrize("label", ["ENCODING=b", "ENCODING=BASE64", "encoding=base64", "BASE64"])
@pytest.mark.parametrize("value, served_value, params", MEDIA_VALUES)
def test_media_label_policy(tmp_path, monkeypatch, name, label, value, served_value, params):
    app, item = _book(tmp_path, monkeypatch, f"item1.{name};{label};TYPE=X-TEST:{value}")
    wire = f"item1.{name}{params}:{served_value}"
    assert _observe_read(app, item, name) == _intact(wire)

    _status, served = _call(app, "GET", CARD)
    assert _edit(app, served).startswith("2")

    assert _lines(item.content.decode(), name) == [wire]
    assert _observe_read(app, item, name) == _intact(wire)


QUOTED_PRINTABLE = [
    pytest.param("NOTE;Encoding=Quoted-Printable:caf=C3=A9", "NOTE:café", id="mixed-case"),
    pytest.param("NOTE;QUOTED-PRINTABLE:caf=C3=A9", "NOTE:café", id="bare-label"),
    pytest.param(
        "NOTE;ENCODING=QUOTED-PRINTABLE;CHARSET=made-up:caf=E9",
        "NOTE;CHARSET=made-up:caf=E9",
        id="unknown-charset",
    ),
    # Decoded first, unescaped once: the same reading as the web app.
    pytest.param("NOTE;ENCODING=QUOTED-PRINTABLE:A=5CnB", "NOTE:A\\nB", id="escaped-break"),
    pytest.param(
        "NOTE;ENCODING=QUOTED-PRINTABLE:A=5C=5CnB", "NOTE:A\\\\nB", id="escaped-backslash"
    ),
    pytest.param(
        "N;CHARSET=SHIFT_JIS;ENCODING=QUOTED-PRINTABLE:=83=5C;Taro;;;",
        "N;CHARSET=SHIFT_JIS:ソ;Taro;;;",
        id="multibyte-with-backslash-byte",
    ),
    # Yamada: its first byte in this charset is ";", here unencoded and encoded.
    pytest.param(
        "N;CHARSET=ISO-2022-JP;ENCODING=QUOTED-PRINTABLE:=1B$B;3ED=1B(B;Taro;;;",
        "N;CHARSET=ISO-2022-JP:山田;Taro;;;",
        id="multibyte-with-separator-byte",
    ),
    pytest.param(
        "N;CHARSET=ISO-2022-JP;ENCODING=QUOTED-PRINTABLE:=1B$B=3B3ED=1B(B;Taro;;;",
        "N;CHARSET=ISO-2022-JP:山田;Taro;;;",
        id="multibyte-with-encoded-separator-byte",
    ),
    # The backslash is encoded, the separator it escapes is not.
    pytest.param(
        "N;ENCODING=QUOTED-PRINTABLE:Smith=5C;Jones;Alex;;;Jr",
        "N:Smith\\;Jones;Alex;;;Jr",
        id="encoded-escape-before-separator",
    ),
    pytest.param(
        "N;ENCODING=QUOTED-PRINTABLE:Smith=5C=3BJones;Alex;;;Jr",
        "N:Smith\\;Jones;Alex;;;Jr",
        id="encoded-escape-and-separator",
    ),
    pytest.param(
        "N;ENCODING=QUOTED-PRINTABLE:Smith=5C=5C;Alex;Lee;Dr;Jr",
        "N:Smith\\\\;Alex;Lee;Dr;Jr",
        id="encoded-backslash-before-separator",
    ),
    pytest.param(
        "N;ENCODING=QUOTED-PRINTABLE:Smith=5C=5C=3BJones;Alex;Lee;Dr;Jr",
        "N:Smith\\\\\\;Jones;Alex;Lee;Dr;Jr",
        id="encoded-backslash-and-separator",
    ),
    pytest.param(
        "N;ENCODING=QUOTED-PRINTABLE:Smith;Alex;Lee;Dr;Jr=5C",
        "N:Smith;Alex;Lee;Dr;Jr\\\\",
        id="encoded-backslash-at-end",
    ),
    pytest.param(
        "NOTE;ENCODING=QUOTED-PRINTABLE:a=5C=0Ab", "NOTE:a\\\\\\nb", id="backslash-before-break"
    ),
    pytest.param(
        "CATEGORIES;ENCODING=QUOTED-PRINTABLE:Team=2C West,Caf=C3=A9",
        "CATEGORIES:Team\\, West,Café",
        id="separator-in-list",
    ),
    pytest.param(
        "NOTE;ENCODING=QUOTED-PRINTABLE:a=0D=0AROLE:b=0Dc=0Ad",
        "NOTE:a\\nROLE:b\\nc\\nd",
        id="breaks-in-text",
    ),
    pytest.param(
        "X-TEST;ENCODING=QUOTED-PRINTABLE:a=0D=0AROLE:b",
        "X-TEST:a\\nROLE:b",
        id="breaks-in-unknown-property",
    ),
    pytest.param(
        "NOTE;ENCODING=QUOTED-PRINTABLE:a=EF=BF=BEb", "NOTE:a=EF=BF=BEb", id="xml-noncharacter"
    ),
]


@pytest.mark.parametrize("line, wire", QUOTED_PRINTABLE)
def test_quoted_printable_is_served_as_text(tmp_path, monkeypatch, line, wire):
    app, item = _book(tmp_path, monkeypatch, line)
    name = _name(line)
    assert _observe_read(app, item, name) == _intact(wire)
    _status, served = _call(app, "GET", CARD)
    assert _lines(served, "ROLE") == [], "a value must not add a property"

    assert _edit(app, served).startswith("2")

    stored = item.content.decode()
    assert _lines(stored, "ROLE") == ["ROLE:Edited"]
    assert _lines(stored, name) == [wire]


@pytest.mark.parametrize("lock", [False, True])
@pytest.mark.parametrize("fn, served_fn", [
    ("FN:Synthetic Person", "Synthetic Person"),
    ("FN;ENCODING=QUOTED-PRINTABLE:Ren=E9", "Ren=E9"),
])
def test_recovered_card_keeps_its_photo_and_name(tmp_path, monkeypatch, lock, fn, served_fn):
    note = "NOTE;ENCODING=QUOTED-PRINTABLE;CHARSET=made-up:caf=E9"
    photo = f"item1.PHOTO:data:image/png;base64,{MEDIA}"
    app, item = _book(tmp_path, monkeypatch, fn, note, photo, version="4.0")
    monkeypatch.setattr(config, "E2EE_LOCK_PREFIX", lock)
    served_photo = [f"item1.PHOTO;ENCODING=b;TYPE=png:{MEDIA}"]

    status, served = _call(app, "GET", CARD)

    assert status.startswith("200")
    assert _lines(served, "FN") == [f"FN:{bridge_storage._E2EE_LOCK_PREFIX if lock else ''}{served_fn}"]
    assert _lines(served, "PHOTO") == served_photo
    assert vobject.readOne(served).photo.value == base64.b64decode(MEDIA)
    assert _edit(app, served).startswith("2")
    stored = item.content.decode()
    assert _lines(stored, "FN") == [f"FN:{served_fn}"]
    assert _lines(stored, "PHOTO") == served_photo
    assert _lines(stored, "NOTE") == ["NOTE;CHARSET=made-up:caf=E9"]


def test_recovered_card_with_odd_labels_does_not_fail_the_book(tmp_path, monkeypatch):
    """The unknown charset once left this card out, which hid what its other lines do."""
    app, item = _book(
        tmp_path,
        monkeypatch,
        "NOTE;ENCODING=QUOTED-PRINTABLE;CHARSET=made-up:caf=E9",
        "PRODID;ENCODING=BASE64:QQ==",
        "UID:urn:example:a,b",
    )
    assert _observe_read(app, item, "PRODID") == _intact("PRODID;ENCODING=BASE64:QQ==")
    assert _observe_read(app, item, "UID") == _intact("UID:urn:example:a\\,b")

    _status, served = _call(app, "GET", CARD)
    assert _edit(app, served).startswith("2")

    stored = item.content.decode()
    assert _lines(stored, "PRODID") == ["PRODID;ENCODING=BASE64:QQ=="]
    assert _lines(stored, "UID") == ["UID:urn:example:a\\,b"]


@pytest.mark.parametrize("stored_uid", ["urn:example:a,b", "urn:example:a\\,b"])
@pytest.mark.parametrize("sent_uid", ["urn:example:a,b", "urn:example:a\\,b"])
def test_uid_with_a_comma_is_one_whole_identity(tmp_path, monkeypatch, stored_uid, sent_uid):
    app, item = _book(tmp_path, monkeypatch, f"UID:{stored_uid}")

    def put(href, uid):
        body = _content("unused", f"UID:{uid}", "ROLE:Edited")
        return _call(app, "PUT", href, body.encode())[0]

    assert put("other.vcf", sent_uid).startswith("409"), "the same UID at another address"
    assert put(CARD, "urn:example:a").startswith("409"), "a cut UID is another contact"
    assert put("other.vcf", "urn:example:a,c").startswith("2"), "only the start is the same"
    assert put(CARD, sent_uid).startswith("2")
    assert _lines(item.content.decode(), "UID") == ["UID:urn:example:a\\,b"]


def test_no_card_property_keeps_a_calendar_behavior():
    """Those fail the whole response on a base64 label or a group prefix."""
    for name, (_min, _max, behavior_id) in vobject.vcard.VCard3_0.knownChildren.items():
        behavior = vobject.base.getBehavior(name, behavior_id)
        if behavior is not None:
            assert behavior.allowGroup, name
            assert not issubclass(behavior, vobject.icalendar.TextBehavior), name


@pytest.mark.parametrize("label", ["QUOTED-PRINTABLE", "Quoted-Printable"])
@pytest.mark.parametrize("href", ["new.vcf", CARD])
def test_client_can_store_quoted_printable(tmp_path, monkeypatch, label, href):
    app, _item = _book(tmp_path, monkeypatch, "NOTE:before")
    body = _content(href.removesuffix(".vcf"), f"NOTE;ENCODING={label}:caf=C3=A9, bar")

    status, _body = _call(app, "PUT", href, body.encode())

    assert status.startswith("2")
    status, served = _call(app, "GET", href)
    assert status.startswith("200")
    assert _lines(served, "NOTE") == ["NOTE:café\\, bar"]


def test_refused_upload_leaves_the_stored_card(tmp_path, monkeypatch):
    app, item = _book(tmp_path, monkeypatch, "NOTE:before")
    stored = item.content
    body = _content("card", "NOTE;ENCODING=QUOTED-PRINTABLE;CHARSET=made-up:caf=E9")

    status, _body = _call(app, "PUT", CARD, body.encode())

    assert status.startswith("400")
    assert item.content == stored


def test_reordered_and_refolded_card_keeps_every_line(tmp_path, monkeypatch):
    lines = [case.values[0] for case in VERBATIM]
    app, item = _book(tmp_path, monkeypatch, *lines)
    _status, served = _call(app, "GET", CARD)
    begin, *body, end = re.sub(r"\r?\n[ \t]", "", served).strip().split("\r\n")
    folded = [
        "\r\n ".join(line[i:i + 30] for i in range(0, len(line), 30)) for line in reversed(body)
    ]

    status, _body = _call(app, "PUT", CARD, "\r\n".join([begin, *folded, end, ""]).encode())

    assert status.startswith("2")
    stored = item.content.decode()
    for name in {_name(line) for line in lines}:
        assert sorted(_lines(stored, name)) == sorted(
            line for line in lines if _name(line) == name
        )


def test_converted_card_keeps_its_stored_etag(tmp_path, monkeypatch):
    app, _item = _book(tmp_path, monkeypatch, f"KEY;ENCODING=BASE64:{MEDIA}")
    body = b'<d:propfind xmlns:d="DAV:"><d:prop><d:getetag /></d:prop></d:propfind>'
    status, _headers, response = _request(
        app, f"/{USERNAME}/{COLLECTION_UID}/{CARD}", body=body, auth=_basic_auth()
    )
    assert status.startswith("207")
    assert ET.fromstring(response).findtext(f".//{DAV}getetag") == '"etag-card"'


def test_group_card_stays_vcard_4(tmp_path, monkeypatch):
    app, _item = _book(
        tmp_path, monkeypatch, "KIND:group", "NOTE;ENCODING=QUOTED-PRINTABLE:caf=E9", version="4.0"
    )
    status, served = _call(app, "GET", CARD)
    assert status.startswith("200")
    assert _lines(served, "VERSION") == ["VERSION:4.0"]
    assert _lines(served, "NOTE") == ["NOTE:caf=E9"]


def test_vcard_behaviors_do_not_reach_calendars():
    text = "\r\n".join([
        "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Synthetic//Test//EN", "BEGIN:VEVENT",
        "UID:event-1", "DTSTART:20260101T100000Z", "SUMMARY:One\\, two\\; three",
        "DESCRIPTION;ENCODING=quoted-printable:kept as before", "URL:https://example.test/",
        "END:VEVENT", "END:VCALENDAR", "",
    ])
    assert bridge_storage._prepare_card_text(text) is text
    calendar = vobject.readOne(text)
    for line in calendar.vevent.getChildren():
        assert not isinstance(line.behavior, type) or not issubclass(
            line.behavior, bridge_storage._VCardRawBehavior
        )
    assert "SUMMARY:One\\, two\\; three\r\n" in calendar.serialize()
