"""Browser-based authentication for SilentSuite Bridge.

Implements an OAuth-style flow:
1. Bridge starts a temporary HTTP server on a random localhost port
2. Opens the user's default browser to the auth page
3. User enters account credentials in the browser
4. Bridge authenticates with Etebase server
5. On success, stores session token + password hash
6. Redirects browser to the bridge dashboard

For MVP, the auth page is served by the bridge itself.
In the future, this will redirect to app.silentsuite.io/bridge-auth.
"""

import hmac
import html as html_mod
import http.server
import json
import logging
import re
import secrets
import socket
import sys
import threading
import time
import urllib.parse
import webbrowser
from dataclasses import dataclass, field

from etebase import Account, Client
from etebase import etebase_python as _etebase_sdk

from . import activity, config, etebase_transport
from .accounts import store_authenticated_account
from .local_cache import CacheServerIdentityError
from .privacy_logging import log_bounded_failure

logger = logging.getLogger("silentsuite-bridge.auth")


@dataclass(frozen=True)
class AuthenticatedAccount:
    """Result of a successful bridge account authentication."""

    username: str
    server_url: str
    dav_password: str | None = field(default=None, repr=False)


class AuthenticationError(Exception):
    """User-safe authentication failure for bridge login flows."""


WRONG_CREDENTIALS_MESSAGE = "Wrong email or password."
UNREACHABLE_MESSAGE = "Can't reach the server. Check your internet connection and try again."
NOT_SILENTSUITE_MESSAGE = "This doesn't look like a SilentSuite server. Check the server URL."
SIGN_IN_FAILED_MESSAGE = (
    "Sign-in failed. Try again, or check the server URL in Advanced "
    "if you use your own server."
)

# etebase 0.32 raises one exception type, ``etebase_python.Error``, and keeps
# only a message: the server's ``detail``, or the SDK's fallback text. A 401 from
# the login endpoints carries one of these details (an unknown account and a
# wrong password stay indistinguishable); "Unauthorized" is the SDK's text for
# a 401 without a readable detail.
_WRONG_CREDENTIALS_DETAILS = frozenset(
    {"User not found", "Wrong password for user.", "Unauthorized"}
)
# Connection, DNS, TLS and timeout failures carry reqwest's error text, which
# starts with one of these. The two exact texts are the SDK's fallback for a
# 5xx (gateway or server down) without a readable detail.
_UNREACHABLE_PREFIXES = ("error sending request", "request or response body error")
_UNREACHABLE_DETAILS = frozenset({"Temporary server error", "Server error"})
# Replies that cannot come from a SilentSuite server: a 404 without detail, a
# redirect, an HTTP error without an Etebase error body, or a body that does
# not decode as msgpack (serde's decode error texts).
_NOT_SILENTSUITE_DETAILS = frozenset({"NotFound", "Got a redirect - should never happen"})
_NOT_SILENTSUITE_PREFIXES = (
    "invalid type: ",
    "invalid value: ",
    "invalid length ",
    "missing field ",
    "unknown field ",
    "unknown variant ",
)


def _auth_error_message(exc):
    """Map a login failure to a user-facing message.

    Refused credentials, a network or server outage and a reply that is clearly
    not from a SilentSuite server each get their own text. Anything else,
    including server details the bridge does not know, gets a neutral one.
    """
    if isinstance(exc, (etebase_transport.ClientCertificateError, etebase_transport.MfaError)):
        return exc.user_message
    if isinstance(exc, _etebase_sdk.Error):
        error_text = str(exc)
        if error_text in _WRONG_CREDENTIALS_DETAILS:
            return WRONG_CREDENTIALS_MESSAGE
        if error_text in _UNREACHABLE_DETAILS or error_text.startswith(_UNREACHABLE_PREFIXES):
            return UNREACHABLE_MESSAGE
        if (
            error_text in _NOT_SILENTSUITE_DETAILS
            or error_text.startswith(_NOT_SILENTSUITE_PREFIXES)
            or (error_text.startswith("HTTP error ") and error_text.endswith("Detail: 'null'"))
        ):
            return NOT_SILENTSUITE_MESSAGE
    return SIGN_IN_FAILED_MESSAGE


def _record_sign_in_failure(exc, message=None):
    if isinstance(exc, etebase_transport.ClientCertificateError):
        code = "sign_in_failed_certificate"
    else:
        code = {
            WRONG_CREDENTIALS_MESSAGE: "sign_in_failed_credentials",
            UNREACHABLE_MESSAGE: "sign_in_failed_unreachable",
            NOT_SILENTSUITE_MESSAGE: "sign_in_failed_not_silentsuite",
        }.get(message, "sign_in_failed_other")
    activity.observe(code)


def authenticate_and_store_account(email, password, server_url=None, mfa=None):
    """Authenticate with Etebase and persist one bridge account.

    Raises ``etebase_transport.MfaRequired`` when a 2FA code is needed; pass
    it as ``mfa=(method, code)`` on the next call.
    """
    email = (email or "").strip()
    server_url = (server_url or "").strip() or config.ETEBASE_SERVER_URL
    if not email or not password:
        raise ValueError("Email and password are required.")

    try:
        stored_session = etebase_transport.login_session(Account, Client, server_url, email, password, mfa)
    except etebase_transport.MfaRequired:
        raise
    except Exception as exc:
        message = _auth_error_message(exc)
        _record_sign_in_failure(exc, message)
        raise AuthenticationError(message) from exc

    try:
        result = store_authenticated_account(email, stored_session, server_url)
    except Exception as exc:
        _record_sign_in_failure(exc)
        raise
    # Update the process default only after account validation and persistence.
    if server_url != config.ETEBASE_SERVER_URL:
        config.ETEBASE_SERVER_URL = server_url
    logger.info("Authentication successful")
    return AuthenticatedAccount(result.username, server_url, result.dav_password)

