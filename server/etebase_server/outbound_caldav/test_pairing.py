import re
from datetime import timedelta
from uuid import uuid4

import pytest
from django.db import DatabaseError, connection
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone
from fastapi.testclient import TestClient

from etebase_server.django import models as native
from etebase_server.fastapi.exceptions import PermissionDenied
from etebase_server.fastapi.main import create_application
from etebase_server.fastapi.test_list_limits import _add_collection, _uid

from . import config, dav_store, pairing, service
from .models import Grant, Pairing
from .test_persistence import BASE, LATEST, ORIGIN, User, add_grant, guard, owner as owner, token, wire

pytestmark = pytest.mark.django_db(transaction=True)
ROOT = BASE + "/pairings"
START = {"label": "Desk assistant", "accessLevel": "read_write"}
Event = native.MfaRateLimitEvent


def client_at(app, ip="192.0.2.1"):
    return TestClient(app, base_url=ORIGIN, client=(ip, 50000), follow_redirects=False)


@pytest.fixture
def client(settings, tmp_path):
    settings.STATIC_ROOT = str(tmp_path)
    settings.ALLOWED_HOSTS = ["calendar.test"]
    settings.ETEBASE_OUTBOUND_CALDAV_ENABLED = True
    settings.ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS = True
    settings.ETEBASE_OUTBOUND_CALDAV_ORIGIN = ORIGIN
    settings.ETEBASE_OUTBOUND_CALDAV_PAIRING_ENABLED = True
    settings.ETEBASE_OUTBOUND_CALDAV_WEB_ORIGIN = None
    return client_at(create_application())


def check(response, status, code=None, retry=None):
    assert response.status_code == status
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["vary"] == "*"
    if code:
        assert response.json() == {"code": code}
    if retry:
        assert response.headers["retry-after"] == str(retry)
    return response.json() if response.content else None


def start(client, **options):
    data = check(client.post(ROOT, json=START | options), 201)
    assert set(data) == {"userCode", "verificationUrl", "pollSecret", "expiresAt", "expiresIn", "interval"}
    assert re.fullmatch(r"[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}", data["userCode"])
    assert re.fullmatch(r"[A-Za-z0-9_-]{43}", data["pollSecret"])
    assert (data["expiresIn"], data["interval"]) == (600, 5)
    return data


def poll(client, data):
    return client.post(ROOT + "/poll", json={"pollSecret": data["pollSecret"]})


def action(client, headers, verb, body):
    return client.post(f"{ROOT}/{verb}?kinds=1", headers=headers, json=body)


def review(client, headers, data):
    body = {"userCode": " " + data["userCode"].lower().replace("-", "") + " "}
    result = check(action(client, headers, "lookup", body), 200)
    assert result == {
        **START, "requestId": result["requestId"], "kinds": list(config.ITEM_BYTES), "expiresAt": data["expiresAt"],
    }
    return body | {"requestId": result["requestId"]}


def selection(source, **options):
    return {
        "mode": "full", "label": "My desk", "zone": "UTC", "accessLevel": "read_write",
        "sources": [{"uid": source.uid, "kind": "events"}],
    } | options


def prepare(client, owner, **options):
    _, source, headers = owner
    data = start(client)
    decision = review(client, headers, data)
    body = decision | {"share": selection(source, **options)}
    result = check(action(client, headers, "prepare", body), 201)
    assert set(result) == {"grant", "expiresAt"} and result["expiresAt"] == data["expiresAt"]
    return data, result["grant"], {"requestId": decision["requestId"], "grantId": result["grant"]["id"]}


def test_gate_precedes_auth_body_and_admission(client, owner, settings):
    _, _, headers = owner
    capability = BASE + "/capability"
    settings.ETEBASE_OUTBOUND_CALDAV_PAIRING_ENABLED = False
    for method, path in [("GET", "?kinds=1"), ("POST", ""), ("POST", "/poll")] + [
        ("POST", f"/{verb}?kinds=1") for verb in ("lookup", "prepare", "deny", "finish")
    ]:
        for auth in ({}, headers):
            check(client.request(method, ROOT + path, headers=auth, content=b"bad"), 404, "not_found")
    assert not Event.objects.exists()
    assert "agentPairing" not in client.get(capability + "?kinds=1", headers=headers).json()
    settings.ETEBASE_OUTBOUND_CALDAV_PAIRING_ENABLED = True
    settings.ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS = False
    check(client.post(ROOT, json=START), 404, "not_found")
    settings.ETEBASE_OUTBOUND_CALDAV_SAFE_INGRESS = True
    assert client.get(capability, headers=headers).json() == {"enabled": True}
    assert client.get(capability + "?kinds=1", headers=headers).json()["agentPairing"] is True
    assert start(client)["verificationUrl"] == ORIGIN + "/settings/external-sharing"
    settings.ETEBASE_OUTBOUND_CALDAV_WEB_ORIGIN = "https://web.test/"
    assert start(client)["verificationUrl"] == "https://web.test/settings/external-sharing"
    for origin in ("http://web.test", "https://web.test/path", "https://web.test:65536", "https://a@web.test", ""):
        settings.ETEBASE_OUTBOUND_CALDAV_WEB_ORIGIN = origin
        check(client.post(ROOT, json=START), 404, "not_found")
        assert "agentPairing" not in client.get(capability + "?kinds=1", headers=headers).json()
    add_grant(client, owner)


