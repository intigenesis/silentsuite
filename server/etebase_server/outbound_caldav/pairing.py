"""Short-lived approval requests for a single DAV login."""

import hmac
import math
import secrets
from datetime import timedelta
from ipaddress import ip_address

from django.db import IntegrityError, connection, transaction
from django.db.models import Q, Subquery
from django.utils import timezone
from django.utils.crypto import salted_hmac
from fastapi.responses import JSONResponse

from etebase_server.django import models as native
from etebase_server.fastapi import mfa_service

from . import config, control
from .models import Grant, Pairing
from .schema import CODE_ALPHABET, utc_string
from .service import (
    ShareError,
    grant_json,
    grant_tokens,
    invalid,
    issue_secret,
    lock_source_and_grant,
    missing,
    password_verifier,
)

TTL = 600
INTERVAL = 5
MINUTE = timedelta(minutes=1)
LIFETIME = timedelta(seconds=TTL)
START = "pair_start"
REVIEW = "pair_review"
POLL = "pair_poll"


def digest(purpose, value):
    return salted_hmac("silentsuite.outbound-caldav.pairing." + purpose, value, algorithm="sha256").digest()


def source_digest(address):
    try:
        ip = ip_address(address)
    except ValueError:
        raise ShareError(503, "unavailable", retry=1) from None
    if ip.version == 6:
        ip = ip.ipv4_mapped or ip
    return digest("ip", ip.packed[:8] if ip.version == 6 else ip.packed).hex()


def prune_events(now):
    events = native.MfaRateLimitEvent.objects
    expired = events.filter(
        Q(scope=START, created_at__lte=now - LIFETIME)
        | Q(scope__in=(REVIEW, POLL), created_at__lte=now - MINUTE)
    )
    ids = expired.order_by("created_at", "pk").values("pk")[:64]
    # One DELETE, including when empty, acquires SQLite's writer lock before counting.
    events.filter(pk__in=Subquery(ids)).delete()


def admit(scope, address, owner=None):
    """Commit one attempt across all budgets before checking either secret."""
    ip_hash = source_digest(address)
    with transaction.atomic():
        if connection.vendor == "postgresql":
            # Separate from stoken locks. Only polls have no global limit.
            key = {START: 1, REVIEW: 2}.get(scope, int(ip_hash[:8], 16) & 0x7FFFFFFF)
            with connection.cursor() as cursor:
                cursor.execute("SELECT pg_advisory_xact_lock(%s, %s)", [0x50414952, key])
        prune_events(timezone.now())
        now = timezone.now()
        wait = mfa_service.rate_limit_wait
        if scope == START:
            delay = max(wait(scope, 5, now, window=LIFETIME, ip_hash=ip_hash), wait(scope, 300, now, window=MINUTE))
        elif scope == REVIEW:
            delay = max(
                wait(scope, 15, now, window=MINUTE, user=owner),
                wait(scope, 30, now, window=MINUTE, ip_hash=ip_hash),
                wait(scope, 600, now, window=MINUTE),
            )
        else:
            delay = wait(scope, 120, now, window=MINUTE, ip_hash=ip_hash)
        if not delay:
            mfa_service.record_rate_limit_event(scope, user=owner, ip_hash=ip_hash, now=now)
    if delay:
        raise ShareError(429, "rate_limited", retry=delay)


def start(body, web_origin):
    now = timezone.now()
    detached = Pairing.objects.filter(grant__isnull=True, expires_at__lte=now)
    ids = detached.order_by("expires_at").values("pk")[:64]
    detached.filter(pk__in=Subquery(ids)).delete()
    for _ in range(3):
        code = "".join(secrets.choice(CODE_ALPHABET) for _ in range(10))
        secret = issue_secret()
        salt = secrets.token_bytes(32)
        try:
            row = Pairing.objects.create(
                code_index=digest("code.index", code), poll_index=digest("poll.index", secret),
                salt=salt, code_verifier=digest("code.verify", salt + code.encode("ascii")),
                poll_verifier=digest("poll.verify", salt + secret.encode("ascii")),
                label=body.label, access_level=body.accessLevel, kinds=body.kinds,
                created_at=now, expires_at=now + LIFETIME, next_poll_at=now,
            )
        except IntegrityError:
            continue
        return {
            "userCode": code[:5] + "-" + code[5:],
            "pollSecret": secret,
            "verificationUrl": web_origin + "/settings/external-sharing",
            "expiresAt": utc_string(row.expires_at),
            "expiresIn": TTL,
            "interval": INTERVAL,
        }
    raise ShareError(503, "unavailable", retry=1)


def verified(rows, purpose, value):
    index = digest(purpose + ".index", value)
    row = rows.filter(**{purpose + "_index": index}).first()
    salt = bytes(row.salt) if row else bytes(32)
    expected = bytes(getattr(row, purpose + "_verifier")) if row else bytes(32)
    actual = digest(purpose + ".verify", salt + value.encode("ascii"))
    return row if hmac.compare_digest(expected, actual) else None