MFA_WINDOW_SECONDS = 300
_MFA_METHODS = frozenset({"totp", "recovery"})
_pending_lock = threading.Lock()
# attempt id -> _PendingSignIn. Memory only: a browser sign-in that needs a
# code keeps its password here until its 2FA window ends, so each code can
# be sent with a fresh login. A timer drops it at the deadline even if no
# further request arrives.
_pending_sign_ins = {}


@dataclass(frozen=True)
class PendingMfa:
    """A browser sign-in waiting for a 2FA code."""

    attempt: str
    error: str | None = None


@dataclass
class _PendingSignIn:
    email: str
    password: str = field(repr=False)
    server_url: str
    deadline: float
    owner: object
    timer: threading.Timer = field(repr=False)


def _drop(attempt):
    """Remove one pending sign-in; the caller holds ``_pending_lock``."""
    pending = _pending_sign_ins.pop(attempt, None)
    if pending is not None:
        pending.timer.cancel()
    return pending


def _expire(attempt):
    with _pending_lock:
        _drop(attempt)


def _hold_for_mfa(email, password, server_url, deadline, owner, error=None):
    """Keep a sign-in for its next code under a new attempt id, until ``deadline``."""
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise AuthenticationError(etebase_transport.MfaError("mfa_challenge_expired").user_message)
    attempt = secrets.token_urlsafe(24)
    timer = threading.Timer(remaining, _expire, (attempt,))
    timer.daemon = True
    with _pending_lock:
        _pending_sign_ins[attempt] = _PendingSignIn(email, password, server_url, deadline, owner, timer)
        try:
            timer.start()
        except BaseException:
            # Without its timer the entry could outlive the 2FA window.
            del _pending_sign_ins[attempt]
            raise
    return PendingMfa(attempt, error)


def _take(attempt, owner):
    """Remove and return a live pending sign-in that belongs to ``owner``."""
    now = time.monotonic()
    with _pending_lock:
        for key in [key for key, pending in _pending_sign_ins.items() if pending.deadline <= now]:
            _drop(key)
        pending = _pending_sign_ins.get(attempt) if isinstance(attempt, str) else None
        if pending is None or pending.owner is not owner:
            return None
        return _drop(attempt)


def sign_in(email, password, server_url=None, owner=None):
    """Return the account, or ``PendingMfa`` when a 2FA code is needed.

    ``owner`` scopes the attempt to one sign-in page (None for the dashboard).
    """
    # Resolve the server once, so every code goes to the server that asked for it.
    server_url = (server_url or "").strip() or config.ETEBASE_SERVER_URL
    try:
        return authenticate_and_store_account(email, password, server_url)
    except etebase_transport.MfaRequired:
        return _hold_for_mfa(email, password, server_url, time.monotonic() + MFA_WINDOW_SECONDS, owner)


def continue_sign_in(attempt, method, code, owner=None):
    """Send a 2FA code for a pending sign-in; another ``PendingMfa`` means try again."""
    pending = _take(attempt, owner)
    if pending is None:
        raise AuthenticationError(etebase_transport.MfaError("mfa_challenge_expired").user_message)
    retry = (pending.email, pending.password, pending.server_url, pending.deadline, owner,
             etebase_transport.MFA_INVALID_MESSAGE)
    code = code.strip() if isinstance(code, str) else ""
    if method not in _MFA_METHODS or not code or len(code) > 64:
        return _hold_for_mfa(*retry)
    try:
        return authenticate_and_store_account(pending.email, pending.password, pending.server_url, (method, code))
    except etebase_transport.MfaRequired:
        return _hold_for_mfa(*retry)


def cancel_sign_in(attempt, owner=None):
    _take(attempt, owner)


def clear_pending_sign_ins(owner):
    """Forget every pending sign-in of one sign-in page, e.g. when it closes."""
    with _pending_lock:
        for key in [key for key, pending in _pending_sign_ins.items() if pending.owner is owner]:
            _drop(key)


# Simple HTML auth page
AUTH_PAGE_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>SilentSuite Bridge — Login</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            background: #0a0a0a;
            color: #e0e0e0;
            display: flex;
            justify-content: center;
            align-items: center;
            min-height: 100vh;
        }
        .container {
            background: #1a1a1a;
            border: 1px solid #333;
            border-radius: 12px;
            padding: 40px;
            max-width: 420px;
            width: 100%;
        }
        h1 {
            font-size: 24px;
            margin-bottom: 8px;
            color: #fff;
        }
        .subtitle {
            color: #888;
            margin-bottom: 32px;
            font-size: 14px;
        }
        .server-info {
            background: #111;
            border: 1px solid #2a2a2a;
            border-radius: 6px;
            padding: 10px 14px;
            margin-bottom: 24px;
            font-size: 13px;
            color: #888;
        }
        .server-info code {
            color: #aaa;
        }
        label {
            display: block;
            margin-bottom: 6px;
            font-size: 14px;
            color: #ccc;
        }
        input[type="email"], input[type="password"], input[type="url"], input[type="text"] {
            width: 100%;
            padding: 12px 14px;
            background: #111;
            border: 1px solid #333;
            border-radius: 8px;
            color: #fff;
            font-size: 16px;
            margin-bottom: 16px;
            outline: none;
            transition: border-color 0.2s;
        }
        input:focus {
            border-color: #555;
        }
        button {
            width: 100%;
            padding: 14px;
            background: #fff;
            color: #000;
            border: none;
            border-radius: 8px;
            font-size: 16px;
            font-weight: 600;
            cursor: pointer;
            transition: opacity 0.2s;
        }
        button:hover { opacity: 0.9; }
        button:disabled {
            opacity: 0.5;
            cursor: not-allowed;
        }
        .error {
            background: #2a1010;
            border: 1px solid #5a2020;
            color: #ff6b6b;
            padding: 12px;
            border-radius: 8px;
            margin-bottom: 16px;
            font-size: 14px;
            display: none;
        }
        .link-btn {
            width: auto;
            padding: 0;
            margin-top: 14px;
            margin-right: 16px;
            background: none;
            color: #aaa;
            font-size: 14px;
            font-weight: 400;
            text-decoration: underline;
        }
        .spinner {
            display: none;
            text-align: center;
            padding: 20px;
            color: #888;
        }
    </style>
