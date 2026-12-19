"""Authenticated native routes and their durable effects across plan changes."""

from concurrent.futures import ThreadPoolExecutor
from unittest.mock import Mock

import pytest
from django.core.management import call_command
from django.utils import timezone

from etebase_server.django import models
from etebase_server.fastapi import hosted, test_list_limits
from etebase_server.fastapi.conftest import decode_response, msgpack_post
from etebase_server.fastapi.exceptions import HttpError
from etebase_server.fastapi.routers.hosted_plan import router
from etebase_server.fastapi.routers.test_invitation_lifecycle import _invite
from etebase_server.fastapi.test_list_limits import COLLECTION_PREFIX, _add_collection, _token, _uid

client = test_list_limits.client
PLAN = "/api/v1/hosted-plan/"


@pytest.fixture
def account(client, user_factory, monkeypatch, tmp_path, settings):
    settings.MEDIA_ROOT = str(tmp_path)
    owner = user_factory()
    models.HostedAccount.objects.create(user=owner, legacy=False)
    plans = {owner.pk: "free"}
    monkeypatch.setattr(hosted, "enabled", lambda: True)
    monkeypatch.setattr(hosted, "_lookup", plans.__getitem__)
    client.app.include_router(router, prefix=PLAN.rstrip("/"))
    return owner, {"Authorization": f"Token {_token(owner)}"}, plans


def item(uid, meta=b"{}", chunks=(), deleted=False):
    return {
        "uid": uid, "version": 1,
        "content": {"uid": _uid("rev"), "meta": meta, "deleted": deleted, "chunks": chunks},
    }


def create(client, headers, uid, kind=b"opaque"):
    return msgpack_post(client, COLLECTION_PREFIX + "/", {
        "collectionType": kind, "collectionKey": b"key", "item": item(uid),
    }, headers=headers)


def batch(client, headers, uid, items, route="batch"):
    return msgpack_post(client, f"{COLLECTION_PREFIX}/{uid}/item/{route}/", {"items": items}, headers=headers)


def limited(response):
    assert response.status_code == 403
    assert decode_response(response)["code"] == "hosted_limit"


def test_internal_access_contract(monkeypatch):
    monkeypatch.delenv("ETEBASE_HOSTED_PLAN_URL", raising=False)
    monkeypatch.delenv("ETEBASE_HOSTED_PLAN_TOKEN", raising=False)
    assert hosted.plan(7) == "legacy"
    monkeypatch.setenv("ETEBASE_HOSTED_PLAN_URL", "http://billing/internal/hosted-access")
    with pytest.raises(HttpError):
        hosted._lookup(7)
    monkeypatch.setenv("ETEBASE_HOSTED_PLAN_TOKEN", "a" * 64)
    peer = Mock()
    monkeypatch.setattr(hosted, "HTTPConnection", Mock(return_value=peer))
    reply = peer.getresponse.return_value
    reply.status = 200
    reply.read.return_value = b'{"plan":"free"}'
    assert hosted._lookup(7) == "free"
    peer.request.assert_called_once_with(
        "POST", "/internal/hosted-access", '{"principal": "7"}',
        {"Authorization": "Bearer " + "a" * 64, "Content-Type": "application/json"},
    )
    for status, body in [(503, b'{"plan":"premium"}'), (200, b'{"plan":"free","plan":"premium"}'), (200, b'{}')]:
        reply.status = status
        reply.read.return_value = body
        with pytest.raises(HttpError) as error:
            hosted._lookup(7)
        assert error.value.status_code == 503


