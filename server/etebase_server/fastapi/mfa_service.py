"""Database and policy helpers for the MFA login gate and enrollment flows.

The cryptographic transforms live in :mod:`etebase_server.mfa`; this module
owns the state machine, transactions, replay protection, rate limiting and
audit logging.  Routers stay thin so every path uses the same invariants.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import logging
import math
import secrets
import urllib.parse
import uuid
from datetime import timedelta

from django.conf import settings
from django.db import transaction
from django.db.models import Count, Min, Q
from django.utils import timezone
from fastapi import Request

from etebase_server import mfa
from etebase_server.django.models import (
    MfaPendingLogin,
    MfaRateLimitEvent,
    MfaRecoveryCode,
    MfaState,
    UserInfo,
    sha256_hex,
)
from etebase_server.django.token_auth.models import AuthToken
from etebase_server.myauth.models import UserType

from .exceptions import (
    MfaAlreadyEnabled,
    MfaChallengeExpired,
    MfaEnrollmentExpired,
    MfaInvalidCode,
    MfaNotEnabled,
    MfaStepUpRequired,
    MfaTooManyAttempts,
    MfaUnavailable,
)

logger = logging.getLogger("etebase_server.mfa")
audit_logger = logging.getLogger("etebase_server.mfa.audit")

PENDING_LOGIN_TTL = timedelta(minutes=5)
ENROLLMENT_TTL = timedelta(minutes=15)
MAX_PENDING_ATTEMPTS = 5
MAX_ACTIVE_PENDING_LOGINS = 5
RATE_LIMIT_WINDOW = timedelta(minutes=15)
RATE_LIMIT_RETENTION = timedelta(days=1)

# Consecutive wrong factors on an account (login and step-up together).  The
# first LOCKOUT_FREE_FAILURES are free; each further failure doubles the
# lockout, starting at LOCKOUT_BASE, until it reaches LOCKOUT_MAX at the 16th
# failure.  From then on a password holder gets one guess a day until a factor
# is accepted, instead of the ~960 a day the sliding window alone allowed.
LOCKOUT_FREE_FAILURES = 4
LOCKOUT_BASE = timedelta(minutes=1)
LOCKOUT_MAX = timedelta(hours=24)

# scope -> (failed attempts allowed per account, failed attempts allowed per source)
RATE_LIMITS = {
    "mfa_verify": (10, 30),
    "mfa_enroll_confirm": (20, 60),
    "mfa_disable": (10, 30),
    "mfa_regenerate": (10, 30),
    "mfa_change_password": (10, 30),
    "mfa_login_email": (10, 30),
}


def get_mfa_key() -> bytes:
    """Return the configured MFA encryption key, failing closed if unusable."""
    try:
        return mfa.decode_encryption_key(settings.ETEBASE_MFA_ENCRYPTION_KEY)
    except Exception as exc:
        # The message names the setting but never contains key material.
        logger.error("MFA is unavailable: %s", exc)
        raise MfaUnavailable() from None


def lock_account(user: UserType) -> UserInfo:
    """Take the per-account row lock that login and change_password hold.

    Login decides between a session and an MFA challenge under this lock, so
    every change to the MFA state takes it too; otherwise a password login that
    overlaps enabling MFA can commit a session after the other sessions were
    revoked.  Lock order is always: this lock, then the MFA state, then pending
    logins (as :func:`lock_mfa_state` and ``mfa_verify`` take them).
    """
    return UserInfo.objects.select_for_update().get(owner=user)


def is_mfa_enabled(user: UserType) -> bool:
    return MfaState.objects.filter(user=user, totp_enabled_at__isnull=False).exists()


def active_methods(user: UserType) -> list[str]:
    if not is_mfa_enabled(user):
        return []
    methods = ["totp"]
    if MfaRecoveryCode.objects.filter(user=user, consumed_at__isnull=True).exists():
        methods.append("recovery")
    return methods


def recovery_codes_remaining(user: UserType) -> int:
    return MfaRecoveryCode.objects.filter(user=user, consumed_at__isnull=True).count()


def format_recovery_codes(codes: list[str]) -> list[str]:
    return [mfa.format_recovery_code(code) for code in codes]


def create_pending_login(user: UserType, *, refreshable: bool) -> tuple[str, MfaPendingLogin]:
    """Create the short-lived continuation returned after password proof.

    The raw token is returned to the caller exactly once; only its SHA-256
    digest is stored.  A password holder cannot grow the table without bound:
    at most five live challenges exist per account.
    """
    now = timezone.now()
    token = "mfa_" + secrets.token_urlsafe(32)
    with transaction.atomic():
        active = MfaPendingLogin.objects.filter(user=user, consumed_at__isnull=True, expires_at__gt=now)
        if active.count() >= MAX_ACTIVE_PENDING_LOGINS:
            oldest = active.order_by("created_at").first()
            if oldest is not None:
                MfaPendingLogin.objects.filter(pk=oldest.pk).update(consumed_at=now)
        pending = MfaPendingLogin.objects.create(
            user=user,
            challenge_hash=sha256_hex(token),
            expires_at=now + PENDING_LOGIN_TTL,
            refreshable=refreshable,
        )
    return token, pending


def get_pending_login(token: str, *, for_update: bool = False) -> MfaPendingLogin | None:
    if not isinstance(token, str) or not token.startswith("mfa_") or len(token) > 128:
        return None
    queryset = MfaPendingLogin.objects.select_related("user")
    if for_update:
        queryset = queryset.select_for_update()
    return queryset.filter(challenge_hash=sha256_hex(token)).first()


def consume_pending_login(pending: MfaPendingLogin, now=None) -> None:
    MfaPendingLogin.objects.filter(pk=pending.pk, consumed_at__isnull=True).update(consumed_at=now or timezone.now())


def record_pending_failure(pending: MfaPendingLogin) -> bool:
    """Count a wrong factor on a challenge. Returns True when the challenge is burned.

    ``pending`` must be row-locked by the caller's transaction, so parallel
    requests cannot get past MAX_PENDING_ATTEMPTS.
    """
    now = timezone.now()
    pending.attempts += 1
    pending.last_attempt_at = now
    if pending.attempts >= MAX_PENDING_ATTEMPTS and pending.consumed_at is None:
        pending.consumed_at = now
    pending.save(update_fields=["attempts", "last_attempt_at", "consumed_at"])
    return pending.consumed_at is not None


def lockout_delay(failures: int) -> timedelta | None:
    """Lockout after ``failures`` consecutive wrong factors, or None."""
    if failures <= LOCKOUT_FREE_FAILURES:
        return None
    # The exponent cap only keeps the arithmetic small; LOCKOUT_MAX binds first.
    exponent = min(failures - LOCKOUT_FREE_FAILURES - 1, 16)
    return min(LOCKOUT_BASE * (2**exponent), LOCKOUT_MAX)


def _retry_after_until(until, now) -> int:
    return max(1, int((until - now).total_seconds()) + 1)


def lock_mfa_state(user: UserType, *, scope: str) -> MfaState:
    """Lock the account's enabled MFA state before verifying a factor.

    Must run inside a transaction that also records the verification result
    (:func:`check_factor`).  Every factor check on the account (login and
    step-up) takes this row lock first, so the lockout and the account's
    sliding window are read and written without races.  Lock order is always
    MFA state, then pending logins, as in :func:`disable_mfa`.
    """
    state = MfaState.objects.select_for_update().filter(user=user, totp_enabled_at__isnull=False).first()
    if state is None:
        raise MfaNotEnabled()
    state.user = user
    now = timezone.now()
    if state.locked_until is not None and state.locked_until > now:
        raise MfaTooManyAttempts(_retry_after_until(state.locked_until, now))
    retry_after = check_rate_limit(scope, user=user, ip_hash=None)
    if retry_after:
        raise MfaTooManyAttempts(retry_after)
    return state


def check_factor(state: MfaState, method: str, code: str, *, scope: str, ip_hash: str | None) -> bool:
    """Verify a factor under :func:`lock_mfa_state` and record the outcome.

    The failure counter, lockout and rate-limit event are written in the
    caller's transaction.  On False the caller must let that transaction
    commit (raise only after leaving it), or the failure is lost.
    """
    if verify_factor(state, method, code):
        if state.failed_attempts or state.locked_until is not None:
            MfaState.objects.filter(pk=state.pk).update(failed_attempts=0, locked_until=None)
        return True
    now = timezone.now()
    failures = state.failed_attempts + 1
    delay = lockout_delay(failures)
    MfaState.objects.filter(pk=state.pk).update(
        failed_attempts=failures, locked_until=now + delay if delay is not None else None
    )
    record_rate_limit_event(scope, user=state.user, ip_hash=ip_hash)
    if delay is not None:
        audit("locked_out", user=state.user, failures=failures, seconds=int(delay.total_seconds()))
    return False


def verify_totp(state: MfaState, code: str) -> bool:
    """Verify a TOTP and advance the replay counter atomically.

    ``state`` must be row-locked by the caller's transaction.  Returning False
    covers both a wrong code and a replayed step; callers must not distinguish
    the two.
    """
    if not state.totp_secret:
        return False
    if state.encryption_key_version != 1:
        logger.error("MFA state uses unsupported key version %s", state.encryption_key_version)
        raise MfaUnavailable()
    key = get_mfa_key()
    try:
        secret = mfa.decrypt_totp_secret(bytes(state.totp_secret), key)
    except Exception:
        logger.exception("MFA TOTP secret could not be decrypted")
        raise MfaUnavailable() from None
    candidate = mfa.verify_totp(secret, code)
    if candidate is None:
        return False
    updated = (
        MfaState.objects.filter(pk=state.pk)
        .filter(Q(last_accepted_totp_step__isnull=True) | Q(last_accepted_totp_step__lt=candidate))
        .update(last_accepted_totp_step=candidate)
    )
    return updated == 1


def verify_recovery_code(state: MfaState, code: str) -> bool:
    """Consume a matching recovery code with a single conditional update."""
    try:
        digest = mfa.recovery_code_hash(code)
    except ValueError:
        return False
    updated = MfaRecoveryCode.objects.filter(
        user_id=state.user_id, code_hash=digest, consumed_at__isnull=True
    ).update(consumed_at=timezone.now())
    return updated == 1


def generate_recovery_codes(user: UserType) -> list[str]:
    """Create one batch of recovery codes and store only their digests.

    The caller is responsible for deleting an older batch inside the same
    transaction when regenerating.
    """
    codes = mfa.generate_recovery_codes()
    batch_id = uuid.uuid4()
    MfaRecoveryCode.objects.bulk_create(
        [
            MfaRecoveryCode(
                user=user,
                code_hash=mfa.recovery_code_hash(code),
                batch_id=batch_id,
            )
            for code in codes
        ]
    )
    return codes


def revoke_other_sessions(user: UserType, *, keep_key: str | None = None, clear_keep_refresh: bool = False) -> None:
    """Revoke sessions after a security-state change.

    When ``keep_key`` is given the current session survives; setting
    ``clear_keep_refresh`` also removes its refresh grant so a stolen refresh
    token cannot outlive an MFA enable/disable/regenerate.
    """
    sessions = AuthToken.objects.filter(user=user)
    if keep_key is None:
        sessions.delete()
        return
    if clear_keep_refresh:
        sessions.filter(key=keep_key).update(refresh_digest=None)
    sessions.exclude(key=keep_key).delete()


def invalidate_pending_logins(user: UserType) -> None:
    """Cancel every open MFA login of the account.

    Locks the MFA state first (``mfa_verify`` holds it while it completes a
    login), so a login being verified either commits its session before this
    returns, where the caller's session revocation sees it, or finds its
    challenge consumed.
    """
    MfaState.objects.select_for_update().filter(user=user).first()
    MfaPendingLogin.objects.filter(user=user, consumed_at__isnull=True).update(consumed_at=timezone.now())


def client_ip(request: Request) -> str:
    # The leftmost X-Forwarded-For entry is whatever the client sent, so it
    # would let one source spread its failures over many rate-limit buckets.
    # Behind a proxy, the ASGI server's proxy-header handling sets client.host.
    return request.client.host if request.client else ""


def ip_digest(request: Request) -> str | None:
    address = client_ip(request)
    if not address:
        return None
    return hmac.new(settings.SECRET_KEY.encode("utf-8"), address.encode("utf-8"), hashlib.sha256).hexdigest()


def rate_limit_wait(scope, limit, now, *, window=None, **filters) -> int:
    """Wait for a slot in a rolling window, scope-wide if no filters are given."""
    duration = window if window is not None else RATE_LIMIT_WINDOW
    events = MfaRateLimitEvent.objects.filter(scope=scope, created_at__gt=now - duration, **filters)
    recent = events.aggregate(total=Count("pk"), oldest=Min("created_at"))
    if recent["total"] < limit:
        return 0
    until = recent["oldest"] + duration
    if window is None:
        return _retry_after_until(until, now)
    return max(1, math.ceil((until - now).total_seconds()))


def check_rate_limit(scope: str, *, user: UserType | None, ip_hash: str | None) -> int:
    """Return 0 when allowed, otherwise the Retry-After seconds."""
    account_limit, ip_limit = RATE_LIMITS.get(scope, (10, 30))
    now = timezone.now()
    if user is not None:
        wait = rate_limit_wait(scope, account_limit, now, user=user)
        if wait:
            return wait
    return rate_limit_wait(scope, ip_limit, now, ip_hash=ip_hash) if ip_hash else 0


def record_rate_limit_event(scope: str, *, user: UserType | None, ip_hash: str | None, now=None) -> None:
    MfaRateLimitEvent.objects.create(scope=scope, user=user, ip_hash=ip_hash, created_at=now or timezone.now())


def cleanup_rate_limit_events(now=None) -> int:
    cutoff = (now or timezone.now()) - RATE_LIMIT_RETENTION
    deleted, _ = MfaRateLimitEvent.objects.filter(created_at__lt=cutoff).delete()
    return deleted


def audit(event: str, *, user: UserType | None = None, request: Request | None = None, **fields) -> None:
    """Write a structured audit line without factor values or bearer secrets."""
    request_id = request.headers.get("x-request-id") if request is not None else None
    safe_fields = " ".join(
        f"{key}={value}" for key, value in fields.items() if value is not None and key not in {"code", "token", "secret"}
    )
    audit_logger.info(
        "mfa_event=%s user_id=%s request_id=%s %s",
        event,
        getattr(user, "pk", None),
        request_id or "-",
        safe_fields,
    )


def provisioning_uri(user: UserType, secret: bytes) -> str:
    issuer = settings.ETEBASE_MFA_ISSUER
    label = urllib.parse.quote(f"{issuer}:{user.username or user.email}", safe="")
    secret_b32 = base64.b32encode(secret).decode("ascii").rstrip("=")
    query = urllib.parse.urlencode(
        {
            "secret": secret_b32,
            "issuer": issuer,
            "algorithm": "SHA1",
            "digits": mfa.TOTP_DIGITS,
            "period": mfa.TOTP_PERIOD_SECONDS,
        }
    )
    return f"otpauth://totp/{label}?{query}"


def start_totp_enrollment(user: UserType) -> tuple[str, str, str]:
    """Create a pending TOTP secret. Returns (enrollment token, manual key, URI)."""
    key = get_mfa_key()
    secret = mfa.generate_totp_secret()
    ciphertext = mfa.encrypt_totp_secret(secret, key)
    token = mfa.generate_enrollment_token()
    now = timezone.now()
    with transaction.atomic():
        # Serialize with logins and other MFA changes on the account.
        lock_account(user)
        state = MfaState.objects.select_for_update().filter(user=user).first()
        if state is not None and state.totp_enabled_at is not None:
            raise MfaAlreadyEnabled()
        if state is None:
            state = MfaState(user=user)
        state.totp_secret = ciphertext
        state.encryption_key_version = 1
        state.totp_enabled_at = None
        state.last_accepted_totp_step = None
        state.totp_pending_expires_at = now + ENROLLMENT_TTL
        state.enrollment_token_hash = mfa.hash_token(token)
        state.save()
    secret_b32 = base64.b32encode(secret).decode("ascii").rstrip("=")
    return token, secret_b32, provisioning_uri(user, secret)


def confirm_totp_enrollment(
    user: UserType, enrollment_token: str, code: str, *, keep_key: str | None = None
) -> list[str]:
    """Confirm the first TOTP, activate MFA and return the recovery codes once."""
    now = timezone.now()
    with transaction.atomic():
        lock_account(user)
        state = MfaState.objects.select_for_update().filter(user=user).first()
        if state is None or state.totp_enabled_at is not None or not state.totp_secret:
            raise MfaNotEnabled()
        if state.totp_pending_expires_at is None or state.totp_pending_expires_at <= now:
            raise MfaEnrollmentExpired()
        if not state.enrollment_token_hash or not hmac.compare_digest(
            state.enrollment_token_hash, mfa.hash_token(enrollment_token)
        ):
            raise MfaInvalidCode()
        key = get_mfa_key()
        try:
            secret = mfa.decrypt_totp_secret(bytes(state.totp_secret), key)
        except Exception:
            logger.exception("MFA enrollment secret could not be decrypted")
            raise MfaUnavailable() from None
        candidate = mfa.verify_totp(secret, code)
        if candidate is None:
            raise MfaInvalidCode()
        state.totp_enabled_at = now
        state.last_accepted_totp_step = candidate
        state.totp_pending_expires_at = None
        state.enrollment_token_hash = None
        state.save(
            update_fields=[
                "totp_enabled_at",
                "last_accepted_totp_step",
                "totp_pending_expires_at",
                "enrollment_token_hash",
                "updated_at",
            ]
        )
        MfaRecoveryCode.objects.filter(user=user).delete()
        codes = generate_recovery_codes(user)
        invalidate_pending_logins(user)
        revoke_other_sessions(user, keep_key=keep_key, clear_keep_refresh=True)
    return codes


def verify_factor(state: MfaState, method: str, code: str) -> bool:
    if method == "totp":
        return verify_totp(state, code)
    if method == "recovery":
        return verify_recovery_code(state, code)
    return False


def consume_step_up_factor(
    user: UserType, method: str | None, code: str | None, *, scope: str, request: Request
) -> None:
    """Require and consume a factor for a sensitive authenticated action.

    The caller has already proved password possession by signing the request,
    so a missing or wrong factor must fail closed.  Verification runs in its
    own transaction: the replay counter, failure counter and rate-limit event
    must survive a later failure of the action itself.
    """
    if not is_mfa_enabled(user):
        raise MfaNotEnabled()
    ip_hash = ip_digest(request)
    retry_after = check_rate_limit(scope, user=None, ip_hash=ip_hash)
    if retry_after:
        raise MfaTooManyAttempts(retry_after)
    if method not in ("totp", "recovery") or not code:
        raise MfaStepUpRequired(active_methods(user))
    with transaction.atomic():
        state = lock_mfa_state(user, scope=scope)
        valid = check_factor(state, method, code, scope=scope, ip_hash=ip_hash)
    if not valid:
        raise MfaInvalidCode()


def disable_mfa(user: UserType, *, keep_key: str | None = None) -> None:
    with transaction.atomic():
        lock_account(user)
        state = MfaState.objects.select_for_update().filter(user=user, totp_enabled_at__isnull=False).first()
        if state is None:
            raise MfaNotEnabled()
        state.totp_secret = None
        state.totp_enabled_at = None
        state.last_accepted_totp_step = None
        state.totp_pending_expires_at = None
        state.enrollment_token_hash = None
        state.save(
            update_fields=[
                "totp_secret",
                "totp_enabled_at",
                "last_accepted_totp_step",
                "totp_pending_expires_at",
                "enrollment_token_hash",
                "updated_at",
            ]
        )
        MfaRecoveryCode.objects.filter(user=user).delete()
        invalidate_pending_logins(user)
        revoke_other_sessions(user, keep_key=keep_key, clear_keep_refresh=True)


def regenerate_recovery_codes(user: UserType, *, keep_key: str | None = None) -> list[str]:
    with transaction.atomic():
        lock_account(user)
        state = MfaState.objects.select_for_update().filter(user=user, totp_enabled_at__isnull=False).first()
        if state is None:
            raise MfaNotEnabled()
        MfaRecoveryCode.objects.filter(user=user).delete()
        codes = generate_recovery_codes(user)
        invalidate_pending_logins(user)
        revoke_other_sessions(user, keep_key=keep_key, clear_keep_refresh=True)
    return codes


def pending_login_result(pending: MfaPendingLogin) -> None:
    """Raise the right error for a pending challenge that cannot be used."""
    now = timezone.now()
    if pending.consumed_at is not None:
        raise MfaChallengeExpired()
    if pending.expires_at <= now:
        consume_pending_login(pending, now)
        raise MfaChallengeExpired()
    if pending.attempts >= MAX_PENDING_ATTEMPTS:
        raise MfaTooManyAttempts(max(1, int((pending.expires_at - now).total_seconds()) + 1))