def test_request_boundary(client, owner, monkeypatch):
    _, _, headers = owner
    for auth in (headers, {"Cookie": "a=b"}, {"Authorization": "Basic invalid"}):
        for path in (ROOT, ROOT + "/poll"):
            check(client.post(path, headers=auth, json=START), 400, "invalid_request")
    for auth in ({}, {"Authorization": "Basic invalid"}, {"Authorization": "Token " + "x" * 40}):
        check(action(client, auth, "lookup", {}), 401, "unauthorized")
    for query in ("", "?kinds=1&kinds=1", "?kinds=1&x=y", "?kinds=0"):
        check(client.get(ROOT + query, headers=headers), 400, "invalid_request")
    check(client.post(ROOT + "?x=y", json=START), 400, "invalid_request")
    check(client.post(ROOT + "/", json=START), 404, "not_found")
    check(client.post("http://calendar.test" + ROOT, json=START), 404, "not_found")
    check(client.post(ROOT, headers={"Host": "other.test"}, json=START), 404, "not_found")
    check(client.put(ROOT), 405, "method_not_allowed")
    check(client.get(ROOT + "/poll"), 405, "method_not_allowed")
    content = {"Content-Type": "application/json"}
    for raw in (b'{"label":"x","label":"y","accessLevel":"read_only"}', b'\xff', b'[]'):
        check(client.post(ROOT, headers=content, content=raw), 400, "invalid_request")
    check(client.post(ROOT, headers=content, content=b"x" * 4097), 413, "capacity")
    check(client.post(ROOT, content=b"{}"), 400, "invalid_request")
    for patch in (
        {"label": " "}, {"label": "x\n"}, {"label": "a\u202eb"}, {"label": "x" * 65},
        {"accessLevel": "admin"}, {"kinds": None}, {"kinds": []}, {"kinds": ["events", "events"]},
        {"kinds": ["other"]}, {"redirect": "https://other.test"},
    ):
        check(client.post(ROOT, json=START | patch), 400, "invalid_request")
    for value in ("Ａ" * 10, "A" * 4 + "-" + "A" * 6, "I" * 10):
        check(action(client, headers, "lookup", {"userCode": value}), 400, "invalid_request")

    def refuse(_token):
        raise PermissionDenied(detail="private detail")

    with monkeypatch.context() as patch:
        patch.setattr("etebase_server.outbound_caldav.owner.authenticate_token", refuse)
        check(action(client, headers, "prepare", {}), 403, "forbidden")

    async def timeout(self):
        raise TimeoutError

    monkeypatch.setattr("starlette.requests.Request.body", timeout)
    check(client.post(ROOT, json=START), 408, "request_timeout")


