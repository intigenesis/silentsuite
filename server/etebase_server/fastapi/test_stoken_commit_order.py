"""Collection sync cursors stay safe while PostgreSQL writers overlap."""

import time
from concurrent.futures import ThreadPoolExecutor
from queue import Queue
from threading import Event, local
from unittest.mock import patch

import pytest
from django.db import connection, connections, transaction
from fastapi import BackgroundTasks

from etebase_server.django import models
from etebase_server.fastapi import test_list_limits
from etebase_server.fastapi.conftest import decode_response, msgpack_post
from etebase_server.fastapi.exceptions import ValidationError
from etebase_server.fastapi.routers import collection as routes
from etebase_server.fastapi.test_list_limits import COLLECTION_PREFIX, _add_collection, _add_item, _token, _uid

pytestmark = [pytest.mark.postgres_only, pytest.mark.django_db(transaction=True)]
client = test_list_limits.client
WAIT = 10


def _item(uid, revision_uid, etag=None):
    return routes.CollectionItemIn(
        uid=uid,
        version=1,
        etag=etag,
        content=routes.CollectionItemRevisionInOut(uid=revision_uid, meta=b"{}", deleted=False, chunks=[]),
    )


def _list_page(client, listing, headers, collection_type, stoken=None):
    params = {"limit": 1}
    if stoken is not None:
        params["stoken"] = stoken
    if listing == "list_multi":
        response = msgpack_post(
            client,
            f"{COLLECTION_PREFIX}/list_multi/",
            {"collectionTypes": [collection_type]},
            params=params,
            headers=headers,
        )
    else:
        response = client.get(f"{COLLECTION_PREFIX}/", params=params, headers=headers)
    assert response.status_code == 200, response.content
    page = decode_response(response)
    assert len(page["data"]) <= 1
    return page


def _write(write, ready, *, release=None, rollback=False):
    db = connections["default"]
    try:
        if release is None:
            with db.cursor() as cursor:
                cursor.execute("SET statement_timeout = '30s'")
            ready.put(db.connection.info.backend_pid)
            return write()

        # Pause at the end of the actual writer transaction, after its writes.
        method = "rollback" if rollback else "commit"
        finish = getattr(db, method)

        def pause():
            ready.put(db.connection.info.backend_pid)
            released = release.wait(2 * WAIT)
            finish()
            assert released, "timed out waiting to finish the first writer"

        with patch.object(db, method, pause):
            return write()
    finally:
        db.close()


def _wait_for_second_writer(first_pid, second_pid, second):
    deadline = time.monotonic() + WAIT
    with connection.cursor() as cursor:
        while time.monotonic() < deadline:
            if second.done():
                second.result()
                return False
            cursor.execute(
                """
                SELECT %s = ANY(pg_blocking_pids(%s)) AND EXISTS (
                    SELECT 1 FROM pg_locks WHERE pid = %s AND locktype = 'advisory' AND NOT granted
                )
                """,
                [first_pid, second_pid, second_pid],
            )
            if cursor.fetchone()[0]:
                return True
            time.sleep(0.01)
    pytest.fail("the second writer neither finished nor reached the advisory lock")