</head>
<body>
    <div class="container">
        <h1>SilentSuite Bridge</h1>
        <p class="subtitle">Sign in to connect your calendar and contacts apps</p>
        <div class="server-info">
            Connecting to <code>SERVER_URL</code>
        </div>
        <div class="error" id="error"></div>
        <form id="loginForm" method="POST" action="/auth">
            <input type="hidden" name="csrf_token" value="CSRF_TOKEN">
            <label for="email">Email</label>
            <input type="email" id="email" name="email" required autofocus
                   placeholder="you@example.com">

            <label for="password">Password</label>
            <input type="password" id="password" name="password" required
                   placeholder="Your account password">

            <details style="margin-bottom:16px;">
                <summary style="cursor:pointer;font-size:13px;color:#888;list-style:none;display:flex;align-items:center;gap:6px;">
                    <span style="font-size:10px;color:#888;">&#9654;</span> Advanced
                </summary>
                <div style="margin-top:10px;">
                    <label for="server_url">Server URL</label>
                    <input type="url" id="server_url" name="server_url"
                           value="SERVER_URL"
                           placeholder="https://server.silentsuite.io">
                </div>
            </details>

            <button type="submit" id="submitBtn">Sign In</button>
        </form>
        <form id="mfaForm" hidden>
            <h1>Two-factor authentication</h1>
            <p class="subtitle" id="mfaHint">Enter the 6-digit code from your authenticator app.</p>
            <label for="mfaCode">2FA code</label>
            <input type="text" id="mfaCode" name="code" required autocomplete="one-time-code"
                   inputmode="numeric" maxlength="64">
            <button type="submit" id="mfaSubmit">Verify</button>
            <button type="button" class="link-btn" id="mfaSwitch">Use a recovery code</button>
            <button type="button" class="link-btn" id="mfaBack">Back</button>
        </form>
        <div class="spinner" id="spinner">Authenticating...</div>
        <div id="davPasswordResult" hidden>
            <h1>Save your DAV password</h1>
            <p>Use this password in your calendar and contacts apps. Save it now. The bridge only shows it when it is generated.</p>
            <p><code id="davPassword"></code></p>
            <button type="button" id="finishLogin">Continue to app setup</button>
        </div>
    </div>
    <script>
        const form = document.getElementById('loginForm');
        const btn = document.getElementById('submitBtn');
        const spinner = document.getElementById('spinner');
        const errorDiv = document.getElementById('error');

        const mfaForm = document.getElementById('mfaForm');
        const mfaCode = document.getElementById('mfaCode');
        const mfaSubmit = document.getElementById('mfaSubmit');
        let mfaAttempt = '';
        let mfaMethod = 'totp';
        const serverName = document.querySelector('.server-info code');
        const defaultServer = serverName.textContent;

        function setMfaMethod(method) {
            mfaMethod = method;
            const recovery = method === 'recovery';
            document.getElementById('mfaHint').textContent = recovery
                ? 'Enter one of your recovery codes.'
                : 'Enter the 6-digit code from your authenticator app.';
            document.getElementById('mfaSwitch').textContent = recovery
                ? 'Use a code from your app instead'
                : 'Use a recovery code';
            mfaCode.inputMode = recovery ? 'text' : 'numeric';
            mfaCode.autocomplete = recovery ? 'off' : 'one-time-code';
            mfaCode.placeholder = recovery ? 'XXXX-XXXX-XXXX-XXXX' : '';
            mfaCode.value = '';
            if (!mfaForm.hidden) mfaCode.focus();
        }

        function showSignIn(message) {
            mfaAttempt = '';
            mfaForm.hidden = true;
            // Forget the entered code and start the next code step from the app code.
            setMfaMethod('totp');
            serverName.textContent = defaultServer;
            form.style.display = '';
            btn.disabled = false;
            mfaSubmit.disabled = false;
            if (message) {
                errorDiv.textContent = message;
                errorDiv.style.display = 'block';
            }
        }

        document.getElementById('mfaSwitch').addEventListener('click', () => {
            errorDiv.style.display = 'none';
            setMfaMethod(mfaMethod === 'totp' ? 'recovery' : 'totp');
        });
        // Closing the tab at the code step forgets the password at once; the
        // server-side timer is the fallback if this request is lost. Use a
        // cors-mode fetch, not a beacon: Firefox sends a beacon with
        // "Origin: null" under this page's no-referrer policy, which the
        // server refuses.
        window.addEventListener('pagehide', () => {
            if (mfaAttempt) {
                fetch('/auth/mfa', {
                    method: 'POST',
                    keepalive: true,
                    body: new URLSearchParams({csrf_token: form.csrf_token.value, attempt: mfaAttempt, cancel: '1'})
                }).catch(() => {});
            }
        });
        document.getElementById('mfaBack').addEventListener('click', () => {
            const data = new URLSearchParams({csrf_token: form.csrf_token.value, attempt: mfaAttempt, cancel: '1'});
            fetch('/auth/mfa', {method: 'POST', body: data}).catch(() => {});
            errorDiv.style.display = 'none';
            showSignIn('');
        });

        function setBusy(busy) {
            document.getElementById('mfaSwitch').disabled = busy;
            document.getElementById('mfaBack').disabled = busy;
        }

        async function submitSignIn(path, data, button) {
            errorDiv.style.display = 'none';
            button.disabled = true;
            setBusy(true);
            spinner.style.display = 'block';
            try {
                const resp = await fetch(path, {
                    method: 'POST',
                    body: data
                });
                const result = await resp.json();
                if (result.mfaRequired) {
                    spinner.style.display = 'none';
                    form.password.value = '';
                    form.style.display = 'none';
                    mfaForm.hidden = false;
                    button.disabled = false;
                    if (!mfaAttempt) {
                        setMfaMethod('totp');
                        // Show the server this code goes to, also when Advanced changed it.
                        // Read the submitted value: the field stays editable while waiting.
                        serverName.textContent = (data.get('server_url') || '').trim() || defaultServer;
                    }
                    mfaAttempt = result.attempt;
                    if (result.error) {
                        errorDiv.textContent = result.error;
                        errorDiv.style.display = 'block';
                        mfaCode.value = '';
                        mfaCode.focus();
                    }
                } else if (result.success) {
                    mfaAttempt = '';
                    mfaForm.hidden = true;
                    mfaCode.value = '';
                    form.reset();
                    // The callback listener can close as soon as this response arrives.
                    const showSetup = () => {
                        const page = new Blob([result.setupPage], {type: 'text/html;charset=utf-8'});
                        window.location.replace(URL.createObjectURL(page));
                    };
                    if (result.davPassword) {
                        form.style.display = 'none';
                        spinner.style.display = 'none';
                        document.getElementById('davPassword').textContent = result.davPassword;
                        document.getElementById('davPasswordResult').hidden = false;
                        document.getElementById('finishLogin').addEventListener('click', () => {
                            document.getElementById('davPassword').textContent = '';
                            showSetup();
                        }, { once: true });
                    } else {
                        showSetup();
                    }
                } else {
                    spinner.style.display = 'none';
                    showSignIn(result.error);
                }
            } catch (err) {
                errorDiv.textContent = 'Connection error: ' + err.message;
                errorDiv.style.display = 'block';
                // Never leave a code on screen after a failed attempt.
                mfaCode.value = '';
                button.disabled = false;
                spinner.style.display = 'none';
            } finally {
                setBusy(false);
            }
        }

        form.addEventListener('submit', (e) => {
            e.preventDefault();
            submitSignIn('/auth', new URLSearchParams(new FormData(form)), btn);
        });
        mfaForm.addEventListener('submit', (e) => {
            e.preventDefault();
            const data = new URLSearchParams({
                csrf_token: form.csrf_token.value, attempt: mfaAttempt, method: mfaMethod, code: mfaCode.value
            });
            submitSignIn('/auth/mfa', data, mfaSubmit);
        });
    </script>