def test_only_pickup_releases_a_grant(client, owner, monkeypatch):
    _, source, headers = owner
    now = timezone.now()
    monkeypatch.setattr(timezone, "now", lambda: now)
    data, grant, finish = prepare(client, owner)
    url = f"{BASE}/grants/{grant['id']}"
    row = Grant.objects.get()
    # Even knowledge of a matching verifier must not permit early DAV access.
    row.verifier = service.password_verifier(bytes(row.salt), "x" * 43)
    row.save(update_fields=["verifier"])
    assert dav_store.authenticate(row.username, "x" * 43) is None
    check(poll(client, data), 202, "authorization_pending", 5)
    for state in ("preparing", "ready"):
        waiting = check(client.get(ROOT + "?kinds=1", headers=headers), 200)
        assert waiting == {"pairings": [{
            "grantId": grant["id"], "state": state, "label": "My desk", "expiresAt": data["expiresAt"],
        }]}
        for query in ("", "?kinds=1"):
            assert client.get(BASE + "/grants" + query, headers=headers).json() == {"grants": []}
            check(client.get(url + "/state" + query, headers=headers), 404, "not_found")
        for path, body in (
            ("publish", guard(grant) | {"full": []}), ("unavailable", guard(grant)),
            ("busy-add", guard(grant) | {"changed": [], "intervals": []}),
            (f"work/{uuid4()}/reject", {"generation": 0, "reason": "conflict"}),
            (f"work/{uuid4()}/commit", guard(grant) | {"item": wire(_uid("item"))}),
        ):
            check(client.post(f"{url}/{path}?kinds=1", headers=headers, json=body), 404, "not_found")
        check(action(client, headers, "finish", finish), 204)
    now += timedelta(seconds=2)
    check(poll(client, data), 429, "rate_limited", 3)
    now += timedelta(seconds=3)
    login = check(poll(client, data), 200)
    assert login == {
        "username": row.username, "password": login["password"], "accessLevel": "read_write",
        "davUrl": ORIGIN + "/outbound-caldav/",
        "collections": [{"kind": "events", "davPath": f"/outbound-caldav/calendars/{row.pk}/full/"}],
    }
    assert len(login["password"]) == 43
    assert dav_store.authenticate(login["username"], login["password"]) == grant["id"]
    assert client.get(url + "/state", headers=headers).json()["grant"]["sourceUid"] == source.uid
    assert not Pairing.objects.exists()
    check(poll(client, data), 410, "invalid_or_expired")

    def discover():
        return client.request(
            "PROPFIND", login["collections"][0]["davPath"], headers={"Depth": "0"},
            auth=(login["username"], login["password"]),
        ).status_code

    assert discover() == 503
    check(client.post(url + "/publish", headers=headers, json=guard(grant) | {"full": []}), 200)
    assert discover() == 207
    check(client.delete(url + "?kinds=1", headers=headers), 204)
    assert discover() == 401
    assert dav_store.authenticate(login["username"], login["password"]) is None


def test_scope_and_first_decision(client, owner):
    user, source, headers = owner
    other = User.objects.create_user(username="other", password=None)
    other_headers = token(other)
    foreign = _add_collection(other)
    deleted = _add_collection(user)
    native.CollectionItemRevision.objects.filter(item=deleted.main_item).update(deleted=True)
    data = start(client, kinds=["events"], accessLevel="read_only")
    code = {"userCode": data["userCode"]}
    review_data = check(action(client, headers, "lookup", code), 200)
    assert review_data["kinds"] == ["events"] and review_data["accessLevel"] == "read_only"
    decision = code | {"requestId": review_data["requestId"]}
    share = selection(source, accessLevel="read_only")
    for patch in (
        {"mode": "scheduler"}, {"accessLevel": "read_write"}, {"sourceUid": None}, {"busySourceUids": []},
        {"sources": []}, {"sources": share["sources"] * 2}, {"sources": share["sources"] * 9},
        {"sources": [{"kind": "tasks", "uid": source.uid}]}, {"zone": "Not/AZone"},
    ):
        check(action(client, headers, "prepare", decision | {"share": share | patch}), 400, "invalid_request")
    omitted = {key: value for key, value in share.items() if key != "accessLevel"}
    check(action(client, headers, "prepare", decision | {"share": omitted}), 400, "invalid_request")
    for wrong in (foreign, deleted):
        body = decision | {"share": selection(wrong, accessLevel="read_only")}
        check(action(client, headers, "prepare", body), 404, "not_found")
    stale = decision | {"requestId": str(uuid4())}
    check(action(client, headers, "prepare", stale | {"share": share}), 404, "not_found")
    check(action(client, headers, "deny", stale), 404, "not_found")
    check(action(client, other_headers, "deny", decision), 204)
    check(action(client, headers, "prepare", decision | {"share": share}), 404, "not_found")
    check(action(client, headers, "lookup", code), 404, "not_found")
    check(poll(client, data), 403, "access_denied")
    row = Pairing.objects.get()
    assert row.label == "" and row.kinds == [] and row.state == "denied"
    assert not Grant.objects.exists()


