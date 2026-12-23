"""Calendar wakes: tell a registered phone that one of its calendars changed.

A phone registers its push address and calendar IDs. One thread per server process looks for new
revisions in those calendars and sends a small encrypted push. The push holds no account, calendar
or content, and the phone answers it with an ordinary sync. The thread runs only while
registrations exist.

Log fixed category names only, never an address, ID, payload or exception text.
"""

import base64
import json
import logging
import re
import secrets
from datetime import timedelta, timezone as dt_timezone
from threading import Event, Lock, Thread
from time import monotonic

import http_ece
from cryptography.hazmat.primitives.asymmetric import ec
from django.conf import settings
from django.db import Error as DatabaseError, connection, transaction
from django.db.models import Exists, F, Max, OuterRef, Q
from django.utils import timezone
from django.utils.crypto import constant_time_compare, salted_hmac

from etebase_server.django.models import (
    CalendarWakeCollection,
    CalendarWakeRegistration,
    CalendarWakeUser,
    Collection,
    CollectionItemRevision,
    CollectionMember,
    Stoken,
)
from etebase_server.django.utils import CallbackContext, get_user_queryset
from etebase_server.myauth.models import get_typed_user_model

from . import calendar_wake_transport as transport, hosted
from .db_hack import django_db_cleanup_decorator
from .exceptions import HttpError

User = get_typed_user_model()
logger = logging.getLogger("etebase_server.calendar_wake")

ACTIVE_LIFETIME = timedelta(days=14)
INACTIVE_LIFETIME = timedelta(hours=24)
USER_LIMIT = 5
SERVER_LIMIT = 200

CHECK_SECONDS = 10
CLEANUP_SECONDS = 3600
ERROR_SECONDS = (10, 20, 40, 60)
# No send starts later than this after a pass began, so a slow push server delays the next check
# by at most one SEND_SECONDS.
PASS_SECONDS = 10
SEND_SECONDS = 8
PAUSE_SECONDS = 30
MAX_PAUSE_SECONDS = 300
MAX_RETRY_AFTER_SECONDS = 3600

CLAIM = timedelta(seconds=60)
WAKE_GAP = timedelta(seconds=30)
VERIFY_GAP = timedelta(minutes=15)
# Far enough apart that an unreachable push server does not use up the budget and hide its own error.
VERIFY_RETRY = timedelta(minutes=10)
VERIFY_ATTEMPTS = 4
VERIFY_WINDOW = timedelta(hours=1)
VERIFY_PER_WINDOW = 10
WAKE_ATTEMPTS = 6
BACKOFF_MINUTES = (1, 2, 4, 8, 15)


def origin():
    """The operator's push server, or None where the feature is unavailable."""
    if (
        hosted.enabled()
        or settings.ETEBASE_HOSTED_SIGNUP_PASS_REQUIRED
        or connection.vendor not in ("postgresql", "sqlite")
    ):
        return None
    return settings.ETEBASE_CALENDAR_WAKE_ORIGIN or None


def endpoint_allowed(endpoint):
    """Only a random UnifiedPush topic on the operator's server, never an ordinary ntfy topic."""
    return re.fullmatch(re.escape(origin()) + r"/up[A-Za-z0-9]{12}\?up=1", endpoint) is not None


# Registrations


def _live(now):
    # Comparing columns of the session and user forces both joins, so rows whose parents are gone
    # never count.
    return CalendarWakeRegistration.objects.filter(
        session__user=F("user"), user__is_active=True, expires_at__gt=now, endpoint__startswith=f"{origin()}/up"
    )


def _newest_stoken():
    # Stoken ids are handed out in commit order (stoken_write_transaction), so every lower id is
    # already committed or will never appear.
    return Stoken.objects.aggregate(newest=Max("id"))["newest"] or 0


def _lock_user(user_id):
    """Serialize everything that changes one user's registrations, first in the transaction.

    These are writes rather than SELECT FOR UPDATE because SQLite has no row locks: a write takes
    its lock before anything is read.
    """
    CalendarWakeUser.objects.bulk_create([CalendarWakeUser(user_id=user_id)], ignore_conflicts=True)
    CalendarWakeUser.objects.filter(pk=user_id).update(verify_count=F("verify_count"))