</body>
</html>"""

SUCCESS_PAGE_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>SilentSuite Bridge — Connected</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
            background: #0a0a0a;
            color: #e0e0e0;
            padding: 40px 20px;
        }
        .container { max-width: 680px; margin: 0 auto; }
        .hero {
            background: #1a1a1a;
            border: 1px solid #333;
            border-radius: 12px;
            padding: 40px;
            text-align: center;
            margin-bottom: 20px;
        }
        .check { font-size: 48px; margin-bottom: 16px; }
        h1 { font-size: 24px; margin-bottom: 8px; color: #4ade80; }
        .subtitle { color: #888; margin-bottom: 16px; font-size: 14px; }
        .url-box {
            background: #111;
            border: 1px solid #2a2a2a;
            border-radius: 8px;
            padding: 12px 14px;
            margin: 12px 0;
            display: flex;
            justify-content: space-between;
            align-items: center;
            text-align: left;
        }
        .url-box label {
            font-size: 12px;
            color: #888;
            display: block;
            margin-bottom: 2px;
        }
        .url-box code { color: #fff; font-size: 13px; }
        .copy-btn {
            background: #333;
            color: #fff;
            border: none;
            border-radius: 6px;
            padding: 6px 12px;
            cursor: pointer;
            font-size: 11px;
            flex-shrink: 0;
        }
        .copy-btn:hover { background: #444; }
        .url-note {
            color: #888;
            font-size: 12px;
            margin-top: 8px;
            font-style: italic;
        }
        .bookmark-box {
            background: #0a2a1a;
            border: 1px solid #166534;
            border-radius: 8px;
            padding: 14px 16px;
            margin: 16px 0;
            font-size: 14px;
            color: #4ade80;
            text-align: left;
        }
        .bookmark-box a {
            color: #fff;
            text-decoration: underline;
        }
        .next-step {
            background: #111;
            border: 1px solid #2a2a2a;
            border-radius: 8px;
            padding: 14px 16px;
            margin-top: 16px;
            font-size: 13px;
            color: #aaa;
            text-align: left;
        }
        .next-step strong { color: #ccc; }
        .next-step code {
            background: #0a0a0a;
            padding: 2px 6px;
            border-radius: 4px;
            color: #4ade80;
            font-size: 12px;
        }

        .card {
            background: #1a1a1a;
            border: 1px solid #333;
            border-radius: 12px;
            padding: 24px;
            margin-bottom: 20px;
        }
        .card h2 {
            font-size: 16px;
            color: #fff;
            margin-bottom: 16px;
            text-transform: uppercase;
            letter-spacing: 0.5px;
        }
        details {
            border: 1px solid #2a2a2a;
            border-radius: 8px;
            margin-bottom: 8px;
            overflow: hidden;
        }
        summary {
            padding: 12px 16px;
            cursor: pointer;
            font-size: 14px;
            font-weight: 500;
            color: #ccc;
            background: #111;
            list-style: none;
            display: flex;
            align-items: center;
            gap: 10px;
        }
        summary::-webkit-details-marker { display: none; }
        summary::before {
            content: "\\25B6";
            font-size: 10px;
            color: #888;
            transition: transform 0.2s;
        }
        details[open] summary::before { transform: rotate(90deg); }
        summary:hover { background: #1a1a1a; }
        .guide-content {
            padding: 16px;
            font-size: 13px;
            line-height: 1.7;
            color: #aaa;
            border-top: 1px solid #2a2a2a;
        }
        .guide-content ol {
            padding-left: 20px;
            margin: 8px 0;
        }
        .guide-content li { margin-bottom: 6px; }
        .guide-content code {
            background: #0a0a0a;
            padding: 2px 6px;
            border-radius: 4px;
            color: #4ade80;
            font-size: 12px;
        }
        .guide-content strong { color: #ccc; }
        .guide-content .doc-link {
            display: inline-block;
            margin-top: 10px;
            color: #4ade80;
            text-decoration: none;
            font-size: 12px;
        }
        .guide-content .doc-link:hover { text-decoration: underline; }

        .docs-link {
            text-align: center;
            padding: 16px;
            font-size: 13px;
            color: #888;
        }
        .docs-link a { color: #4ade80; text-decoration: none; }
        .docs-link a:hover { text-decoration: underline; }
        .redirect-note { color: #4ade80; font-size: 13px; margin-top: 12px; }
    </style>
</head>
<body>
    <div class="container">
        <div class="hero">
            <div class="check">&#10003;</div>
            <h1>Login successful</h1>
            <p class="subtitle">Signed in as <strong>USER_EMAIL</strong></p>
            <div class="url-box">
                <div>
                    <label>CalDAV / CardDAV URL</label>
                    <code id="bridgeUrl">BRIDGE_URL</code>
                </div>
                <button class="copy-btn" onclick="copyUrl(event, 'bridgeUrl')">Copy</button>
            </div>
            <p class="url-note">CalDAV and CardDAV share the same base URL &mdash; this is normal. Your app will discover calendars and contacts automatically.</p>
            <p class="url-note" style="color:#f59e0b;">If your browser address bar shows another localhost port, that is only the temporary sign-in page. Use the copied app URL above, not the address-bar URL.</p>
            <p class="url-note" style="color:#f59e0b;">This URL is for calendar/contact apps, not a web browser. Copy it into your app &mdash; opening it in a browser can expose your password in the address bar.</p>
            DASHBOARD_BOOKMARK
            <div class="next-step">
                You're signed in. This tab switches to the bridge dashboard as soon as the bridge is running. The PowerShell installer starts it for you. If you ran <code>--login</code> yourself, start the bridge now: on Windows with <code>silentsuite-bridge --background</code>, so it keeps running after you close the terminal; on macOS and Linux with <code>silentsuite-bridge</code>.
            </div>
            <p class="redirect-note" id="redirectNote">Waiting for the bridge dashboard...</p>
        </div>

        <div class="card">
            <h2>Connect Your Apps</h2>

            <details>
                <summary>Outlook (CalDav Synchronizer)</summary>
                <div class="guide-content">
                    <ol>
                        <li>Download and install the free <strong><a href="https://caldavsynchronizer.org/" target="_blank" rel="noopener" style="color:#4ade80;">CalDav Synchronizer</a></strong> plugin for Outlook.</li>
                        <li>Restart Outlook after installation.</li>
                        <li>Go to the <strong>CalDav Synchronizer</strong> tab in the ribbon and click <strong>Synchronization Profiles</strong>.</li>
                        <li>Click the <strong>+</strong> (Add) button to create a new profile.</li>
                        <li>Select <strong>Generic CalDAV/CardDAV</strong> as the profile type.</li>
                        <li>Set the <strong>DAV URL</strong> to: <code>BRIDGE_URL</code></li>
                        <li>Enter your <strong>account email</strong> as the username and your <strong>Bridge DAV password</strong>.</li>
                        <li>Choose the Outlook folder to sync with (e.g. your default Calendar).</li>
                        <li>Click <strong>Test or discover settings</strong> to verify the connection.</li>
                        <li>Click <strong>OK</strong> to save. For contacts, create a second profile with the same URL and select your Contacts folder.</li>
                    </ol>
                    <a class="doc-link" href="https://docs.silentsuite.io/user-guide/apps/windows" target="_blank" rel="noopener">Full Outlook guide &#8594;</a>
                </div>
            </details>

            <details>
                <summary>Thunderbird</summary>
                <div class="guide-content">
                    <ol>
                        <li>Open <strong>Thunderbird</strong> and switch to the <strong>Calendar</strong> tab (or press <code>Ctrl+Shift+C</code>).</li>
                        <li>Right-click in the calendar list on the left and select <strong>New Calendar...</strong></li>
                        <li>Choose <strong>On the Network</strong> and click <strong>Next</strong>.</li>
                        <li>Select <strong>CalDAV</strong> format and enter the URL: <code>BRIDGE_URL</code></li>
                        <li>When prompted, enter your <strong>account email</strong> and your <strong>Bridge DAV password</strong>.</li>
                        <li>Thunderbird will discover your calendars. Select the ones you want and click <strong>Subscribe</strong>.</li>
                        <li>For contacts: open the <strong>Address Book</strong>, click <strong>New Address Book</strong> &gt; <strong>Add CardDAV Address Book</strong>.</li>
                        <li>Enter the same URL: <code>BRIDGE_URL</code> and your credentials.</li>
                    </ol>
                    <a class="doc-link" href="https://docs.silentsuite.io/user-guide/apps/thunderbird" target="_blank" rel="noopener">Full Thunderbird guide &#8594;</a>
                </div>
            </details>

            <details>
                <summary>Apple Calendar &amp; Contacts (macOS)</summary>
                <div class="guide-content">
                    <strong>macOS:</strong>
                    <ol>
                        <li>Open <strong>System Settings</strong> (or System Preferences on older macOS) and go to <strong>Internet Accounts</strong>.</li>
                        <li>Click <strong>Add Other Account...</strong> then select <strong>CalDAV Account</strong>.</li>
                        <li>Set the Account Type to <strong>Manual</strong>.</li>
                        <li>Enter your <strong>account email</strong> as the username, your <strong>Bridge DAV password</strong>, and the server address: <code>BRIDGE_URL</code></li>
                        <li>Click <strong>Sign In</strong>. macOS Calendar will discover your calendars automatically.</li>
                        <li>To add contacts: repeat steps 1-2 but choose <strong>CardDAV Account</strong> and enter the same server URL and credentials.</li>
                    </ol>
                    <a class="doc-link" href="https://docs.silentsuite.io/user-guide/apps/macos" target="_blank" rel="noopener">Full macOS guide &#8594;</a>
                </div>
            </details>

            <details>
                <summary>GNOME Calendar &amp; Contacts</summary>
                <div class="guide-content">
                    <ol>
                        <li>Open <strong>GNOME Settings</strong> and go to <strong>Online Accounts</strong>.</li>
                        <li>Click <strong>Other</strong> (on GNOME 46+ you may see a dedicated <strong>CalDAV / CardDAV</strong> option).</li>
                        <li>Select <strong>CalDAV</strong> or <strong>GNOME Online Account (WebDAV)</strong>.</li>
                        <li>Enter the URL: <code>BRIDGE_URL</code></li>
                        <li>Enter your <strong>account email</strong> as the username and your <strong>Bridge DAV password</strong>.</li>
                        <li>Toggle on <strong>Calendar</strong> and <strong>Contacts</strong>.</li>
                        <li>GNOME Calendar and GNOME Contacts will both discover your data automatically.</li>
                    </ol>
                    <a class="doc-link" href="https://docs.silentsuite.io/user-guide/apps/gnome" target="_blank" rel="noopener">Full GNOME guide &#8594;</a>
                </div>
            </details>


            <details>
                <summary>Evolution</summary>
                <div class="guide-content">
                    <ol>
                        <li>Open <strong>Evolution</strong> and go to <strong>Edit &gt; Accounts</strong> (or <strong>File &gt; New &gt; Calendar</strong>).</li>
                        <li>Click <strong>Add</strong> and choose <strong>CalDAV</strong> as the type.</li>
                        <li>Enter the URL: <code>BRIDGE_URL</code></li>
                        <li>Enter your <strong>account email</strong> and your <strong>Bridge DAV password</strong>.</li>
                        <li>Click <strong>Find Calendars</strong> to discover available collections, then select the ones you want.</li>
                        <li>For contacts: go to <strong>File &gt; New &gt; Address Book</strong>, choose <strong>CardDAV</strong>, and enter the same URL and credentials.</li>
                    </ol>
                    <a class="doc-link" href="https://docs.silentsuite.io/user-guide/apps/evolution" target="_blank" rel="noopener">Full Evolution guide &#8594;</a>
                </div>
            </details>

        </div>

        <div class="docs-link">
            <a href="https://docs.silentsuite.io/user-guide/apps/dav-bridge" target="_blank" rel="noopener">Full documentation at docs.silentsuite.io &#8594;</a>
        </div>
    </div>
    <script>
        function copyUrl(event, id) {
            var text = document.getElementById(id).textContent;
            var btn = event.currentTarget;
            if (navigator.clipboard && window.isSecureContext) {
                navigator.clipboard.writeText(text).then(function() {
                    btn.textContent = 'Copied!';
                    setTimeout(function() { btn.textContent = 'Copy'; }, 2000);
                }).catch(function() {
                    fallbackCopy(text, btn);
                });
            } else {
                fallbackCopy(text, btn);
            }
        }
        function fallbackCopy(text, btn) {
            var ta = document.createElement('textarea');
            ta.value = text;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.select();
            try { document.execCommand('copy'); btn.textContent = 'Copied!'; }
            catch(e) { btn.textContent = 'Failed'; }
            document.body.removeChild(ta);
            setTimeout(function() { btn.textContent = 'Copy'; }, 2000);
        }
        (function redirectWhenDashboardIsReady() {
            var dashboardUrl = 'DASHBOARD_URL';
            var note = document.getElementById('redirectNote');
            if (!dashboardUrl) {
                if (note) { note.textContent = 'Dashboard is disabled for this bridge bind.'; }
                return;
            }

            var attempts = 0;
            var maxAttempts = 45;
            function tryDashboard() {
                attempts += 1;
                fetch(dashboardUrl, { mode: 'no-cors', cache: 'no-store' }).then(function() {
                    window.location.href = dashboardUrl;
                }).catch(function() {
                    if (attempts >= maxAttempts) {
                        if (note) {
                            note.textContent = 'The bridge is not running yet, so the dashboard did not open. Start the bridge (on Windows: silentsuite-bridge --background), then open ' + dashboardUrl + '. Keep this tab for the app URL above.';
                        }
                        return;
                    }
                    window.setTimeout(tryDashboard, 1000);
                });
            }
            window.setTimeout(tryDashboard, 1000);
        })();
    </script>
</body>
</html>"""


