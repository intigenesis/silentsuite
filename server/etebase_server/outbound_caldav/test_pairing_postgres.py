"""Pairing admission and pickup across independent PostgreSQL connections."""

from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from queue import Queue
from threading import Barrier, Event

import pytest
from django.db import DatabaseError, connections
from django.utils import timezone

from etebase_server.django import models as native
from etebase_server.fastapi.test_list_limits import _add_collection
from etebase_server.fastapi.test_stoken_commit_order import _wait_for_second_writer, _write

from . import control, dav_store, pairing
from .models import Grant, Pairing
from .test_pairing import (
    BASE,
    ORIGIN,
    ROOT,
    START,
    User,
    action,
    check,
    client as client,
    client_at,
    owner as owner,
    poll,
    prepare,
    review,
    selection,
    start,
    token,
)

pytestmark = [pytest.mark.postgres_only, pytest.mark.django_db(transaction=True)]


def race(client, first, second):
    barrier = Barrier(2)

    def run(operation):
        try:
            own = client_at(client.app)
            barrier.wait(timeout=10)
            return operation(own)
        finally:
            connections.close_all()

    with ThreadPoolExecutor(max_workers=2) as pool:
        return list(pool.map(run, (first, second)))


@pytest.mark.parametrize("scope,dimension,limit", [
    ("pair_start", "ip", 5), ("pair_start", "global", 300),
    ("pair_review", "ip", 30), ("pair_review", "user", 15), ("pair_review", "global", 600),
    ("pair_poll", "ip", 120),
])
def test_last_slot_across_workers(client, owner, scope, dimension, limit):
    user, _, headers = owner
    values = {"scope": scope, "created_at": timezone.now()}
    if dimension == "ip":
        values["ip_hash"] = pairing.source_digest("192.0.2.1")
    elif dimension == "user":
        values["user"] = user
    events = native.MfaRateLimitEvent.objects
    events.bulk_create([native.MfaRateLimitEvent(**values) for _ in range(limit - 1)])

    def send(other):
        if scope == "pair_start":
            return other.post(ROOT, json=START)
        if scope == "pair_review":
            return action(other, headers, "lookup", {"userCode": "A" * 10})
        return poll(other, {"pollSecret": "x" * 43})

    results = race(client, send, send)
    expected = {"pair_start": 201, "pair_review": 404, "pair_poll": 410}[scope]
    assert sorted(result.status_code for result in results) == [expected, 429]
    assert events.filter(scope=scope).count() == limit


@pytest.mark.parametrize("deny", [False, True])
def test_only_one_owner_can_claim(client, owner, deny):
    other = User.objects.create_user(username="other", password=None)
    other_source, other_headers = _add_collection(other), token(other)
    data = start(client)
    decision = review(client, owner[2], data)

    def first(c):
        return action(c, owner[2], "prepare", decision | {"share": selection(owner[1])})

    def second(c):
        if deny:
            return action(c, other_headers, "deny", decision)
        return action(c, other_headers, "prepare", decision | {"share": selection(other_source)})

    a, b = race(client, first, second)
    assert (a.status_code, b.status_code) in ((201, 404), (404, 204 if deny else 201))
    row = Pairing.objects.get()
    if b.status_code == 204:
        assert row.state == "denied" and not Grant.objects.exists()
        check(poll(client, data), 403, "access_denied")
    else:
        assert row.state == "preparing" and Grant.objects.get().pk == row.grant_id
        assert row.grant.owner_id == (owner[0].pk if a.status_code == 201 else other.pk)