@pytest.mark.parametrize("route", ["batch", "transaction"])
def test_quota_counts_live_deduplicated_chunks_and_rolls_back(client, account, monkeypatch, tmp_path, route):
    owner, headers, _ = account
    col = _add_collection(owner)
    monkeypatch.setattr(hosted, "LIMIT", 10)
    chunk, uid = _uid("chunk"), _uid("item")
    linked = item(uid, chunks=[(chunk, b"123456"), (chunk, None)])
    assert batch(client, headers, col.uid, [linked], route).status_code == 200
    status = client.get(PLAN, headers=headers)
    assert status.headers["cache-control"] == "no-store"
    assert status.json() == {"plan": "free", "storagePercent": 100}
    assert client.get(PLAN + "selection/", headers=headers).json() == {
        "revision": 0, "ownedCollections": [col.uid],
        "incomingCollections": [], "editableCollections": [col.uid],
    }
    files = set(path for path in tmp_path.rglob("*") if path.is_file())
    limited(batch(client, headers, col.uid, [item(_uid("item"), chunks=[(_uid("chunk"), b"1")])], route))
    assert set(path for path in tmp_path.rglob("*") if path.is_file()) == files
    assert col.items.count() == 2
    assert col.chunks.count() == 1
    col.chunks.update(byte_size=None)
    assert client.get(PLAN, headers=headers).status_code == 503
    call_command("backfill_chunk_sizes")
    assert hosted.usage(owner.pk) == 10
    tombstone = item(uid, deleted=True)
    tombstone["etag"] = linked["content"]["uid"]
    assert batch(client, headers, col.uid, [tombstone], route).status_code == 200
    assert client.get(PLAN, headers=headers).json()["storagePercent"] == 20
    assert col.chunks.count() == 1


def test_staging_expires_separately_and_cannot_bypass_live_limit(client, account, monkeypatch):
    owner, headers, _ = account
    col = _add_collection(owner)
    monkeypatch.setattr(hosted, "LIMIT", 8)

    def upload(uid):
        return client.put(f"{COLLECTION_PREFIX}/{col.uid}/item/{col.uid}/chunk/{uid}/", headers=headers, content=b"123456")

    first, second = _uid("chunk"), _uid("chunk")
    assert upload(first).status_code == 201
    limited(upload(second))
    col.chunks.update(staged_until=timezone.now())
    assert upload(second).status_code == 201
    assert col.chunks.get().uid == second
    limited(batch(client, headers, col.uid, [item(_uid("item"), chunks=[(second, None)])]))
    assert col.chunks.get().staged_until is not None
    assert hosted.usage(owner.pk) == 2


def test_same_type_restore_and_reversible_selection(client, account):
    owner, headers, plans = account
    first, second = _uid("col"), _uid("col")
    assert create(client, headers, first).status_code == 201
    limited(create(client, headers, second))
    assert batch(client, headers, first, [item(first, deleted=True)]).status_code == 200
    assert create(client, headers, second).status_code == 201
    limited(batch(client, headers, first, [item(first)]))
    plans[owner.pk] = "premium"
    assert batch(client, headers, first, [item(first)]).status_code == 200
    plans[owner.pk] = "free"
    limited(batch(client, headers, first, [item(_uid("item"))]))
    revision = client.get(PLAN + "selection/", headers=headers).json()["revision"]
    choice = {"editableCollection": first, "revision": revision}
    assert client.post(PLAN, json=choice, headers=headers).status_code == 204
    choice["editableCollection"] = second
    assert client.post(PLAN, json=choice, headers=headers).status_code == 409
    choice["revision"] += 1
    assert client.post(PLAN, json=choice, headers=headers).status_code == 204
    assert batch(client, headers, second, [item(_uid("item"))]).status_code == 200
    limited(batch(client, headers, first, [item(_uid("item"))]))
    assert client.get(f"{COLLECTION_PREFIX}/{first}/", headers=headers).status_code == 200