@pytest.mark.parametrize("listing", ["get", "list_multi"])
@pytest.mark.parametrize("first_change", ["update", "remove", "rollback"])
def test_collection_sync_cursor_follows_commit_order(client, user_factory, listing, first_change):
    owner = user_factory("stoken-order-owner")
    collection = _add_collection(owner)
    member = collection.members.get(user=owner)
    collection_type = bytes(member.collectionType.uid)
    headers = {"Accept": "application/msgpack", "Authorization": f"Token {_token(owner)}"}
    initial = _list_page(client, listing, headers, collection_type)
    assert [entry["item"]["uid"] for entry in initial["data"]] == [collection.uid]
    assert initial["done"] and initial["stoken"]

    updated_revision = _uid("rev")
    items = [_item(collection.uid, updated_revision, etag=collection.etag)]
    if first_change == "rollback":
        items.append(_item(collection.uid, _uid("rev"), etag=collection.etag))

    def update():
        routes.item_bulk_common(routes.ItemBatchIn(items=items), owner, None, collection.uid, True, BackgroundTasks())

    def first_write():
        if first_change == "remove":
            member.revoke()
        elif first_change == "rollback":
            with pytest.raises(ValidationError) as exc:
                update()
            assert exc.value.code == "item_failed"
            assert [error.code for error in exc.value.errors] == ["wrong_etag"]
        else:
            update()

    new_uid, new_revision = _uid("col"), _uid("rev")
    new_collection = routes.CollectionIn(
        item=_item(new_uid, new_revision), collectionType=collection_type, collectionKey=b"\x01" * 32
    )
    first_ready, second_ready, release = Queue(), Queue(), Event()
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(_write, first_write, first_ready, release=release, rollback=first_change == "rollback")
        try:
            first_pid = first_ready.get(timeout=WAIT)
            second = pool.submit(_write, lambda: routes._create(new_collection, owner), second_ready)
            second_pid = second_ready.get(timeout=WAIT)
            waited = _wait_for_second_writer(first_pid, second_pid, second)
            pages = [_list_page(client, listing, headers, collection_type, initial["stoken"])]
        finally:
            release.set()
        first.result(timeout=WAIT)
        second.result(timeout=WAIT)

    for _ in range(3):
        stoken = pages[-1]["stoken"]
        assert stoken
        page = _list_page(client, listing, headers, collection_type, stoken)
        pages.append(page)
        if not page["data"]:
            assert page["done"] and page["stoken"] == stoken
            assert not page.get("removedMemberships")
            break
    else:
        pytest.fail("did not reach the terminal empty page")

    changes = [(entry["item"]["uid"], entry["item"]["content"]["uid"]) for page in pages for entry in page["data"]]
    expected = [(new_uid, new_revision)]
    if first_change == "update":
        expected.insert(0, (collection.uid, updated_revision))
    assert changes == expected
    removed = [entry["uid"] for page in pages for entry in (page.get("removedMemberships") or [])]
    assert removed == ([collection.uid] if first_change == "remove" else [])
    assert waited, "the second writer must wait for the first writer's transaction to finish"


def test_stoken_sequence_uses_cache_one():
    with connection.cursor() as cursor:
        cursor.execute(
            """
            SELECT cache_size FROM pg_sequences
            WHERE to_regclass(format('%%I.%%I', schemaname, sequencename)) = pg_get_serial_sequence(%s, 'id')::regclass
            """,
            [models.Stoken._meta.db_table],
        )
        assert cursor.fetchone() == (1,)


def test_stoken_writer_rejects_nested_transaction():
    with transaction.atomic(), pytest.raises(RuntimeError, match="require an outermost transaction"):
        with models.stoken_write_transaction():
            pytest.fail("nested writer entered")


def _batch(owner, collection, items):
    routes.item_bulk_common(routes.ItemBatchIn(items=items), owner, None, collection.uid, False, BackgroundTasks())


def _is_chunk_read(sql):
    return sql.startswith("SELECT") and models.CollectionItemChunk._meta.db_table in sql


@pytest.mark.parametrize("reference_limit, expected_reads", [(60, 1), (59, 60)])
def test_existing_chunk_reads_and_replay(user_factory, settings, tmp_path, monkeypatch, reference_limit, expected_reads):
    # Crossing the lookup budget must fall back without rejecting the batch.
    monkeypatch.setattr(routes, "MAX_BULK_ITEMS", reference_limit)
    settings.MEDIA_ROOT = str(tmp_path)
    owner = user_factory("chunk-reuse")
    collection = _add_collection(owner)
    a, b = _uid("chunk"), _uid("chunk")
    seed = _item(_uid("item"), _uid("rev"))
    seed.content.chunks = [(a, b"first"), (b, b"second")]
    _batch(owner, collection, [seed])

    items = [_item(_uid("item"), _uid("rev")) for _ in range(20)]
    for item in items:
        item.content.chunks = [(b, None), (a, None), (b, None)]

    reads = 0

    def count_reads(execute, sql, params, many, context):
        nonlocal reads
        if _is_chunk_read(sql):
            reads += 1
        return execute(sql, params, many, context)

    with connection.execute_wrapper(count_reads):
        _batch(owner, collection, items)
    assert reads == expected_reads
    reads = 0
    with connection.execute_wrapper(count_reads):
        _batch(owner, collection, items)
    assert reads == 0
    relations = models.RevisionChunkRelation.objects.filter(revision__item__collection=collection)
    assert list(relations.values_list("chunk__uid", flat=True)) == [a, b] + [b, a, b] * 20