def _state(row):
    if row is None:
        return {"id": None, "active": False, "expiresAt": None, "lastError": None}
    return {
        "id": row.enrollment_id,
        "active": row.active,
        "expiresAt": row.expires_at.astimezone(dt_timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "lastError": row.last_error or None,
    }


def current(auth):
    return _state(_live(timezone.now()).filter(session_id=auth.token.pk).first())


def register(auth, enrollment_id, endpoint, p256dh, auth_secret, collection_uids):
    user_id = auth.user.pk
    with transaction.atomic():
        _lock_user(user_id)
        now = timezone.now()
        row = _live(now).filter(session_id=auth.token.pk, enrollment_id=enrollment_id).first()
        if row and (row.endpoint, bytes(row.p256dh), bytes(row.auth)) != (endpoint, p256dh, auth_secret):
            raise HttpError("registration_conflict", "Use a new registration ID.", status_code=409)
        calendars = set(
            CollectionMember.objects.filter(user_id=user_id, collection__uid__in=collection_uids).values_list(
                "collection_id", flat=True
            )
        )
        if row is None:
            CalendarWakeRegistration.objects.filter(session_id=auth.token.pk).delete()
            live = _live(now)
            if live.filter(user_id=user_id).count() >= USER_LIMIT or live.count() >= SERVER_LIMIT:
                raise HttpError("too_many_registrations", "Too many registrations.", status_code=429)
            row = CalendarWakeRegistration(
                session_id=auth.token.pk,
                user_id=user_id,
                enrollment_id=enrollment_id,
                nonce=secrets.token_bytes(32),
                version=secrets.token_hex(16),
                endpoint=endpoint,
                p256dh=p256dh,
                auth=auth_secret,
                checked_stoken=_newest_stoken(),
                next_attempt_at=now,
                expires_at=now + INACTIVE_LIFETIME,
            )
            row.save(force_insert=True)
            previous = set()
        else:
            previous = set(row.calendars.values_list("collection_id", flat=True))
            row.expires_at = now + (ACTIVE_LIFETIME if row.active else INACTIVE_LIFETIME)
            changed = ["expires_at"]
            if calendars != previous:
                row.version = secrets.token_hex(16)
                changed.append("version")
            if not row.active:
                row.attempts = 0
                row.next_attempt_at = now
                changed += ["attempts", "next_attempt_at"]
            row.save(update_fields=changed)
        row.calendars.filter(collection_id__in=previous - calendars).delete()
        CalendarWakeCollection.objects.bulk_create(
            [CalendarWakeCollection(registration=row, collection_id=pk) for pk in calendars - previous]
        )
    checker.notify()
    return _state(row)


def confirm(auth, enrollment_id, given):
    with transaction.atomic():
        _lock_user(auth.user.pk)
        now = timezone.now()
        row = _live(now).filter(session_id=auth.token.pk, enrollment_id=enrollment_id).first()
        if row is None:
            raise HttpError("unknown_registration", "Register again.", status_code=404)
        if not constant_time_compare(challenge(row), given):
            raise HttpError("invalid_challenge", "Wrong challenge.", status_code=403)
        if not row.active:
            row.active = True
            row.version = secrets.token_hex(16)
            row.attempts = 0
            row.last_error = ""
            row.next_attempt_at = now
            row.expires_at = now + ACTIVE_LIFETIME
            row.save(
                update_fields=["active", "version", "attempts", "last_error", "next_attempt_at", "expires_at"]
            )
            # The caller has just proved control of this address, so nobody else can still use it.
            CalendarWakeRegistration.objects.filter(endpoint=row.endpoint).exclude(pk=row.pk).delete()
    return _state(row)


def remove(auth, enrollment_id):
    # Only the named ID, so a delayed request cannot remove a later registration.
    with transaction.atomic():
        _lock_user(auth.user.pk)
        CalendarWakeRegistration.objects.filter(session_id=auth.token.pk, enrollment_id=enrollment_id).delete()


def cleanup():
    """Delete every registration that can no longer be used, and rows left behind by an older image."""
    registrations = CalendarWakeRegistration.objects.all()
    if origin() is not None:
        registrations = registrations.exclude(pk__in=_live(timezone.now()).values("pk"))
    registrations.delete()
    CalendarWakeCollection.objects.filter(
        ~Exists(CalendarWakeRegistration.objects.filter(pk=OuterRef("registration_id")))
        | ~Exists(Collection.objects.filter(pk=OuterRef("collection_id")))
    ).delete()
    CalendarWakeUser.objects.filter(~Exists(User.objects.filter(pk=OuterRef("user_id")))).delete()


# Push messages


def _b64(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=").decode("ascii")


def challenge(row):
    """Proof that a push reached this address. The nonce ends it with the row, even if the same
    registration is made again."""
    value = b"\0".join(
        [str(row.session_id).encode(), row.enrollment_id.encode(), row.endpoint.encode()]
    ) + bytes(row.p256dh) + bytes(row.auth) + bytes(row.nonce)
    return _b64(salted_hmac("etebase_server.calendar_wake", value, algorithm="sha256").digest())


def _payload(row):
    # Same length for both kinds, so the push server cannot tell them apart by size.
    kind, code = ("wake  ", _b64(secrets.token_bytes(32))) if row.active else ("verify", challenge(row))
    return json.dumps({"v": 1, "k": kind, "r": row.enrollment_id, "c": code}, separators=(",", ":")).encode()


def _encrypt(content, p256dh, auth_secret, private_key=None, salt=None):
    """Web Push encryption (RFC 8291)."""
    return http_ece.encrypt(
        content,
        salt=salt,
        private_key=private_key or ec.generate_private_key(ec.SECP256R1()),
        dh=bytes(p256dh),
        auth_secret=bytes(auth_secret),
        version="aes128gcm",
    )


# Checking and sending


def _sendable(now):
    return _live(now).filter(
        Q(session__expiry__isnull=True) | Q(session__expiry__gt=now),
        Q(active=True) | Q(attempts__lt=VERIFY_ATTEMPTS),
    )


def _with_changes(rows, lowest, newest):
    """The registrations with a new revision in a calendar on their list that the user can still open.

    Worked out on every use and never stored: after a calendar is removed or its access revoked,
    its earlier changes must not cause a push. `lowest` repeats the per-row bound as a constant so
    the database can read only recent revisions.
    """
    return rows.filter(
        Exists(
            CollectionItemRevision.objects.filter(
                stoken_id__gt=lowest,
                stoken_id__lte=newest,
                item__collection__calendar_wakes__registration=OuterRef("pk"),
                item__collection__members__user=OuterRef("user"),
            ).filter(stoken_id__gt=OuterRef("checked_stoken"))
        )
    )


def _scan():
    """Mark registrations without changes as checked and return the newest Stoken id looked at."""
    newest = _newest_stoken()
    rows = _sendable(timezone.now()).filter(active=True, checked_stoken__lt=newest)
    found = list(rows.values_list("pk", "version", "checked_stoken"))
    if found:
        lowest = min(checked for _, _, checked in found)
        changed = set(_with_changes(rows, lowest, newest).values_list("pk", flat=True))
        unchanged = [version for pk, version, _ in found if pk not in changed]
        # A list replaced since the first query has a new version, so its changes are not skipped.
        CalendarWakeRegistration.objects.filter(version__in=unchanged, checked_stoken__lt=newest).update(
            checked_stoken=newest
        )
    return newest


def _claim(pk):
    """Reserve one push. Return the registration and the Stoken id it covers, or None."""
    user_id = CalendarWakeRegistration.objects.filter(pk=pk).values_list("user_id", flat=True).first()
    if user_id is None:
        return None
    with transaction.atomic():
        _lock_user(user_id)
        now = timezone.now()
        rows = _sendable(now).filter(pk=pk, next_attempt_at__lte=now)
        row = rows.first()
        users = get_user_queryset(User.objects.all(), CallbackContext({}))
        if row is None or not endpoint_allowed(row.endpoint) or not users.filter(pk=user_id).exists():
            return None
        newest = _newest_stoken()
        if row.active and not _with_changes(rows, row.checked_stoken, newest).exists():
            return None
        # A crash after this leaves one retry a minute later. Only one process can move the time on.
        reserved = CalendarWakeRegistration.objects.filter(
            pk=pk, version=row.version, next_attempt_at=row.next_attempt_at
        )
        if not reserved.update(next_attempt_at=now + CLAIM):
            return None
        if not row.active:
            budget = CalendarWakeUser.objects.get(pk=user_id)
            if budget.verify_window_started <= now - VERIFY_WINDOW:
                budget.verify_window_started = now
                budget.verify_count = 0
            if budget.verify_count >= VERIFY_PER_WINDOW:
                CalendarWakeRegistration.objects.filter(pk=pk).update(
                    last_error="rate_limited", next_attempt_at=budget.verify_window_started + VERIFY_WINDOW
                )
                return None
            budget.verify_count += 1
            budget.save(update_fields=["verify_window_started", "verify_count"])
            # Counted before sending: a push may arrive even if its answer is lost or the process ends.
            row.attempts += 1
            CalendarWakeRegistration.objects.filter(pk=pk).update(attempts=row.attempts)
    row.next_attempt_at = now + CLAIM
    return row, newest


def _outcome(status):
    if 200 <= status < 300:
        return "sent"
    if status in (404, 410):
        return "gone"
    if status < 400 or status in (429, 502, 503, 504):
        return "unreachable"
    return "rejected"


def _backoff(attempts):
    return timedelta(minutes=BACKOFF_MINUTES[min(attempts, len(BACKOFF_MINUTES)) - 1])


def _record(row, newest, outcome):
    # Only if nothing changed since the claim: the phone may have confirmed or sent a new PUT.
    rows = CalendarWakeRegistration.objects.filter(
        pk=row.pk, version=row.version, next_attempt_at=row.next_attempt_at
    )
    now = timezone.now()
    if outcome == "gone":
        rows.delete()
        return
    values = {"last_error": "" if outcome == "sent" else outcome}
    if not row.active:  # The attempt is already counted.
        delay = {"sent": VERIFY_GAP, "rejected": _backoff(row.attempts)}.get(outcome, VERIFY_RETRY)
        values["next_attempt_at"] = now + delay
    elif outcome == "sent":
        values.update(attempts=0, checked_stoken=newest, next_attempt_at=now + WAKE_GAP)
    elif outcome == "rejected":
        attempts = row.attempts + 1
        values.update(attempts=attempts, next_attempt_at=now + _backoff(attempts))
        if attempts >= WAKE_ATTEMPTS:
            # Give up on these changes. The phone's regular sync picks them up.
            values.update(attempts=0, checked_stoken=newest)
    # Otherwise the push server itself failed. The process pauses, and the claim's minute stands.
    rows.update(**values)


class Checker:
    """The background thread of one server process. It ends when no registrations are left."""

    def __init__(self):
        self._lock = Lock()
        self._signal = Event()
        self._stopping = Event()
        self._thread = None
        self._cleaned = None
        self._paused_until = 0
        self._pause = PAUSE_SECONDS

    def notify(self):
        """Look now, starting the thread if it has ended. Call after the registration is committed."""
        with self._lock:
            self._signal.set()
            if self._thread is None and not self._stopping.is_set():
                self._thread = Thread(target=self._run, name="calendar-wake", daemon=True)
                self._thread.start()

    def stop(self):
        with self._lock:
            self._stopping.set()
            self._signal.set()

    def _finish(self):
        # A registration committed after the last look has set the signal by now or finds no thread.
        with self._lock:
            if self._signal.is_set():
                return False
            self._thread = None
            return True

    def _run(self):
        errors = 0
        self._cleaned = None
        while not self._stopping.is_set():
            started = monotonic()
            self._signal.clear()
            try:
                registered = self.check()
            except Exception as error:
                # Never let an error end the thread: registrations would stay silent until a restart.
                logger.error(
                    "calendar_wake=%s", "database_error" if isinstance(error, DatabaseError) else "internal_error"
                )
                self._stopping.wait(ERROR_SECONDS[min(errors, len(ERROR_SECONDS) - 1)])
                errors += 1
                continue
            errors = 0
            if not registered and self._finish():
                return
            self._signal.wait(max(0, CHECK_SECONDS - (monotonic() - started)))

    @django_db_cleanup_decorator
    def check(self):
        """One pass. Return whether any registrations are left."""
        started = monotonic()
        registered = origin() is not None and _live(timezone.now()).exists()
        if not registered or self._cleaned is None or started - self._cleaned >= CLEANUP_SECONDS:
            cleanup()
            self._cleaned = started
        if not registered:
            return False
        newest = _scan()
        if started >= self._paused_until:
            self._send_due(newest, started)
        return True

    def _send_due(self, newest, started):
        now = timezone.now()
        due = _sendable(now).filter(
            Q(active=False) | Q(checked_stoken__lt=newest), next_attempt_at__lte=now
        ).order_by("next_attempt_at", "pk")
        host = origin().removeprefix("https://")
        address = None
        for pk in list(due.values_list("pk", flat=True)):
            if self._stopping.is_set() or monotonic() - started > PASS_SECONDS:
                return
            claimed = _claim(pk)
            if claimed is None:
                continue
            row, covered = claimed
            deadline = monotonic() + SEND_SECONDS
            retry_after = None
            try:
                address = address or transport.resolve(host)
                status, retry_after = transport.post(
                    host,
                    address,
                    row.endpoint.removeprefix(origin()),
                    _encrypt(_payload(row), row.p256dh, row.auth),
                    deadline,
                )
                outcome = _outcome(status)
            except transport.PushUnavailable as error:
                outcome = error.code
            _record(row, covered, outcome)
            if outcome not in ("sent", "gone"):
                logger.warning("calendar_wake=%s", outcome)
            if outcome in ("unreachable", "private_origin"):
                pause = max(self._pause, min(retry_after or 0, MAX_RETRY_AFTER_SECONDS))
                self._paused_until = monotonic() + pause
                self._pause = min(self._pause * 2, MAX_PAUSE_SECONDS)
                return
            self._pause = PAUSE_SECONDS


checker = Checker()


def start():
    """Called at server start, on the event loop: start the thread and do nothing else here.

    Also when the operator has turned the feature off. The thread then deletes what phones
    registered before, trying again until that works, and ends.
    """
    if not hosted.enabled() and not settings.ETEBASE_HOSTED_SIGNUP_PASS_REQUIRED:
        checker.notify()


def stop():
    checker.stop()