def test_incoming_limit_and_suspension_without_removal(client, account, user_factory):
    user, headers, plans = account
    owner = user_factory("sender", "sender@example.com")
    models.HostedAccount.objects.create(user=owner, legacy=False)
    plans[owner.pk] = "premium"
    first, second = _add_collection(owner), _add_collection(owner)

    def accept(col):
        invitation = _invite(col.members.get(user=owner), user)
        return msgpack_post(client, f"/api/v1/invitation/incoming/{invitation.uid}/accept/",
                            {"collectionType": b"opaque", "encryptionKey": b"key"}, headers=headers)

    assert accept(first).status_code == 201
    limited(accept(second))
    plans[owner.pk] = "free"
    limited(client.get(f"{COLLECTION_PREFIX}/{first.uid}/", headers=headers))
    response = client.get(COLLECTION_PREFIX + "/", headers=headers)
    assert decode_response(response)["data"] == []
    assert first.members.filter(user=user).exists()
    assert not models.CollectionMemberRemoved.objects.filter(user=user).exists()
    plans[owner.pk] = "premium"
    assert client.get(f"{COLLECTION_PREFIX}/{first.uid}/", headers=headers).status_code == 200


@pytest.mark.postgres_only
def test_simultaneous_writers_cannot_spend_the_same_allowance(client, account, monkeypatch):
    owner, headers, _ = account
    cols = [_add_collection(owner), _add_collection(owner)]
    monkeypatch.setattr(hosted, "LIMIT", 6)

    def send(col):
        return batch(client, headers, col.uid, [item(_uid("item"))]).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(send, cols)) == [200, 403]
    assert hosted.usage(owner.pk) == 6


def test_snapshot_is_explicit_and_never_admits_unknown_accounts(client, user_factory, monkeypatch):
    from django.core.management.base import CommandError

    old = user_factory()
    monkeypatch.setattr(hosted, "enabled", lambda: True)
    lookup = Mock(side_effect=hosted.unavailable())
    monkeypatch.setattr(hosted, "_lookup", lookup)
    call_command("snapshot_hosted_legacy")
    with pytest.raises(HttpError):
        hosted.plan(old.pk)
    call_command("snapshot_hosted_legacy", apply_count=1)
    assert hosted.plan(old.pk) == "legacy"
    lookup.assert_not_called()
    new = user_factory("new-account", "new@example.com")
    with pytest.raises(CommandError):
        call_command("snapshot_hosted_legacy", apply_count=2)
    with pytest.raises(HttpError):
        hosted.plan(new.pk)
    models.HostedAccount.objects.filter(pk=old.pk).update(legacy=False)
    with pytest.raises(HttpError):
        hosted.plan(old.pk)
    lookup.assert_called_once_with(old.pk)


def test_enrollment_change_during_preparation_fails_closed(client, account, monkeypatch):
    owner, headers, _ = account
    col = _add_collection(owner)

    def enroll(pk):
        models.HostedAccount.objects.filter(pk=pk).update(legacy=False)
        return "legacy"

    models.HostedAccount.objects.filter(pk=owner.pk).update(legacy=True)
    monkeypatch.setattr(hosted, "plan", enroll)
    assert batch(client, headers, col.uid, [item(_uid("item"))]).status_code == 503
    assert col.items.count() == 1


def test_owned_read_and_delete_survive_billing_failure(client, account, monkeypatch):
    owner, headers, _ = account
    col = _add_collection(owner)
    monkeypatch.setattr(hosted, "_lookup", Mock(side_effect=hosted.unavailable()))
    assert client.get(f"{COLLECTION_PREFIX}/{col.uid}/", headers=headers).status_code == 200
    assert batch(client, headers, col.uid, [item(_uid("item"))]).status_code == 503
    assert batch(client, headers, col.uid, [item(col.uid, deleted=True)]).status_code == 200


def test_single_opaque_replacement_is_bounded(client, account):
    owner, headers, _ = account
    first, second = _uid("col"), _uid("col")
    assert create(client, headers, first).status_code == 201
    assert client.post(PLAN, headers=headers, json={"vacateCollection": first, "revision": 1}).status_code == 204
    assert create(client, headers, second).status_code == 201
    limited(client.post(PLAN, headers=headers, json={"vacateCollection": second, "revision": 3}))
    limited(create(client, headers, _uid("col")))
    assert hosted.selections(owner.pk)[2] == [second]
    assert models.Collection.objects.filter(owner=owner).count() == 2