def test_batch_first_use_and_stale_revision_rollback(user_factory, settings, tmp_path):
    settings.MEDIA_ROOT = str(tmp_path)
    owner = user_factory("chunk-order")
    collection = _add_collection(owner)
    chunk = _uid("chunk")
    missing, supplied = [_item(_uid("item"), _uid("rev")) for _ in range(2)]
    missing.content.chunks = [(chunk, None)]
    supplied.content.chunks = [(chunk, b"original"), (chunk, b"ignored")]
    with pytest.raises(ValidationError) as exc:
        _batch(owner, collection, [missing, supplied])
    assert [(error.field, error.code) for error in exc.value.errors] == [(missing.uid, "chunk_no_content")]
    assert not collection.chunks.exists()
    assert not collection.items.filter(uid__in=[missing.uid, supplied.uid]).exists()

    _batch(owner, collection, [supplied, missing])
    with collection.chunks.get(uid=chunk).chunkFile.open("rb") as stored:
        assert stored.read() == b"original"
    update = _item(supplied.uid, _uid("rev"), etag=supplied.content.uid)
    stale = _item(missing.uid, _uid("rev"), etag=_uid("stale"))
    stale.content.chunks = [(_uid("chunk"), None)]
    with pytest.raises(ValidationError) as exc:
        routes.item_bulk_common(
            routes.ItemBatchIn(items=[update, stale]), owner, None, collection.uid, True, BackgroundTasks()
        )
    assert [(error.field, error.code) for error in exc.value.errors] == [(stale.uid, "wrong_etag")]
    assert collection.items.get(uid=supplied.uid).etag == supplied.content.uid
    assert not models.CollectionItemRevision.objects.filter(uid=update.content.uid).exists()