class AuthCallbackHandler(http.server.BaseHTTPRequestHandler):
    """HTTP request handler for the browser auth flow."""

    server_instance = None

    @staticmethod
    def _valid_csrf(provided, expected):
        return bool(expected) and isinstance(provided, str) and provided.isascii() and hmac.compare_digest(provided, expected)

    def end_headers(self):
        if self.command == "GET":
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Security-Policy", "frame-ancestors 'none'")
            self.send_header("Referrer-Policy", "no-referrer")
        super().end_headers()

    def _expected_host(self):
        host, port = self.server.server_address[:2]
        return f"{host}:{port}"

    def _trusted_request(self, state_changing=False):
        """Accept only requests addressed to the exact loopback origin we bound.

        A DNS-rebound name resolving to 127.0.0.1 still carries its own Host
        header (and Origin on a POST), so checking both keeps another site
        from reading this page or posting to it.
        """
        expected_host = self._expected_host()
        if self.headers.get("Host") != expected_host:
            return False
        if state_changing:
            origin = self.headers.get("Origin")
            if origin is not None and origin != f"http://{expected_host}":
                return False
        return True

    def log_request(self, code="-", size="-"):
        method = self.command if self.command in {"GET", "POST"} else "OTHER"
        status = code if isinstance(code, int) else "unknown"
        logger.debug(
            "Auth server request completed (method=%s status=%s)",
            method,
            status,
        )

    def log_message(self, format, *args):
        logger.debug("Auth server diagnostic suppressed")

    def do_GET(self):
        if not self._trusted_request():
            self.send_error(403)
            return
        if self.path == "/" or self.path.startswith("/auth"):
            html = AUTH_PAGE_HTML.replace("SERVER_URL", html_mod.escape(config.ETEBASE_SERVER_URL))
            html = html.replace("CSRF_TOKEN", html_mod.escape(self.server.csrf_token))
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(html.encode())
        elif self.path.startswith("/success"):
            page = self._success_page()
            if page is None:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.end_headers()
            self.wfile.write(page.encode())
        else:
            self.send_error(404)

    def _success_page(self):
        email = getattr(self.server, "authenticated_email", None)
        if email:
            # Use the registry's bound listeners for the DAV URL, preferring
            # loopback and falling back to a bound remote literal. Only before
            # serving has been attempted do we fall back to the configured
            # listener; after serving with no usable bound listener we show
            # an explicit unavailable note instead of a fabricated address.
            from .radicale.server import get_registry

            registry = get_registry()
            base = registry.dav_base_url(config.SSL_ENABLED)
            if base is not None:
                bridge_url = config.account_dav_url(base, email)
            elif registry.is_started or registry.is_stopped:
                bridge_url = "DAV URL unavailable: no usable listener is bound."
            else:
                base = config.local_base_url()
                bridge_url = config.account_dav_url(base, email)
            if config.is_dashboard_enabled():
                from .radicale.server import get_registry

                registry = get_registry()
                registry_url = registry.dashboard_url(config.SSL_ENABLED)
                if registry_url is not None:
                    dashboard_url = registry_url
                    dashboard_bookmark = (
                        '<div class="bookmark-box">&#11088; Bookmark '
                        f'<a href="{html_mod.escape(dashboard_url)}">{html_mod.escape(dashboard_url)}</a> '
                        "to find these details later</div>"
                    )
                elif registry.is_started or registry.is_stopped:
                    # Serving was attempted but no loopback bound — do not
                    # advertise an unbound requested URL.
                    dashboard_url = ""
                    dashboard_bookmark = (
                        '<div class="bookmark-box">'
                        "Dashboard is not configured or not bound on a loopback listener."
                        "</div>"
                    )
                else:
                    requested = config.requested_dashboard_listener()
                    dashboard_url = (
                        config.listener_base_url(requested["host"], requested["port"]) + "/"
                        if requested
                        else f"{config.local_base_url()}/"
                    )
                    dashboard_bookmark = (
                        '<div class="bookmark-box">&#11088; Bookmark '
                        f'<a href="{html_mod.escape(dashboard_url)}">{html_mod.escape(dashboard_url)}</a> '
                        "to find these details later</div>"
                    )
            else:
                dashboard_url = ""
                dashboard_bookmark = (
                    '<div class="bookmark-box">'
                    "Dashboard is not configured or not bound on a loopback listener."
                    "</div>"
                )

            page = SUCCESS_PAGE_HTML
            page = page.replace("USER_EMAIL", html_mod.escape(email))
            page = page.replace("BRIDGE_URL", html_mod.escape(bridge_url))
            page = page.replace("DASHBOARD_URL", html_mod.escape(dashboard_url))
            page = page.replace("DASHBOARD_BOOKMARK", dashboard_bookmark)
            return page
        return None

    def do_POST(self):
        if not self._trusted_request(state_changing=True):
            self.send_error(403)
            return
        if self.path in {"/auth", "/auth/mfa"}:
            try:
                content_length = int(self.headers.get("Content-Length", 0))
                if content_length < 0:
                    raise ValueError("Negative request length")
                if content_length > 64 * 1024:
                    self._json_response(413, {"success": False, "error": "Sign-in request is too large."})
                    return
                body = self.rfile.read(content_length)
                if len(body) != content_length:
                    raise ValueError("Incomplete request")
                params = urllib.parse.parse_qs(body.decode(), max_num_fields=16)
            except ValueError:
                self._json_response(400, {"success": False, "error": "Invalid authentication request."})
                return
            email = params.get("email", [""])[0].strip()
            password = params.get("password", [""])[0]
            server_url = params.get("server_url", [config.ETEBASE_SERVER_URL])[0].strip()
            csrf_token = params.get("csrf_token", [""])[0]
            if not self._valid_csrf(csrf_token, self.server.csrf_token):
                self._json_response(403, {
                    "success": False,
                    "error": "Invalid CSRF token.",
                })
                return

            attempt = params.get("attempt", [""])[0]
            if self.path == "/auth/mfa" and params.get("cancel"):
                cancel_sign_in(attempt, self.server)
                self._json_response(200, {"success": False, "cancelled": True})
                return
            try:
                if self.path == "/auth/mfa":
                    result = continue_sign_in(
                        attempt, params.get("method", [""])[0], params.get("code", [""])[0], self.server,
                    )
                else:
                    result = sign_in(email, password, server_url, self.server)
            except ValueError as exc:
                log_bounded_failure(
                    logger,
                    logging.WARNING,
                    "Authentication request was rejected",
                    exc,
                )
                self._json_response(400, {
                    "success": False,
                    "error": (
                        str(exc) if isinstance(exc, CacheServerIdentityError)
                        else "Invalid authentication request."
                    ),
                })
                return
            except AuthenticationError as exc:
                log_bounded_failure(
                    logger,
                    logging.WARNING,
                    "Authentication failed",
                    exc,
                )
                self._json_response(401, {
                    "success": False,
                    "error": str(exc),
                })
                return
            except Exception as exc:
                log_bounded_failure(
                    logger,
                    logging.ERROR,
                    "Authentication persistence failed",
                    exc,
                )
                self._json_response(500, {
                    "success": False,
                    "error": "Authentication could not be completed.",
                })
                return

            if isinstance(result, PendingMfa):
                self._json_response(200, {
                    "success": False,
                    "mfaRequired": True,
                    "attempt": result.attempt,
                    "error": result.error,
                })
                return

            # Store the email and server URL for the success handler
            self.server.authenticated_email = result.username
            self.server.authenticated_server_url = result.server_url

            try:
                response = {"success": True, "setupPage": self._success_page()}
                if result.dav_password is not None:
                    response["davPassword"] = result.dav_password
                self._json_response(200, response)
            finally:
                self._signal_complete()
        else:
            self.send_error(404)

    def _json_response(self, code, data):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())

    def _signal_complete(self):
        if hasattr(self.server, "auth_complete"):
            self.server.auth_complete.set()