@pytest.mark.postgres_only
def test_simultaneous_selection_only_one_revision_commits(client, account):
    owner, headers, _ = account
    cols = [_add_collection(owner), _add_collection(owner)]

    def choose(col):
        return client.post(PLAN, headers=headers, json={"editableCollection": col.uid, "revision": 0}).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(choose, cols)) == [204, 409]
    assert models.HostedAccount.objects.get(pk=owner.pk).revision == 1


def test_hosted_file_io_runs_outside_sync_transaction(client, account, monkeypatch):
    from django.db import connection

    from etebase_server.fastapi.hosted_uploads import storage

    owner, headers, _ = account
    col = _add_collection(owner)
    save = storage.save
    checks = []

    def checked_save(*args, **kwargs):
        checks.append(connection.in_atomic_block)
        return save(*args, **kwargs)

    monkeypatch.setattr(storage, "save", checked_save)
    inline = item(_uid("item"), chunks=[(_uid("chunk"), b"abcd")])
    assert batch(client, headers, col.uid, [inline]).status_code == 200
    assert checks == [False]
    assert not models.HostedUpload.objects.exists()


@pytest.mark.postgres_only
def test_simultaneous_accepts_share_one_slot(client, account, user_factory):
    user, headers, plans = account
    owner = user_factory("sender", "sender@example.com")
    models.HostedAccount.objects.create(user=owner, legacy=False)
    plans[owner.pk] = "premium"
    invites = [_invite(_add_collection(owner).members.get(user=owner), user) for _ in range(2)]

    def accept(invitation):
        return msgpack_post(
            client, f"/api/v1/invitation/incoming/{invitation.uid}/accept/",
            {"collectionType": b"opaque", "encryptionKey": b"key"}, headers=headers,
        ).status_code

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(accept, invites)) == [201, 403]
    assert models.CollectionMember.objects.filter(user=user).count() == 1


@pytest.mark.parametrize("plan,limit", [("free", "files"), ("premium", "bytes"), ("legacy", "bytes")])
def test_one_owner_cannot_exhaust_staging(client, account, user_factory, monkeypatch, plan, limit):
    from etebase_server.fastapi import hosted_uploads

    owner, headers, plans = account
    plans[owner.pk] = plan
    models.HostedAccount.objects.filter(pk=owner.pk).update(legacy=plan == "legacy")
    other = user_factory("other-owner", "other-owner@example.com")
    models.HostedAccount.objects.create(user=other, legacy=True)
    other_headers = {"Authorization": f"Token {_token(other)}"}
    first, second = _add_collection(owner), _add_collection(other)
    if limit == "files":
        monkeypatch.setattr(hosted_uploads, "OWNER_CHUNKS", 2)
        monkeypatch.setattr(hosted_uploads, "GLOBAL_CHUNKS", 3)
    else:
        monkeypatch.setattr(hosted_uploads, "OWNER_BYTES", 2)
        monkeypatch.setattr(hosted_uploads, "GLOBAL_BYTES", 3)

    def upload(col, auth):
        return client.put(f"{COLLECTION_PREFIX}/{col.uid}/item/{col.uid}/chunk/{_uid('chunk')}/",
                          headers=auth, content=b"x")

    # Both unfinished reservations and unlinked PUTs count against the owner.
    hosted_uploads.reserve(owner.pk, {"pending": b"x"}, free=plan == "free")
    assert upload(first, headers).status_code == 201
    limited(upload(first, headers))
    assert upload(second, other_headers).status_code == 201
    assert upload(second, other_headers).status_code == 503
    limited(upload(first, headers))