def test_mixed_selection_and_owner_binding(client, owner):
    user, source, headers = owner
    stranger = token(User.objects.create_user(username="other", password=None))
    kinds = ("tasks", "contacts", "events", "notes", "notes")
    sources = [{"uid": (source if not i else _add_collection(user)).uid, "kind": kind} for i, kind in enumerate(kinds)]
    data, grant, finish = prepare(client, owner, accessLevel="read_only", sources=sources)
    url = f"{BASE}/grants/{grant['id']}?kinds=1"
    assert client.get(ROOT + "?kinds=1", headers=stranger).json() == {"pairings": []}
    check(action(client, stranger, "finish", finish), 404, "not_found")
    check(action(client, headers, "finish", finish | {"grantId": str(uuid4())}), 404, "not_found")
    check(client.delete(url, headers=stranger), 404, "not_found")
    check(action(client, headers, "finish", finish), 204)
    result = check(poll(client, data), 200)
    homes = ("calendars", "addressbooks", "calendars", "notes", "notes")
    expected = [
        {"kind": kind, "davPath": f"/outbound-caldav/{home}/{grant['id']}/{kind}-{i}/"}
        for i, (kind, home) in enumerate(zip(kinds, homes), 1)
    ]
    assert result["collections"] == expected
    assert result["accessLevel"] == "read_only"
    assert client.get(BASE + "/grants?kinds=1", headers=headers).json()["grants"] == [grant]


@pytest.mark.parametrize("reason", ["inactive", "primary", "extra", "membership", "account"])
def test_source_and_account_loss_cancels_pickup(client, owner, reason):
    user, source, headers = owner
    extra = _add_collection(user)
    sources = [{"uid": row.uid, "kind": "events"} for row in (source, extra)]
    data, _, finish = prepare(client, owner, sources=sources)
    check(action(client, headers, "finish", finish), 204)
    if reason == "inactive":
        User.objects.filter(pk=user.pk).update(is_active=False)
    elif reason == "account":
        user.delete()
    elif reason == "membership":
        native.CollectionMember.objects.filter(collection=extra).delete()
    else:
        (source if reason == "primary" else extra).delete()
    check(poll(client, data), 410, "invalid_or_expired")
    assert not Grant.objects.exists() and not Pairing.objects.exists()


def test_capacity_expiry_and_off_switch_revoke(client, owner, monkeypatch, settings):
    _, source, headers = owner
    monkeypatch.setattr(config, "MAX_GRANTS", 1)
    first, grant, _ = prepare(client, owner)
    url = f"{BASE}/grants/{grant['id']}"
    check(client.delete(url, headers=headers), 404, "not_found")
    settings.ETEBASE_OUTBOUND_CALDAV_PAIRING_ENABLED = False
    check(poll(client, first), 404, "not_found")
    check(client.get(url + "/state", headers=headers), 404, "not_found")
    check(client.delete(url + "?kinds=1", headers=headers), 204)
    settings.ETEBASE_OUTBOUND_CALDAV_PAIRING_ENABLED = True
    check(poll(client, first), 410, "invalid_or_expired")
    data, grant, finish = prepare(client, owner)
    check(action(client, headers, "finish", finish), 204)
    expires = Pairing.objects.get().expires_at
    manual = {"mode": "full", "sourceUid": source.uid, "label": "Manual", "zone": "UTC"}
    check(client.post(BASE + "/grants", headers=headers, json=manual), 409, "capacity")
    decision = review(client, headers, start(client))
    check(action(client, headers, "prepare", decision | {"share": selection(source)}), 409, "capacity")
    monkeypatch.setattr(timezone, "now", lambda: expires)
    check(poll(client, data), 410, "invalid_or_expired")
    check(action(client, headers, "finish", finish), 404, "not_found")
    settings.ETEBASE_OUTBOUND_CALDAV_PAIRING_ENABLED = False
    add_grant(client, owner)
    assert not Grant.objects.filter(pk=grant["id"]).exists()


def test_lookup_verifiers_collisions_and_fixed_errors(client, owner, monkeypatch, caplog):
    _, _, headers = owner
    data = start(client)
    row = Pairing.objects.get()
    assert row.expires_at - row.created_at == timedelta(seconds=600)
    assert len({bytes(value) for value in (
        row.salt, row.code_index, row.code_verifier, row.poll_index, row.poll_verifier
    ) if len(value) == 32}) == 5
    with monkeypatch.context() as patch:
        patch.setattr(pairing, "issue_secret", lambda: data["pollSecret"])
        check(client.post(ROOT, json=START), 503, "unavailable", 1)
    assert Pairing.objects.count() == 1
    Pairing.objects.update(code_verifier=bytes(32), poll_verifier=bytes(32))
    check(action(client, headers, "lookup", {"userCode": data["userCode"]}), 404, "not_found")
    check(poll(client, data), 410, "invalid_or_expired")
    assert Pairing.objects.get().next_poll_at == row.created_at

    def fail(*args, **kwargs):
        raise DatabaseError(data["pollSecret"])

    with monkeypatch.context() as patch:
        def unexpected(*args):
            raise RuntimeError(data["pollSecret"])

        patch.setattr(pairing, "poll", unexpected)
        check(poll(client, data), 500, "request_failed")
    monkeypatch.setattr(pairing.mfa_service, "record_rate_limit_event", fail)
    check(poll(client, data), 503, "unavailable", 1)
    assert all(value not in caplog.text for value in (data["pollSecret"], data["userCode"], START["label"]))