class BoundedAuthHTTPServer(http.server.HTTPServer):
    """Suppress request/parser tracebacks and attacker-controlled values."""

    def handle_error(self, request, client_address):
        logger.error("Auth server request failed")


def _find_free_port():
    """Find a random free port on localhost."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _start_command():
    if config.get_platform() == "windows":
        if getattr(sys, "frozen", False):
            # The download keeps its platform-specific name and is often not
            # on PATH, so name the running executable (PowerShell syntax).
            # PowerShell also ends a single-quoted string at U+2018-U+201B,
            # so double those like the ASCII quote.
            quoted = "'" + re.sub("(['\u2018\u2019\u201a\u201b])", r"\1\1", sys.executable) + "'"
            return f"& {quoted} --background"
        return "silentsuite-bridge --background"
    return "silentsuite-bridge"


def browser_login(running_bridge=False):
    """Run the browser-based login flow.

    Starts a temporary HTTP server, opens the browser to the login page,
    and waits for the user to authenticate.

    ``running_bridge`` is true when called from inside a running bridge (the
    tray), which starts the account's sync itself. From the command line the
    next step is printed: a bridge that is already running starts the new
    account's worker on its next DAV request for it.

    Returns the authenticated email, or None if cancelled.
    """
    config.ensure_data_dir()

    port = _find_free_port()
    server = BoundedAuthHTTPServer(("127.0.0.1", port), AuthCallbackHandler)
    server.auth_complete = threading.Event()
    server.authenticated_email = None
    server.authenticated_server_url = config.ETEBASE_SERVER_URL
    server.csrf_token = secrets.token_urlsafe(32)

    auth_url = f"http://127.0.0.1:{port}/"

    logger.info("Starting auth server on port %d", port)
    print(f"\nOpening browser for authentication...")
    print(f"If the browser doesn't open, visit: {auth_url}\n")

    # Start server in background thread
    server_thread = threading.Thread(target=server.serve_forever, daemon=True)
    server_thread.start()

    # Open browser
    try:
        webbrowser.open(auth_url)
    except Exception:
        pass  # Browser might not be available (headless), URL is printed

    # Wait for auth to complete (or timeout after 5 minutes)
    try:
        completed = server.auth_complete.wait(timeout=300)
        if not completed:
            logger.warning("Auth timed out after 5 minutes")
            print("Authentication timed out. Please try again.")
            return None
    except KeyboardInterrupt:
        print("\nAuthentication cancelled.")
        return None
    finally:
        server.shutdown()
        server.server_close()
        clear_pending_sign_ins(server)

    email = server.authenticated_email
    if email:
        if running_bridge:
            print(f"\n  Login successful! The bridge is already running.")
        else:
            print(
                "\n  Login successful! If the bridge is already running, it starts "
                "syncing this account the next time your calendar or contacts app connects."
            )
            print("  Otherwise start it with:")
            print(f"    {_start_command()}")
        print()
        print("  Etebase server configured.")
        if config.is_dashboard_enabled():
            from .operator_output import ADDRESS_WITHHELD_NOTE, address_detail_enabled
            from .radicale.server import get_registry

            # Bound and requested dashboard URLs are listener address material:
            # print them only on an interactive channel or with the explicit
            # detail opt-in, matching the startup and bind reports.
            detail = address_detail_enabled()
            withheld = False
            registry = get_registry()
            registry_url = registry.dashboard_url(config.SSL_ENABLED)
            if registry_url is not None:
                if detail:
                    print(f"  Dashboard available on the loopback listener: {registry_url}")
                else:
                    print("  Dashboard available on the bound loopback listener.")
                    withheld = True
            elif registry.is_started or registry.is_stopped:
                print(
                    "  Dashboard is not bound on a loopback listener; "
                    "check SILENTSUITE_SERVER_HOSTS for a loopback entry."
                )
            else:
                requested = config.requested_dashboard_listener()
                if requested and detail:
                    url = config.listener_base_url(requested["host"], requested["port"]) + "/"
                    print(f"  Dashboard will be available on the configured loopback listener: {url}")
                else:
                    print("  Dashboard will be available on the configured loopback listener.")
                    withheld = bool(requested)
            if withheld:
                print(f"  {ADDRESS_WITHHELD_NOTE}")
        else:
            # No loopback entry in SILENTSUITE_SERVER_HOSTS: the dashboard is
            # never served on wildcard or remote listeners.
            print(
                "  Dashboard is not configured on a loopback listener; "
                "add a loopback entry to SILENTSUITE_SERVER_HOSTS to use it."
            )
        print("  CalDAV/CardDAV account configured.")
        print(f"\n  Full setup guides: https://docs.silentsuite.io/user-guide/apps/dav-bridge\n")

    return email