def test_staging_fits_full_import_batch_with_room_for_other_accounts(account):
    from etebase_server.fastapi import hosted_uploads
    from etebase_server.fastapi.routers.collection import MAX_BULK_ITEMS

    owner, _, _ = account
    # A full batch with a data chunk and mapping header per item.
    payloads = {str(n): b"x" for n in range(2 * MAX_BULK_ITEMS)}
    assert len(hosted_uploads.reserve(owner.pk, payloads, free=True)) == len(payloads)
    assert hosted_uploads.OWNER_CHUNKS <= hosted_uploads.GLOBAL_CHUNKS // 4
    assert 64 * 1024 * 1024 <= hosted_uploads.OWNER_BYTES <= hosted_uploads.GLOBAL_BYTES // 4


@pytest.mark.parametrize("resource", ["files", "bytes"])
def test_free_accounts_leave_staging_for_premium_and_legacy(client, account, user_factory, monkeypatch, resource):
    from etebase_server.fastapi import hosted_uploads

    _, _, plans = account
    if resource == "files":
        monkeypatch.setattr(hosted_uploads, "OWNER_CHUNKS", 2)
        monkeypatch.setattr(hosted_uploads, "GLOBAL_CHUNKS", 8)
    else:
        monkeypatch.setattr(hosted, "LIMIT", 2)
        monkeypatch.setattr(hosted_uploads, "GLOBAL_BYTES", 8)

    def uploader(name, plan):
        user = user_factory(name, f"{name}@example.com")
        models.HostedAccount.objects.create(user=user, legacy=plan == "legacy")
        plans[user.pk] = plan
        uid = _add_collection(user).uid
        headers = {"Authorization": f"Token {_token(user)}"}

        def put():
            return client.put(f"{COLLECTION_PREFIX}/{uid}/item/{uid}/chunk/{_uid('chunk')}/",
                              headers=headers, content=b"x")

        return put

    for index in range(3):
        upload = uploader(f"free-{index}", "free")
        assert upload().status_code == 201
        assert upload().status_code == 201
        limited(upload())

    # A fresh Free principal still has personal capacity. Shared saturation is retryable.
    fresh = uploader("fresh", "free")
    assert fresh().status_code == 503
    premium = uploader("premium", "premium")
    legacy = uploader("legacy", "legacy")
    assert premium().status_code == 201
    assert legacy().status_code == 201
    assert premium().status_code == 503


def test_batch_promotes_staged_and_inline_chunks_once_after_quota_retry(client, account, monkeypatch, tmp_path):
    owner, headers, _ = account
    col = _add_collection(owner)
    staged, inline = _uid("chunk"), _uid("chunk")
    path = f"{COLLECTION_PREFIX}/{col.uid}/item/{col.uid}/chunk/{staged}/"
    assert client.put(path, headers=headers, content=b"123456").status_code == 201
    original = col.chunks.get(uid=staged)
    files = {path for path in tmp_path.rglob("*") if path.is_file()}
    items = [
        item(_uid("item"), chunks=[(staged, None), (inline, b"abcd")]),
        item(_uid("item"), chunks=[(inline, None), (staged, None)]),
    ]

    # Three metadata records plus two distinct chunks total 16 bytes.
    monkeypatch.setattr(hosted, "LIMIT", 15)
    limited(batch(client, headers, col.uid, items))
    assert col.chunks.get().staged_until == original.staged_until is not None
    assert hosted.usage(owner.pk) == 2
    assert not models.HostedUpload.objects.exists()
    assert {path for path in tmp_path.rglob("*") if path.is_file()} == files

    monkeypatch.setattr(hosted, "LIMIT", 16)
    assert batch(client, headers, col.uid, items).status_code == 200
    assert hosted.usage(owner.pk) == 16
    assert col.chunks.count() == 2
    assert not col.chunks.filter(staged_until__isnull=False).exists()
    assert not models.HostedUpload.objects.exists()
    with col.chunks.get(uid=inline).chunkFile.open("rb") as stored:
        assert stored.read() == b"abcd"