def test_finish_and_competing_polls(client, owner):
    data, grant, finish = prepare(client, owner)
    done, pickup = race(
        client, lambda c: action(c, owner[2], "finish", finish), lambda c: poll(c, data)
    )
    check(done, 204)
    if pickup.status_code == 202:
        assert Pairing.objects.get().state == "ready"
        Pairing.objects.update(next_poll_at=timezone.now())
        pickup = poll(client, data)
    login = check(pickup, 200)
    assert dav_store.authenticate(login["username"], login["password"]) == grant["id"]
    check(poll(client, data), 410, "invalid_or_expired")

    data, grant, finish = prepare(client, owner)
    check(action(client, owner[2], "finish", finish), 204)
    results = race(client, lambda c: poll(c, data), lambda c: poll(c, data))
    assert sorted(result.status_code for result in results) in ([200, 410], [200, 429])
    # Discard both replies. The committed password cannot be requested again.
    check(poll(client, data), 410, "invalid_or_expired")
    assert not Pairing.objects.exists() and Grant.objects.count() == 2


@pytest.mark.parametrize("remove", ["revoke", "source", "expire"])
def test_pickup_against_removal(client, owner, remove):
    data, grant, finish = prepare(client, owner)
    check(action(client, owner[2], "finish", finish), 204)

    def cancel(c):
        if remove == "revoke":
            return c.delete(f"{BASE}/grants/{grant['id']}?kinds=1", headers=owner[2])
        with native.stoken_write_transaction():
            if remove == "source":
                owner[1].delete()
            else:
                Pairing.objects.update(expires_at=timezone.now())
                control.prune_reservations()

    pickup, cancelled = race(client, lambda c: poll(c, data), cancel)
    if remove == "revoke":
        check(cancelled, 204)
    assert pickup.status_code in (200, 410)
    assert not Pairing.objects.exists()
    assert Grant.objects.exists() == (remove == "expire" and pickup.status_code == 200)
    if pickup.status_code == 200:
        login = pickup.json()
        expected = grant["id"] if remove == "expire" else None
        assert dav_store.authenticate(login["username"], login["password"]) == expected


def test_cleanup_rechecks_after_waiting_for_pickup(client, owner, monkeypatch):
    data, grant, finish = prepare(client, owner)
    check(action(client, owner[2], "finish", finish), 204)
    row = Pairing.objects.get()
    first_ready, second_ready, release = Queue(), Queue(), Event()

    def redeem():
        return pairing.redeem(row, data["pollSecret"], ORIGIN)

    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(_write, redeem, first_ready, release=release)
        try:
            first_pid = first_ready.get(timeout=10)
            # The old reservation now looks expired to another connection.
            monkeypatch.setattr(timezone, "now", lambda: row.expires_at)
            second = pool.submit(_write, control.maintain_reservations, second_ready)
            second_pid = second_ready.get(timeout=10)
            assert _wait_for_second_writer(first_pid, second_pid, second)
        finally:
            release.set()
        assert first.result(timeout=10).status_code == 200
        second.result(timeout=10)
    assert Grant.objects.filter(pk=grant["id"], pairing__isnull=True).exists()


def test_expiry_after_lock_wait_and_rollback_after_password_write(client, owner, monkeypatch):
    data, _, finish = prepare(client, owner)
    check(action(client, owner[2], "finish", finish), 204)
    row = Pairing.objects.get()
    before = bytes(row.grant.verifier)

    def fail(*args, **kwargs):
        assert bytes(Grant.objects.get().verifier) != before
        raise DatabaseError("simulated failure")

    with monkeypatch.context() as patch:
        patch.setattr(pairing, "grant_json", fail)
        check(poll(client, data), 503, "unavailable", 1)
    assert bytes(Grant.objects.get().verifier) == before and Pairing.objects.get().state == "ready"

    now = row.expires_at - timedelta(seconds=1)
    monkeypatch.setattr(timezone, "now", lambda: now)
    lock = pairing.lock_source_and_grant

    def advance(*args, **kwargs):
        nonlocal now
        locked = lock(*args, **kwargs)
        now = row.expires_at
        return locked

    monkeypatch.setattr(pairing, "lock_source_and_grant", advance)
    check(poll(client, data), 410, "invalid_or_expired")
    assert not Grant.objects.exists() and not Pairing.objects.exists()