def pending(body, *, lock=False):
    rows = Pairing.objects.select_for_update() if lock else Pairing.objects.all()
    row = verified(rows, "code", body.userCode)
    if not row or row.expires_at <= timezone.now() or row.state != "pending":
        raise missing()
    if hasattr(body, "requestId") and str(row.pk) != body.requestId:
        raise missing()
    return row


def lookup(owner, body):
    row = pending(body)
    return {
        "requestId": str(row.pk), "label": row.label, "accessLevel": row.access_level,
        "kinds": row.kinds, "expiresAt": utc_string(row.expires_at),
    }


def transition(row, **changes):
    updated = Pairing.objects.filter(
        pk=row.pk, state=row.state, grant_id=row.grant_id, expires_at__gt=timezone.now()
    ).update(**changes)
    if updated != 1:
        raise ShareError(409, "conflict")


def deny(owner, body):
    with transaction.atomic():
        transition(pending(body, lock=True), state="denied", label="", kinds=[])


def check_scope(row, share):
    if share.accessLevel == "read_write" and row.access_level != "read_write":
        raise invalid()
    if any(entry.kind not in row.kinds for entry in share.sources):
        raise invalid()


def prepare(owner, body):
    check_scope(pending(body), body.share)
    with native.stoken_write_transaction():
        grant, tokens = control.create_locked(owner.pk, body.share, kinds=True)
        # Lock the request last. A concurrent denial rolls back the new grant.
        row = pending(body, lock=True)
        check_scope(row, body.share)
        transition(row, state="preparing", grant=grant)
        return {"grant": grant_json(grant, tokens, timezone.now(), kinds=True), "expiresAt": utc_string(row.expires_at)}


def finish(owner, body):
    with transaction.atomic():
        row = Pairing.objects.select_for_update(of=("self",)).filter(
            pk=body.requestId, grant_id=body.grantId, grant__owner=owner
        ).first()
        if not row or row.expires_at <= timezone.now():
            raise missing()
        if row.state == "preparing":
            transition(row, state="ready")


def waiting(owner_id):
    control.maintain_reservations()
    rows = Pairing.objects.filter(grant__owner_id=owner_id, expires_at__gt=timezone.now()).order_by("expires_at")
    return {"pairings": [
        {"grantId": str(grant_id), "label": label, "state": state, "expiresAt": utc_string(expiry)}
        for grant_id, label, state, expiry in rows.values_list(
            "grant_id", "grant__label", "state", "expires_at"
        )[:config.MAX_GRANTS]
    ]}


def gone():
    return ShareError(410, "invalid_or_expired")


def poll(body, origin):
    # Commit the interval separately. Never hold a request lock while
    # acquiring the stoken lock, and sample the deadline after any wait.
    with transaction.atomic():
        row = verified(Pairing.objects.select_for_update(), "poll", body.pollSecret)
        now = timezone.now()
        if not row or row.expires_at <= now:
            raise gone()
        admitted = Pairing.objects.filter(pk=row.pk, expires_at__gt=now, next_poll_at__lte=now).update(
            next_poll_at=now + timedelta(seconds=INTERVAL)
        )
        if not admitted:
            delay = max(1, math.ceil((row.next_poll_at - now).total_seconds()))
            raise ShareError(429, "rate_limited", retry=delay)
    if row.state == "denied":
        raise ShareError(403, "access_denied")
    if row.state != "ready":
        raise ShareError(202, "authorization_pending", retry=INTERVAL)
    return redeem(row, body.pollSecret, origin)


def redeem(hint, secret, origin):
    with native.stoken_write_transaction():
        owner_id = Grant.objects.filter(pk=hint.grant_id).values_list("owner_id", flat=True).first()
        if owner_id is None:
            raise gone()
        active = control.User.objects.select_for_update().filter(pk=owner_id, is_active=True).exists()
        try:
            _, grant = lock_source_and_grant(hint.grant_id, owner_id=owner_id)
        except ShareError:
            raise gone() from None
        rows = Pairing.objects.select_for_update().filter(pk=hint.pk, grant=grant, state="ready")
        row = verified(rows, "poll", secret)
        if not row:
            raise gone()
        tokens, token = grant_tokens(grant)
        if not active or not token or row.expires_at <= timezone.now():
            grant.delete()
        else:
            password = issue_secret()
            grant.salt = secrets.token_bytes(32)
            grant.verifier = password_verifier(grant.salt, password)
            grant.save(update_fields=["salt", "verifier"])
            sources = grant_json(grant, tokens, timezone.now(), kinds=True)["sources"]
            # Encode the bounded projection before consuming. No native identifiers
            # or owner-only metadata may be returned to the polling client.
            result = JSONResponse({
                "username": grant.username, "password": password, "accessLevel": grant.access_level,
                "davUrl": origin + config.DAV_BASE,
                "collections": [{"kind": item["kind"], "davPath": item["davPath"]} for item in sources],
            })
            removed, _ = rows.filter(expires_at__gt=timezone.now()).delete()
            if removed != 1:
                raise gone()
            return result
    # Invalid reservations must be deleted even though pickup failed.
    raise gone()