def test_deadline_and_abandoned_reservations(client, owner, settings, monkeypatch):
    _, _, headers = owner
    now = timezone.now()
    monkeypatch.setattr(timezone, "now", lambda: now)
    data, _, _ = prepare(client, owner)
    pending = start(client)
    denied = start(client)
    check(action(client, headers, "deny", review(client, headers, denied)), 204)
    now += timedelta(seconds=599)
    check(poll(client, data), 202, "authorization_pending", 5)
    check(poll(client, denied), 403, "access_denied")
    now += timedelta(seconds=1)
    for request in (data, pending, denied):
        check(poll(client, request), 410, "invalid_or_expired")
    check(action(client, headers, "lookup", {"userCode": pending["userCode"]}), 404, "not_found")
    settings.ETEBASE_OUTBOUND_CALDAV_PAIRING_ENABLED = False
    assert client.get(BASE + "/grants", headers=headers).json() == {"grants": []}
    assert not Grant.objects.exists() and Pairing.objects.count() == 2
    settings.ETEBASE_OUTBOUND_CALDAV_PAIRING_ENABLED = True
    start(client)
    assert Pairing.objects.count() == 1


def test_shared_budgets_and_pruning(client, owner, monkeypatch):
    user, _, headers = owner
    now = timezone.now()
    monkeypatch.setattr(timezone, "now", lambda: now)
    other = client_at(client.app, "::ffff:192.0.2.1")
    for _ in range(5):
        start(client)
    now += timedelta(seconds=100)
    check(other.post(ROOT, json=START, headers={"X-Forwarded-For": "203.0.113.1"}), 429, "rate_limited", 500)
    assert Event.objects.count() == 5
    assert pairing.source_digest("2001:db8::1") == pairing.source_digest("2001:db8::2")
    check(client_at(client.app, "unknown").post(ROOT, json=START), 503, "unavailable", 1)
    code = {"userCode": "A" * 10}
    for _ in range(14):
        check(action(client, headers, "lookup", code), 404, "not_found")
    decision = code | {"requestId": str(uuid4())}
    check(action(client, headers, "deny", decision), 404, "not_found")
    check(action(client, headers, "prepare", decision | {"share": selection(owner[1])}), 429, "rate_limited", 60)
    assert Event.objects.filter(scope="pair_review", user=user).count() == 15
    assert all(len(value) == 64 for value in Event.objects.values_list("ip_hash", flat=True))
    old = now - timedelta(minutes=2)
    Event.objects.create(scope="mfa_verify", created_at=old)
    Event.objects.bulk_create([Event(scope="pair_poll", created_at=old) for _ in range(65)])
    check(poll(client, {"pollSecret": "x" * 43}), 410, "invalid_or_expired")
    assert Event.objects.filter(scope="pair_poll", created_at=old).count() == 1
    assert Event.objects.filter(scope="mfa_verify").count() == 1
    assert Event.objects.filter(scope="pair_start").count() == 5
    now += timedelta(seconds=500)
    start(client)
    assert Pairing.objects.count() == 1


@pytest.mark.parametrize("_backend", ["sqlite", pytest.param("postgresql", marks=pytest.mark.postgres_only)])
def test_pairing_migration_preserves_existing_grants(client, owner, _backend):
    previous = ("outbound_caldav", "0003_collection_kinds")
    try:
        MigrationExecutor(connection).migrate([previous])
        old = MigrationExecutor(connection).loader.project_state([previous]).apps
        grant = old.get_model("outbound_caldav", "Grant").objects.create(
            owner_id=owner[0].pk, source_id=owner[1].pk, mode="full", label="Existing", zone="UTC",
            username=_uid("grant"), salt=bytes(32), verifier=bytes(32),
        )
        MigrationExecutor(connection).migrate([LATEST])
        assert not Pairing.objects.exists()
        _, _, finish = prepare(client, owner)
        with pytest.raises(RuntimeError, match="Drain outstanding"):
            MigrationExecutor(connection).migrate([previous])
        check(client.delete(f"{BASE}/grants/{finish['grantId']}?kinds=1", headers=owner[2]), 204)
        MigrationExecutor(connection).migrate([previous])
        assert old.get_model("outbound_caldav", "Grant").objects.get().pk == grant.pk
    finally:
        MigrationExecutor(connection).migrate([LATEST])