@pytest.mark.parametrize("batched", [False, True, True, False, True, False, False, True])
def test_unrelated_save_during_import(user_factory, settings, tmp_path, monkeypatch, capsys, batched):
    """Report one synthetic overlap. Only query counts and ordering are deterministic."""
    settings.MEDIA_ROOT = str(tmp_path)
    # Interleave the direct lookup fallback and the batch path on the same runner.
    if not batched:
        monkeypatch.setattr(routes._BatchChunks, "by_uid", None)
    importer = user_factory("importer")
    editor = user_factory("editor", email="editor@example.com")
    destination, calendar = _add_collection(importer), _add_collection(editor)
    event = _add_item(calendar, _uid("item"))
    items = [_item(_uid("item"), _uid("rev")) for _ in range(20)]
    for item in items:
        item.content.chunks = [(_uid("chunk"), b"import")]

    # The two accounts may use the same chunk UID for different content.
    shared_uid = items[0].content.chunks[0][0]
    edit = _item(event.uid, _uid("rev"), etag=event.etag)
    edit.content.chunks = [(shared_uid, b"edit")]
    solo = _item(event.uid, _uid("rev"), etag=edit.content.uid)
    solo.content.chunks = [(_uid("chunk"), b"solo")]

    acquired, resume = Event(), Event()
    storage = models.CollectionItemChunk._meta.get_field("chunkFile").storage
    save = storage.save
    worker = local()

    def timed_save(*args, **kwargs):
        start = time.perf_counter_ns()
        result = save(*args, **kwargs)
        worker.stats["storage_ns"] += time.perf_counter_ns() - start
        worker.stats["files"] += 1
        return result

    monkeypatch.setattr(storage, "save", timed_save)

    def measure(owner, collection, batch, *, pause=False, blocked=False):
        db = connections["default"]
        stats = worker.stats = dict(statements=0, chunk_reads=0, chunk_sql_ns=0, files=0, storage_ns=0)
        commit = db.commit

        def observe(execute, sql, params, many, context):
            stats["statements"] += 1
            if _is_chunk_read(sql):
                stats["chunk_reads"] += 1
                start = time.perf_counter_ns()
                result = execute(sql, params, many, context)
                stats["chunk_sql_ns"] += time.perf_counter_ns() - start
                return result
            if sql != "SELECT pg_advisory_xact_lock(%s, %s)":
                return execute(sql, params, many, context)
            start = time.perf_counter_ns()
            result = execute(sql, params, many, context)
            locked = time.perf_counter_ns()
            stats["lock_wait_ns"] = locked - start
            if blocked:
                stats["wait_after_probe_ns"] = locked - resumed_at
            if pause:
                acquired.set()
                assert resume.wait(2 * WAIT)
            stats["start_ns"] = time.perf_counter_ns() if pause else locked
            if pause:
                stats["probe_ns"] = stats["start_ns"] - locked
            return result

        def finish():
            commit()
            stats["hold_ns"] = time.perf_counter_ns() - stats.pop("start_ns")

        with db.execute_wrapper(observe), patch.object(db, "commit", finish):
            started = time.perf_counter_ns()
            _batch(owner, collection, batch)
            stats["batch_ns"] = time.perf_counter_ns() - started - stats.get("probe_ns", 0)
        assert stats["hold_ns"] >= stats["storage_ns"] > 0
        assert stats["files"] == len(batch)
        assert stats["chunk_reads"] == (1 if batched else len(batch))
        return stats

    first_ready, second_ready = Queue(), Queue()
    with ThreadPoolExecutor(max_workers=2) as pool:
        first = pool.submit(_write, lambda: measure(importer, destination, items, pause=True), first_ready)
        try:
            first_pid = first_ready.get(timeout=WAIT)
            assert acquired.wait(WAIT)
            second = pool.submit(_write, lambda: measure(editor, calendar, [edit], blocked=True), second_ready)
            second_pid = second_ready.get(timeout=WAIT)
            assert _wait_for_second_writer(first_pid, second_pid, second)
        finally:
            resumed_at = time.perf_counter_ns()
            resume.set()
        imported = first.result(timeout=WAIT)
        contended = second.result(timeout=WAIT)

    standalone = measure(editor, calendar, [solo])
    assert standalone["statements"] == contended["statements"]
    assert calendar.items.get(uid=event.uid).etag == solo.content.uid
    assert destination.chunks.count() == 20
    for collection, expected in ((calendar, b"edit"), (destination, b"import")):
        with collection.chunks.get(uid=shared_uid).chunkFile.open("rb") as stored:
            assert stored.read() == expected

    # Import hold and batch exclude the probe. For the blocked save, also report
    # the part of the wait after both writers were ready.
    with capsys.disabled():
        print("batched", batched, "batch import", imported, "blocked save", contended, "solo save", standalone)


def test_failed_item_does_not_supply_chunks_to_later_items(user_factory, settings, tmp_path):
    settings.MEDIA_ROOT = str(tmp_path)
    owner = user_factory("chunk-savepoint")
    collection = _add_collection(owner)
    chunk = _uid("chunk")
    first, second = [_item(_uid("item"), _uid("rev")) for _ in range(2)]
    first.content.chunks = [(chunk, b"rolled back"), (_uid("chunk"), None)]
    second.content.chunks = [(chunk, None)]
    with pytest.raises(ValidationError) as exc:
        _batch(owner, collection, [first, second])
    assert [(error.field, error.code) for error in exc.value.errors] == [
        (first.uid, "chunk_no_content"),
        (second.uid, "chunk_no_content"),
    ]
    assert not collection.chunks.exists()


def test_batch_does_not_query_invalid_chunk_uid_on_replay(user_factory):
    owner = user_factory("chunk-replay")
    collection = _add_collection(owner)
    chunk = _uid("chunk")
    models.CollectionItemChunk.objects.create(collection=collection, uid=chunk, chunkFile="existing")
    valid = _item(_uid("item"), _uid("rev"))
    valid.content.chunks = [(chunk, None)]
    replay = _item(collection.uid, collection.etag)
    # PostgreSQL rejects NUL in a text parameter. Replay must skip this content.
    replay.content.chunks = [("invalid\x00", None)]
    _batch(owner, collection, [valid, replay])
    assert collection.items.get(uid=valid.uid).etag == valid.content.uid
