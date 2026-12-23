"""Calendar wakes: registration, verification, change detection and sending, with a fake push server."""

from __future__ import annotations

import base64
import logging
import os
import secrets
import socket
import time
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from http.client import HTTPConnection
from json import dumps, loads
from threading import Barrier, Event, Thread, local
from types import SimpleNamespace
from unittest.mock import Mock

import http_ece
import pytest
import uvicorn
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
from django.db import OperationalError, connection, connections
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone

from etebase_server.django import models
from etebase_server.django.token_auth.models import AuthToken

from ..outbound_caldav import test_persistence as caldav
from . import calendar_wake as wake
from .conftest import AUTH_PREFIX, build_signed_response, decode_response, login_challenge, msgpack_post, perform_login
from .mfa_service import revoke_other_sessions
from .test_list_limits import _add_collection, _add_member, _uid
from .test_login_email_change import make_app_client
from .test_stoken_commit_order import _batch, _item

ORIGIN = "https://push.example.org"
PREFIX = "/api/v1/calendar-wake/"
NONE = {"id": None, "active": False, "expiresAt": None, "lastError": None}
Row = models.CalendarWakeRegistration
sharing = caldav.sharing


def _b64(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode()


def _unb64(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


class Push:
    """Records every push. Answers 200 unless told otherwise."""

    def __init__(self):
        self.sent = []
        self.answers = deque()
        self.during = None

    def post(self, host, address, target, body, deadline):
        assert (host, address) == ("push.example.org", "8.8.8.8")
        self.sent.append((ORIGIN + target, body))
        if self.during:
            self.during()
        answer = self.answers.popleft() if self.answers else 200
        if isinstance(answer, Exception):
            raise answer
        return answer if isinstance(answer, tuple) else (answer, None)

    def take(self):
        sent, self.sent = self.sent, []
        return sent


class Phone:
    def __init__(self, client, user, session=None):
        self.client = client
        self.user = user
        self.session = session or AuthToken.objects.create(user=user)
        self.private = ec.generate_private_key(ec.SECP256R1())
        self.auth = os.urandom(16)
        self.renew()

    def renew(self):
        self.id = _b64(os.urandom(16))
        self.endpoint = f"{ORIGIN}/up{secrets.token_hex(6)}?up=1"

    @property
    def row(self):
        return Row.objects.get(session_id=self.session.pk)

    def call(self, method, path="registration/", body=None):
        return self.client.request(
            method, PREFIX + path, json=body, headers={"Authorization": f"Token {self.session.key}"}
        )

    def body(self, *collections):
        return {
            "endpoint": self.endpoint,
            "p256dh": _b64(self.private.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)),
            "auth": _b64(self.auth),
            "collections": [collection.uid for collection in collections],
        }

    def put(self, *collections):
        return self.call("PUT", f"registration/{self.id}/", self.body(*collections))

    def confirm(self, challenge, enrollment_id=None):
        return self.call("POST", f"registration/{enrollment_id or self.id}/confirm/", {"challenge": challenge})

    def delete(self, enrollment_id=None):
        return self.call("DELETE", f"registration/{enrollment_id or self.id}/")

    def read(self, sent):
        endpoint, body = sent
        assert endpoint == self.endpoint
        return loads(
            http_ece.decrypt(body, private_key=self.private, auth_secret=self.auth, version="aes128gcm")
        )

    def activate(self, push, *collections):
        assert self.put(*collections).status_code == 200
        check()
        message = self.read(push.take()[-1])
        assert message["k"] == "verify"
        response = self.confirm(message["c"])
        assert response.status_code == 200 and response.json()["active"] is True
        return message["c"]


def check(checker=None):
    return (checker or wake.Checker()).check()


def make_due():
    Row.objects.update(next_attempt_at=timezone.now() - timedelta(seconds=1))


def change(collection):
    """A write through the ordinary item batch route."""
    _batch(collection.owner, collection, [_item(_uid("item"), _uid("rev"))])


@pytest.fixture(autouse=True)
def _enabled(settings, monkeypatch):
    settings.ETEBASE_CALENDAR_WAKE_ORIGIN = ORIGIN
    # Tests run each pass themselves.
    monkeypatch.setattr(wake.checker, "notify", Mock())


@pytest.fixture
def push(monkeypatch):
    fake = Push()
    monkeypatch.setattr(wake.transport, "resolve", lambda host: "8.8.8.8")
    monkeypatch.setattr(wake.transport, "post", fake.post)
    return fake


@pytest.fixture
def client(settings, tmp_path, monkeypatch):
    return make_app_client(settings, tmp_path, monkeypatch)


@pytest.fixture
def user(user_factory):
    return user_factory("wake-user", "wake@example.org")


@pytest.fixture
def phone(client, user):
    return Phone(client, user)


# Availability


@pytest.mark.parametrize("reason", ["unset", "hosted", "signup_pass"])
def test_unavailable_answers_like_an_older_server(phone, settings, monkeypatch, reason):
    if reason == "unset":
        settings.ETEBASE_CALENDAR_WAKE_ORIGIN = ""
    elif reason == "hosted":
        monkeypatch.setenv("ETEBASE_HOSTED_PLAN_URL", "https://plan.example.org")
    else:
        settings.ETEBASE_HOSTED_SIGNUP_PASS_REQUIRED = True
    for method, path in (
        ("GET", ""), ("GET", "registration/"), ("PUT", f"registration/{phone.id}/"),
        ("DELETE", f"registration/{phone.id}/"), ("POST", f"registration/{phone.id}/confirm/"),
    ):
        response = phone.call(method, path)
        assert (response.status_code, response.json()) == (404, {"detail": "Not Found"})
    assert not Row.objects.exists()


def test_session_is_required(client, transactional_db):
    for headers, code in (
        ({}, "not_authenticated"),
        ({"Authorization": "Token " + "x" * 40}, "authentication_failed"),
    ):
        response = client.get(PREFIX, headers=headers)
        assert response.status_code == 401
        assert response.json() == {"code": code}
        assert response.headers["cache-control"] == "no-store"


# The ordinary path


def test_register_verify_and_wake(phone, push, user):
    calendar, notes = _add_collection(user), _add_collection(user)
    information = phone.call("GET", "")
    assert information.json() == {"version": 1, "origin": ORIGIN}
    assert phone.call("GET").json() == NONE

    response = phone.put(calendar)
    assert response.headers["cache-control"] == "no-store"
    state = response.json()
    assert state == {"id": phone.id, "active": False, "expiresAt": state["expiresAt"], "lastError": None}
    assert state["expiresAt"].endswith("Z")
    assert phone.call("GET").json() == state

    # A change made before the phone confirms is announced afterwards.
    change(calendar)
    check()
    [verify] = push.take()
    message = phone.read(verify)
    assert message == {"v": 1, "k": "verify", "r": phone.id, "c": message["c"]}
    for _ in range(2):  # A lost response is repeated.
        confirmed = phone.confirm(message["c"])
        assert confirmed.status_code == 200 and confirmed.json()["active"] is True
    assert phone.row.expires_at > timezone.now() + timedelta(days=13)

    check()
    [woken] = push.take()
    message = phone.read(woken)
    assert message == {"v": 1, "k": "wake  ", "r": phone.id, "c": message["c"]}
    assert len(woken[1]) == len(verify[1])
    for _, body in (verify, woken):
        # The record size in the header. The phone's push library accepts at most 4096.
        assert int.from_bytes(body[16:20], "big") == 4096

    make_due()
    change(notes)
    check()
    assert not push.take()

    assert phone.delete().status_code == 204
    assert phone.call("GET").json() == NONE
    assert check() is False


def test_second_and_shared_calendars(phone, push, user, user_factory):
    owner = user_factory("wake-sharer", "sharer@example.org")
    own, shared, private = _add_collection(user), _add_collection(owner), _add_collection(owner)
    _add_member(shared, user, models.AccessLevels.READ_ONLY)
    phone.activate(push, own, shared, private)
    assert set(phone.row.calendars.values_list("collection__uid", flat=True)) == {own.uid, shared.uid}
    for collection, expected in ((own, 1), (shared, 1), (private, 0)):
        make_due()
        change(collection)
        check()
        assert len(push.take()) == expected


def test_caldav_write_sends_a_wake(phone, push, user, sharing):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    headers = caldav.token(user)
    grant = caldav.add_grant(sharing, (user, calendar, headers))["grant"]
    grant = caldav.publish(sharing, grant, headers, full=[])
    staged = caldav.do_stage(grant, caldav.ics(), create=True)
    check()
    assert not push.take()  # Nothing is in the calendar yet.
    committed = sharing.post(
        caldav.commit_path(grant, staged),
        headers=headers,
        json=caldav.guard(grant) | {"item": caldav.wire(_uid("item"))},
    )
    assert committed.json() == {"committed": True}
    check()
    assert len(push.take()) == 1


def test_burst_sends_an_early_and_a_final_wake(phone, push, user):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    change(calendar)
    check()
    assert len(push.take()) == 1
    change(calendar)
    change(calendar)
    check()
    assert not push.take()
    make_due()
    check()
    check()
    assert len(push.take()) == 1
    make_due()
    check()
    assert not push.take()


def test_change_during_a_send_is_not_lost(phone, push, user):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    change(calendar)
    push.during = lambda: change(calendar)
    check()
    push.during = None
    make_due()
    check()
    assert len(push.take()) == 2


@pytest.mark.parametrize("how", ["revoked", "unlisted"])
def test_earlier_change_in_a_removed_calendar_sends_nothing(phone, push, user, user_factory, how):
    owner = user_factory("wake-sharer", "sharer@example.org")
    a, b = _add_collection(owner), _add_collection(user)
    member = _add_member(a, user, models.AccessLevels.READ_ONLY)
    phone.activate(push, a, b)
    change(a)
    if how == "revoked":
        member.revoke()
    else:
        assert phone.put(b).json()["active"] is True
    check()
    assert not push.take()

    change(b)
    make_due()
    check()
    assert len(push.take()) == 1


def test_result_for_a_replaced_list_is_not_applied(phone, push, user, monkeypatch):
    a, b = _add_collection(user), _add_collection(user)
    phone.activate(push, a)
    change(b)
    find = wake._with_changes

    def replaced_meanwhile(rows, lowest, newest):
        found = list(find(rows, lowest, newest).values_list("pk", flat=True))
        monkeypatch.setattr(wake, "_with_changes", find)
        phone.put(a, b)
        return Row.objects.filter(pk__in=found)

    monkeypatch.setattr(wake, "_with_changes", replaced_meanwhile)
    check()
    make_due()
    check()
    assert len(push.take()) == 1


# Sessions and accounts


def test_registration_follows_its_session(client, push, user):
    calendar = _add_collection(user)
    kept, other, closed = [Phone(client, user) for _ in range(3)]
    for phone in (kept, other, closed):
        phone.activate(push, calendar)
    AuthToken.objects.filter(pk=kept.session.pk).update(key="r" * 40)  # As a session refresh does.
    kept.session.refresh_from_db()

    logout = client.post("/api/v1/authentication/logout/", headers={"Authorization": f"Token {closed.session.key}"})
    assert logout.status_code == 204
    revoke_other_sessions(user, keep_key=kept.session.key, clear_keep_refresh=True)
    assert list(Row.objects.values_list("session_id", flat=True)) == [kept.session.pk]
    change(calendar)
    check()
    assert [endpoint for endpoint, _ in push.take()] == [kept.endpoint]


def test_refresh_and_password_change_keep_only_the_caller(client, push, user, signing_key):
    calendar = _add_collection(user)

    def signed_in():
        login = decode_response(
            perform_login(client, username=user.username, signing_key=signing_key, refreshable=True)
        )
        phone = Phone(client, user, AuthToken.objects.get(key=login["token"]))
        phone.activate(push, calendar)
        return phone, login["refreshToken"]

    (caller, refresh), (other, _) = signed_in(), signed_in()
    old_key = caller.session.key
    renewed = msgpack_post(
        client, f"{AUTH_PREFIX}/refresh_session/", None, headers={"Authorization": f"Refresh {refresh}"}
    )
    assert renewed.status_code == 200
    caller.session.refresh_from_db()
    assert caller.session.key != old_key
    change(calendar)
    check()
    assert len(push.take()) == 2

    _, challenge = login_challenge(client, user.username)
    body = build_signed_response(
        username=user.username,
        challenge_bytes=challenge["challenge"],
        signing_key=signing_key,
        action="changePassword",
        extra={"loginPubkey": os.urandom(32), "encryptedContent": b"\x02" * 64},
    )
    changed = msgpack_post(
        client, f"{AUTH_PREFIX}/change_password/", body, headers={"Authorization": f"Token {caller.session.key}"}
    )
    assert changed.status_code == 204
    change(calendar)
    make_due()
    check()
    assert [endpoint for endpoint, _ in push.take()] == [caller.endpoint]
    assert other.call("GET").status_code == 401


def test_expired_session_is_silent_until_renewed(phone, push, user):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    change(calendar)
    AuthToken.objects.filter(pk=phone.session.pk).update(expiry=timezone.now() - timedelta(minutes=1))
    check()
    assert not push.take()
    AuthToken.objects.filter(pk=phone.session.pk).update(expiry=timezone.now() + timedelta(days=1))
    check()
    assert len(push.take()) == 1


def test_deactivated_user_gets_nothing(phone, push, user):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    change(calendar)
    user.is_active = False
    user.save()
    assert check() is False
    assert not push.take() and not Row.objects.exists()


def test_deleting_the_user_removes_everything(phone, push, user):
    phone.activate(push, _add_collection(user))
    user.delete()
    assert not Row.objects.exists()
    assert not models.CalendarWakeUser.objects.exists()
    assert not models.CalendarWakeCollection.objects.exists()


# Verification


def test_repeated_put_keeps_earlier_challenges_valid(phone, push, user):
    calendar = _add_collection(user)
    phone.put(calendar)
    check()
    phone.put(calendar)
    check()
    first, second = (phone.read(sent)["c"] for sent in push.take())
    assert first == second
    assert phone.confirm(first).json()["active"] is True


def test_challenge_dies_with_its_row(phone, push, user):
    calendar = _add_collection(user)
    phone.put(calendar)
    check()
    earlier = phone.read(push.take()[0])["c"]
    phone.delete()
    phone.put(calendar)  # The same request, handled late.

    refused = phone.confirm(earlier)
    assert (refused.status_code, refused.json()) == (403, {"code": "invalid_challenge"})
    change(calendar)
    check()
    message = phone.read(push.take()[0])
    assert message["k"] == "verify" and message["c"] != earlier
    assert phone.row.active is False
    assert phone.confirm(message["c"]).json()["active"] is True


def test_wrong_challenges(client, push, user):
    calendar = _add_collection(user)
    phone, other = Phone(client, user), Phone(client, user)
    phone.put(calendar)
    other.put(calendar)
    check()
    challenges = {endpoint: body for endpoint, body in push.take()}
    others = other.read((other.endpoint, challenges[other.endpoint]))["c"]
    assert phone.confirm(others).status_code == 403
    unknown = phone.confirm(others, other.id)
    assert (unknown.status_code, unknown.json()) == (404, {"code": "unknown_registration"})
    assert not Row.objects.filter(active=True).exists()


def test_new_address_needs_a_new_id(phone, push, user):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    old = phone.id
    phone.endpoint = f"{ORIGIN}/up{'z' * 12}?up=1"
    conflict = phone.put(calendar)
    assert (conflict.status_code, conflict.json()) == (409, {"code": "registration_conflict"})
    assert phone.row.active is True

    phone.renew()
    phone.activate(push, calendar)
    assert Row.objects.count() == 1
    assert phone.delete(old).status_code == 204  # A late removal of the old one.
    assert phone.call("GET").json()["id"] == phone.id


def test_delete_names_exactly_one_registration(phone, push, user):
    phone.activate(push, _add_collection(user))
    assert phone.delete(_b64(os.urandom(16))).status_code == 204
    assert phone.call("GET").json()["active"] is True
    phone.delete()
    assert phone.call("GET").json() == NONE


def test_only_a_confirmed_registration_takes_over_an_address(client, push, user, user_factory):
    owner = Phone(client, user)
    other = Phone(client, user_factory("wake-other", "other@example.org"))
    owner.activate(push, _add_collection(user))
    other.endpoint, other.private, other.auth = owner.endpoint, owner.private, owner.auth
    other.put(_add_collection(other.user))
    assert Row.objects.count() == 2
    check()
    assert other.confirm(other.read(push.take()[-1])["c"]).status_code == 200
    assert list(Row.objects.values_list("user_id", flat=True)) == [other.user.pk]


def test_verification_pushes_are_limited_per_put(phone, push, user):
    phone.put(_add_collection(user))
    for _ in range(3):
        check()
        assert len(push.take()) == 1
        assert phone.row.next_attempt_at > timezone.now() + timedelta(minutes=14)
        make_due()
    check()
    assert len(push.take()) == 1
    make_due()
    check()
    assert not push.take()


@pytest.mark.parametrize("answer", [
    503, (429, 60), 403, wake.transport.PushUnavailable("unreachable"), RuntimeError("synthetic crash"),
])
def test_verification_pushes_without_a_good_answer_count_too(phone, push, user, answer):
    # The push server may have delivered them all the same.
    calendar = _add_collection(user)
    phone.put(calendar)
    push.answers.extend([answer] * (wake.VERIFY_ATTEMPTS + 2))
    for _ in range(wake.VERIFY_ATTEMPTS + 2):
        make_due()
        try:
            check()
        except RuntimeError:
            pass
    assert len(push.take()) == wake.VERIFY_ATTEMPTS

    push.answers.clear()
    phone.put(calendar)
    check()
    assert phone.confirm(phone.read(push.take()[0])["c"]).status_code == 200


def test_put_during_a_verification_push_asks_for_another(phone, push, user):
    calendar = _add_collection(user)
    phone.put(calendar)
    Row.objects.update(attempts=wake.VERIFY_ATTEMPTS - 1)
    push.during = lambda: phone.put(calendar)
    check()
    push.during = None
    check()
    assert len(push.take()) == 2


def test_hourly_verification_limit_survives_new_registrations(client, push, user):
    calendar = _add_collection(user)
    for _ in range(wake.VERIFY_PER_WINDOW + 2):
        phone = Phone(client, user)
        phone.put(calendar)
        check()
        last = phone.call("GET").json()
        phone.session.delete()
    assert len(push.take()) == wake.VERIFY_PER_WINDOW
    assert last["lastError"] == "rate_limited"

    models.CalendarWakeUser.objects.update(verify_window_started=timezone.now() - timedelta(hours=1))
    Phone(client, user).put(calendar)
    check()
    assert len(push.take()) == 1


# Limits and cleanup


def test_registration_limits(client, user, user_factory, monkeypatch):
    calendar = _add_collection(user)
    phones = [Phone(client, user) for _ in range(wake.USER_LIMIT + 1)]
    for phone in phones[:-1]:
        assert phone.put(calendar).status_code == 200
    refused = phones[-1].put(calendar)
    assert (refused.status_code, refused.json()) == (429, {"code": "too_many_registrations"})
    phones[0].renew()
    assert phones[0].put(calendar).status_code == 200  # Replacing one's own is always possible.

    Row.objects.filter(pk=phones[1].row.pk).update(expires_at=timezone.now())
    assert phones[-1].put(calendar).status_code == 200
    # A row whose session an older image deleted no longer counts.
    AuthToken.objects.filter(pk=phones[2].session.pk)._raw_delete("default")
    assert Phone(client, user).put(calendar).status_code == 200

    monkeypatch.setattr(wake, "SERVER_LIMIT", 5)
    other = user_factory("wake-other", "other@example.org")
    assert Phone(client, other).put(_add_collection(other)).status_code == 429


def test_cleanup_removes_only_unusable_rows(client, user, settings):
    calendar = _add_collection(user)
    live, expired, orphan, elsewhere = [Phone(client, user) for _ in range(4)]
    for phone in (live, expired, orphan, elsewhere):
        phone.put(calendar)
    Row.objects.filter(pk=expired.row.pk).update(expires_at=timezone.now())
    Row.objects.filter(pk=elsewhere.row.pk).update(endpoint="https://old.example.org/upAbCdEfGh1234?up=1")
    AuthToken.objects.filter(pk=orphan.session.pk)._raw_delete("default")
    models.CalendarWakeCollection.objects.create(registration=live.row, collection_id=999_999_999)
    models.CalendarWakeUser.objects.create(user_id=999_999_999)
    wake.cleanup()
    assert list(Row.objects.values_list("pk", flat=True)) == [live.row.pk]
    assert models.CalendarWakeCollection.objects.get().collection_id == calendar.pk
    assert models.CalendarWakeUser.objects.get().pk == user.pk


@pytest.mark.parametrize("failures", [0, 2])
def test_turning_the_feature_off_deletes_registrations_once_the_database_works(
    phone, push, user, settings, monkeypatch, caplog, failures
):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    change(calendar)
    errors = [OperationalError(CANARY)] * failures
    cleanup = wake.cleanup

    def failing_at_first():
        if errors:
            raise errors.pop()
        cleanup()

    monkeypatch.setattr(wake, "cleanup", failing_at_first)
    monkeypatch.setattr(wake, "ERROR_SECONDS", (0,))
    monkeypatch.setattr(wake, "checker", wake.Checker())
    settings.ETEBASE_CALENDAR_WAKE_ORIGIN = ""
    wake.start()
    thread = wake.checker._thread
    if thread is not None:
        thread.join(10)
    assert wake.checker._thread is None and not errors
    assert caplog.text.count("calendar_wake=database_error") == failures
    assert CANARY not in caplog.text
    assert not Row.objects.exists()

    settings.ETEBASE_CALENDAR_WAKE_ORIGIN = ORIGIN
    assert phone.call("GET").json() == NONE
    assert check() is False
    assert not push.take()


def test_hosted_server_never_starts_the_thread(settings, monkeypatch):
    wake.start()
    wake.checker.notify.assert_called_once_with()
    wake.checker.notify.reset_mock()
    settings.ETEBASE_HOSTED_SIGNUP_PASS_REQUIRED = True
    wake.start()
    settings.ETEBASE_HOSTED_SIGNUP_PASS_REQUIRED = False
    monkeypatch.setenv("ETEBASE_HOSTED_PLAN_URL", "https://plan.example.org")
    wake.start()
    wake.checker.notify.assert_not_called()


def test_expired_registration_starts_over(phone, push, user):
    calendar = _add_collection(user)
    challenge = phone.activate(push, calendar)
    Row.objects.update(expires_at=timezone.now())
    assert phone.call("GET").json() == NONE
    assert phone.put(calendar).json()["active"] is False
    assert phone.confirm(challenge).status_code == 403


# Push server answers


@pytest.mark.parametrize("status, error, backoff_minutes", [
    (201, None, 0.5), (400, "rejected", 1), (403, "rejected", 1), (408, "rejected", 1), (500, "rejected", 1),
    (507, "rejected", 1),
])
def test_answers_for_one_registration(phone, push, user, status, error, backoff_minutes):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    change(calendar)
    before = timezone.now()
    push.answers.append(status)
    checker = wake.Checker()
    check(checker)
    row = phone.row
    assert phone.call("GET").json()["lastError"] == error
    wait = (row.next_attempt_at - before).total_seconds()
    assert backoff_minutes * 60 <= wait < backoff_minutes * 60 + 20
    assert checker._paused_until == 0


@pytest.mark.parametrize("status", [404, 410])
def test_gone_address_is_forgotten(phone, push, user, status):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    change(calendar)
    push.answers.append(status)
    check()
    assert phone.call("GET").json() == NONE


@pytest.mark.parametrize("answer, error, pause", [
    (302, "unreachable", 30), ((429, 120), "unreachable", 120), ((503, 999_999), "unreachable", 3600),
    ((502, None), "unreachable", 30),
    (wake.transport.PushUnavailable("unreachable"), "unreachable", 30),
    (wake.transport.PushUnavailable("private_origin"), "private_origin", 30),
])
def test_unavailable_push_server_pauses_everything(client, push, user, monkeypatch, answer, error, pause):
    calendar = _add_collection(user)
    phones = [Phone(client, user) for _ in range(2)]
    for phone in phones:
        phone.activate(push, calendar)
    change(calendar)
    clock = [1000.0]
    monkeypatch.setattr(wake, "monotonic", lambda: clock[0])
    push.answers.append(answer)
    checker = wake.Checker()
    check(checker)
    assert len(push.take()) == 1
    assert sorted(str(Row.objects.get(pk=phone.row.pk).last_error) for phone in phones) == ["", error]

    make_due()
    clock[0] += pause - 1
    check(checker)
    assert not push.take()
    clock[0] += 2
    check(checker)
    assert len(push.take()) == 2


def test_pause_doubles_up_to_the_maximum(phone, push, user, monkeypatch):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    change(calendar)
    clock = [1000.0]
    monkeypatch.setattr(wake, "monotonic", lambda: clock[0])
    checker = wake.Checker()
    pauses = []
    for _ in range(6):
        make_due()
        push.answers.append(503)
        check(checker)
        pauses.append(checker._paused_until - clock[0])
        clock[0] = checker._paused_until
    assert pauses == [30, 60, 120, 240, 300, 300]
    assert phone.row.checked_stoken < wake._newest_stoken()


def test_gives_up_on_a_change_after_repeated_rejection(phone, push, user):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    change(calendar)
    push.answers.extend([403] * wake.WAKE_ATTEMPTS)
    for _ in range(wake.WAKE_ATTEMPTS + 2):
        make_due()
        check()
    assert len(push.take()) == wake.WAKE_ATTEMPTS
    change(calendar)
    make_due()
    check()
    assert len(push.take()) == 1
    assert phone.call("GET").json()["lastError"] is None


def test_crash_after_the_claim_retries_once(phone, push, user):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    change(calendar)
    push.answers.append(RuntimeError("synthetic crash"))
    with pytest.raises(RuntimeError):
        check()
    check()
    assert len(push.take()) == 1
    make_due()
    check()
    check()
    assert len(push.take()) == 1


def test_slow_push_server_does_not_hold_up_the_next_check(client, push, user, monkeypatch):
    calendar = _add_collection(user)
    phones = [Phone(client, user) for _ in range(3)]
    for phone in phones:
        phone.activate(push, calendar)
    change(calendar)
    clock = [1000.0]
    monkeypatch.setattr(wake, "monotonic", lambda: clock[0])

    def slow():
        clock[0] += wake.SEND_SECONDS - 1

    push.during = slow
    checker = wake.Checker()
    check(checker)
    assert len(push.take()) == 2
    assert clock[0] - 1000 <= wake.PASS_SECONDS + wake.SEND_SECONDS
    check(checker)
    assert len(push.take()) == 1


# Input and privacy

CANARY = "canary-do-not-repeat"


@pytest.mark.parametrize("field, value", [
    ("endpoint", f"https://{CANARY}.example.org/upAbCdEfGh1234?up=1"),
    ("endpoint", CANARY * 20),
    ("p256dh", CANARY),
    ("p256dh", _b64(b"\x04" + CANARY.encode() + bytes(44))),
    ("auth", CANARY),
    ("collections", [CANARY + "!!"]),
    ("collections", []),
    ("collections", ["x" * 20] * 201),
    ("collections", CANARY),
])
def test_invalid_input_is_never_repeated(phone, user, caplog, field, value):
    body = {**phone.body(_add_collection(user)), field: value}
    response = phone.call("PUT", f"registration/{phone.id}/", body)
    assert response.status_code == 422
    assert response.json()["code"] in ("invalid_request", "endpoint_not_allowed")
    assert response.headers["cache-control"] == "no-store"
    assert CANARY not in response.text + caplog.text
    assert not Row.objects.exists()


def test_invalid_id_challenge_and_body_are_never_repeated(phone, client, caplog):
    headers = {"Authorization": f"Token {phone.session.key}"}
    responses = [
        phone.call("DELETE", f"registration/{CANARY}/"),
        phone.confirm(CANARY),
        client.put(PREFIX + f"registration/{phone.id}/", content=CANARY, headers=headers),
        client.put(
            PREFIX + f"registration/{phone.id}/", content='{"' + CANARY,
            headers={**headers, "Content-Type": "application/json"},
        ),
    ]
    for response in responses:
        assert (response.status_code, response.json()) == (422, {"code": "invalid_request"})
        assert CANARY not in response.text
    assert CANARY not in caplog.text


def test_oversized_body(phone, settings):
    body = {"endpoint": "x" * (settings.ETEBASE_MAX_AUTH_REQUEST_BYTES + 1)}
    response = phone.call("PUT", f"registration/{phone.id}/", body)
    assert (response.status_code, response.json()) == (413, {"code": "request_too_large"})


@pytest.mark.parametrize("name", ["current", "register", "confirm", "remove"])
def test_database_error_is_temporary_and_private(phone, user, monkeypatch, caplog, name):
    monkeypatch.setattr(wake, name, Mock(side_effect=OperationalError(CANARY)))
    calendar = _add_collection(user)
    response = {
        "current": lambda: phone.call("GET"), "register": lambda: phone.put(calendar),
        "confirm": lambda: phone.confirm("x" * 43), "remove": phone.delete,
    }[name]()
    assert (response.status_code, response.json()) == (503, {"code": "temporarily_unavailable"})
    assert CANARY not in caplog.text


@pytest.mark.parametrize("endpoint, allowed", [
    (f"{ORIGIN}/upAbCdEfGh1234?up=1", True),
    ("https://other.example.org/upAbCdEfGh1234?up=1", False),
    ("http://push.example.org/upAbCdEfGh1234?up=1", False),
    ("https://push.example.org:443/upAbCdEfGh1234?up=1", False),
    ("https://user@push.example.org/upAbCdEfGh1234?up=1", False),
    ("https://pushxexample.org/upAbCdEfGh1234?up=1", False),
    (f"{ORIGIN}/alerts", False),
    (f"{ORIGIN}/upAbCdEfGh123?up=1", False),
    (f"{ORIGIN}/upAbCdEfGh12345?up=1", False),
    (f"{ORIGIN}/upAbCdEfGh123%34?up=1", False),
    (f"{ORIGIN}/upAbCdEfGh1234", False),
    (f"{ORIGIN}/upAbCdEfGh1234?up=1&title=x", False),
    (f"{ORIGIN}/upAbCdEfGh1234?up=1#x", False),
    (f"{ORIGIN}/upAbCdEfGh1234?up=1\n", False),
    (f"{ORIGIN}/a/upAbCdEfGh1234?up=1", False),
])
def test_endpoint_rule(endpoint, allowed):
    assert wake.endpoint_allowed(endpoint) is allowed


def test_web_push_encryption_vector():
    """RFC 8291, section 5 and appendix A."""
    private_key = ec.derive_private_key(
        int.from_bytes(_unb64("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), "big"), ec.SECP256R1()
    )
    encrypted = wake._encrypt(
        b"When I grow up, I want to be a watermelon",
        _unb64("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
        _unb64("BTBZMqHH6r4Tts7J_aSIgg"),
        private_key=private_key,
        salt=_unb64("DGv6ra1nlYgDCS1FRnbzlw"),
    )
    assert _b64(encrypted) == (
        "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PB"
        "ru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN"
    )


# The thread


def _run_checker(monkeypatch, *results):
    """Run the real thread over a scripted check() until it ends."""
    checker = wake.Checker()
    monkeypatch.setattr(wake, "CHECK_SECONDS", 0)
    monkeypatch.setattr(wake, "ERROR_SECONDS", (0,))
    script = list(results)
    calls = []

    def check():
        calls.append(None)
        result = script.pop(0)
        if callable(result):
            return result(checker)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(checker, "check", check)
    checker.notify()
    thread = checker._thread
    if thread is not None:
        thread.join(10)
        assert not thread.is_alive()
    assert checker._thread is None
    assert not script
    return len(calls)


def test_thread_ends_without_registrations(monkeypatch):
    assert _run_checker(monkeypatch, True, True, False) == 3


def test_thread_survives_errors_and_logs_only_categories(monkeypatch, caplog):
    assert _run_checker(monkeypatch, OperationalError(CANARY), RuntimeError(CANARY), False) == 3
    assert "calendar_wake=database_error" in caplog.text
    assert "calendar_wake=internal_error" in caplog.text
    assert CANARY not in caplog.text


def test_registration_at_the_last_look_is_not_missed(monkeypatch):
    def registered_too_late(checker):
        checker.notify()
        return False

    assert _run_checker(monkeypatch, registered_too_late, False) == 2


def test_stop_ends_the_thread(monkeypatch):
    checker = wake.Checker()
    looked = Event()
    monkeypatch.setattr(checker, "check", lambda: looked.set() or True)
    checker.notify()
    assert looked.wait(10)
    checker.stop()
    checker._thread.join(10)
    assert not checker._thread.is_alive()


def test_stop_ends_a_failing_thread(monkeypatch):
    checker = wake.Checker()
    looked = Event()

    def check():
        looked.set()
        raise OperationalError

    monkeypatch.setattr(checker, "check", check)
    checker.notify()
    assert looked.wait(10)
    checker.stop()
    checker._thread.join(5)  # Less than the first retry delay.
    assert not checker._thread.is_alive()


# PostgreSQL: separate connections. CI runs the tests above on PostgreSQL as well.


def _parallel(*calls):
    barrier = Barrier(len(calls))

    def run(call):
        try:
            barrier.wait(10)
            return call()
        finally:
            connections.close_all()

    with ThreadPoolExecutor(len(calls)) as pool:
        return [future.result(30) for future in [pool.submit(run, call) for call in calls]]


@pytest.mark.postgres_only
def test_two_processes_send_one_wake(phone, push, user):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    change(calendar)
    pk = phone.row.pk
    claims = _parallel(*[lambda: wake._claim(pk)] * 2)
    assert sum(claim is not None for claim in claims) == 1


@pytest.mark.postgres_only
def test_simultaneous_first_puts_make_one_registration(phone, user):
    calendar = _add_collection(user)
    responses = _parallel(*[lambda: phone.put(calendar)] * 2)
    assert [response.status_code for response in responses] == [200, 200]
    assert Row.objects.count() == 1


def _wait_until_blocking():
    """Return once another connection waits for a lock held by this one."""
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        with connection.cursor() as cursor:
            cursor.execute(
                """
                SELECT EXISTS (
                    SELECT 1 FROM pg_locks WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid))
                )
                """
            )
            if cursor.fetchone()[0]:
                return
        time.sleep(0.01)
    raise AssertionError("the next request never waited for this one")


def _overlapping(monkeypatch, order, calls):
    """Run the calls at once. They take the user's lock in `order`, each while the next one waits."""
    held = [Event() for _ in order]
    step = local()
    lock = wake._lock_user

    def named(name):
        original = getattr(wake, name)

        def run(*args):
            step.index = order.index(name)
            return original(*args)

        return run

    def lock_in_turn(user_id):
        index = step.index
        if index:
            assert held[index - 1].wait(10)
        lock(user_id)
        held[index].set()
        if index + 1 < len(order):
            _wait_until_blocking()

    with monkeypatch.context() as patch, ThreadPoolExecutor(len(order)) as pool:
        for name in order:
            patch.setattr(wake, name, named(name))
        patch.setattr(wake, "_lock_user", lock_in_turn)
        futures = [pool.submit(calls[name]) for name in order]
        return [future.result(60).status_code for future in futures]


@pytest.mark.postgres_only
@pytest.mark.parametrize("order, statuses, registered_again", [
    (("register", "confirm", "remove"), [200, 200, 204], False),
    (("register", "remove", "confirm"), [200, 204, 404], False),
    (("confirm", "register", "remove"), [200, 200, 204], False),
    (("confirm", "remove", "register"), [200, 204, 200], True),
    (("remove", "register", "confirm"), [204, 200, 403], True),
    (("remove", "confirm", "register"), [204, 404, 200], True),
])
def test_every_order_of_overlapping_requests(phone, push, user, monkeypatch, order, statuses, registered_again):
    calendar = _add_collection(user)
    phone.put(calendar)
    check()
    earlier = phone.read(push.take()[0])["c"]
    nonce = bytes(phone.row.nonce)
    calls = {
        "register": lambda: phone.put(calendar),
        "confirm": lambda: phone.confirm(earlier),
        "remove": phone.delete,
    }
    assert _overlapping(monkeypatch, order, calls) == statuses
    if not registered_again:
        assert phone.call("GET").json() == NONE
        return
    # Never active after a removal without a new verification.
    assert phone.row.active is False and bytes(phone.row.nonce) != nonce
    assert phone.confirm(earlier).status_code == 403
    check()
    assert phone.confirm(phone.read(push.take()[0])["c"]).json()["active"] is True


@pytest.mark.postgres_only
def test_change_committed_after_a_check_is_found(phone, push, user):
    calendar = _add_collection(user)
    phone.activate(push, calendar)
    written, release = Event(), Event()

    def slow_write():
        try:
            with models.stoken_write_transaction():
                item = models.CollectionItem.objects.create(uid=_uid("item"), collection=calendar, version=1)
                models.CollectionItemRevision.objects.create(
                    uid=_uid("rev"), stoken=models.Stoken.objects.create(), item=item, meta=b"{}", current=True
                )
                written.set()
                assert release.wait(10)
        finally:
            connections.close_all()

    with ThreadPoolExecutor(1) as pool:
        writer = pool.submit(slow_write)
        assert written.wait(10)
        try:
            check()
            assert not push.take()
        finally:
            release.set()
        writer.result(10)
    check()
    assert len(push.take()) == 1


@pytest.mark.postgres_only
def test_upgrade_and_an_older_image_afterwards(phone, push, user, settings):
    executor = MigrationExecutor(connection)
    latest = executor.loader.graph.leaf_nodes()
    before = ("django_etebase", "0048_signup_pass_policy")
    targets = [node for node in latest if node[0] != before[0]] + [before]
    old = executor.loader.project_state(targets).apps
    try:
        executor.migrate(targets)
    finally:
        MigrationExecutor(connection).migrate(latest)

    calendar = _add_collection(user)
    phone.activate(push, calendar)
    # The older image does not know the new tables, and must still be able to delete.
    old.get_model("token_auth", "AuthToken").objects.get(pk=phone.session.pk).delete()
    old.get_model(settings.AUTH_USER_MODEL).objects.get(pk=user.pk).delete()
    assert Row.objects.count() == 1
    assert check() is False
    assert not push.take()
    for model in (Row, models.CalendarWakeCollection, models.CalendarWakeUser):
        assert not model.objects.exists()


class HttpClient:
    """The part of TestClient that Phone uses, over a real connection."""

    def __init__(self, port):
        self.port = port

    def request(self, method, path, json=None, headers=None):
        content = None if json is None else dumps(json)
        return self.send(method, path, content, {**headers, "Content-Type": "application/json"})

    def send(self, method, path, content, headers):
        sock = HTTPConnection("127.0.0.1", self.port, timeout=30)
        try:
            sock.request(method, path, body=content, headers={**headers, "Host": "testserver"})
            response = sock.getresponse()
            text = response.read().decode()
        finally:
            sock.close()
        return SimpleNamespace(status_code=response.status, text=text, json=lambda: loads(text))


def _wait_for_push(push):
    deadline = time.monotonic() + 15
    while not push.sent and time.monotonic() < deadline:
        time.sleep(0.02)
    [sent] = push.take()
    return sent


@pytest.mark.postgres_only  # Several threads use the database at once.
def test_running_server(client, push, user, monkeypatch, caplog):
    """The startup hook, routes and thread in uvicorn, configured as in the image: no access log."""
    monkeypatch.setattr(wake, "checker", wake.Checker())
    monkeypatch.setattr(wake, "CHECK_SECONDS", 0.2)
    monkeypatch.setattr(wake, "WAKE_GAP", timedelta(0))
    caplog.set_level(logging.DEBUG, logger="uvicorn")
    calendar = _add_collection(user)
    with socket.create_server(("127.0.0.1", 0)) as listener:
        server = uvicorn.Server(uvicorn.Config(
            client.app, access_log=False, log_config=None, log_level="debug", timeout_graceful_shutdown=3
        ))
        thread = Thread(target=server.run, kwargs={"sockets": [listener]}, daemon=True)
        thread.start()
        try:
            deadline = time.monotonic() + 15
            while not server.started and thread.is_alive() and time.monotonic() < deadline:
                time.sleep(0.02)
            assert server.started
            http = HttpClient(listener.getsockname()[1])
            phone = Phone(http, user)
            headers = {"Authorization": f"Token {phone.session.key}", "Content-Type": "application/json"}
            path = f"{PREFIX}registration/{phone.id}/"
            for response in (
                phone.call("PUT", f"registration/{phone.id}/", {**phone.body(calendar), "endpoint": CANARY}),
                phone.call("PUT", f"registration/{phone.id}/", {**phone.body(calendar), "p256dh": CANARY}),
                phone.call("DELETE", f"registration/{CANARY}/"),
                phone.confirm(CANARY),
                http.send("PUT", path, '{"' + CANARY, headers),
            ):
                assert response.status_code == 422 and CANARY not in response.text

            assert phone.put(calendar).status_code == 200
            assert phone.confirm(phone.read(_wait_for_push(push))["c"]).status_code == 200
            change(calendar)
            assert phone.read(_wait_for_push(push))["k"] == "wake  "
        finally:
            server.should_exit = True
            thread.join(15)
            checker_thread = wake.checker._thread
            if checker_thread is not None:
                checker_thread.join(15)
    assert not thread.is_alive()
    assert checker_thread is None or not checker_thread.is_alive()
    assert any(record.name.startswith("uvicorn") for record in caplog.records)
    for private in (CANARY, phone.id, phone.endpoint, phone.session.key):
        assert private not in caplog.text
