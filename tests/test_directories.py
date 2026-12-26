"""Exercise directory imports with independent, temporary source and library trees."""

import os
import threading
import time

import pytest
from fastapi.testclient import TestClient

from folio import directories
from folio import storage as st
from folio.app import app

BASE = "/api/library"
URL = BASE + "/directories"
HEAD = {"X-Folio": "1"}


@pytest.fixture
def source(tmp_path, monkeypatch):
    monkeypatch.setattr(st, "HOME", tmp_path / "storage")
    monkeypatch.setenv("FOLIO_PROVIDER", "http")
    root = tmp_path / "手元の docs"
    root.mkdir()
    return root


@pytest.fixture
def client(source):
    with TestClient(app, headers=HEAD) as c:
        yield c


def register(client, source, mode="manual", **kwargs):
    response = client.post(URL, json=dict(path=str(source), mode=mode, **kwargs))
    assert response.status_code == 202, response.text
    return response.json()


def finished(client, key, after=0):
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline:
        states = client.get(URL).json()["tasks"]
        task = next(t for t in states if t["id"] == key)
        if task["state"] == "idle" and (task["checked"] or 0) > after:
            return task
        time.sleep(0.03)
    pytest.fail(f"Job did not finish: {states}")


def sync(client, task):
    assert client.post(URL + "/" + task["id"] + "/sync").status_code == 202
    return finished(client, task["id"])["result"]


def docs(client, folder="all"):
    response = client.get(BASE + "/files", params={"folder": folder})
    assert response.is_success, response.text
    return response.json()["docs"]


def test_path_import_is_local_recursive_and_one_time(client, source, tmp_path):
    sub = source / "下位"
    sub.mkdir()
    (sub / "1.MD").write_text("# Example")
    (source / "2.markdown").write_text("# Example")
    (source / "bad.pdf").write_bytes(b"not a pdf")
    (source / "ignore.txt").write_text("# Not a document")
    (source / ".private.md").write_text("# Hidden")
    (source / ".hidden").mkdir()
    (source / ".hidden" / "x.md").write_text("# Hidden")
    (source / "cycle").symlink_to(source)
    secret = tmp_path / "secret.md"
    secret.write_text("# Outside")
    (source / "link.md").symlink_to(secret)
    os.mkfifo(source / "pipe.pdf")
    top = client.post(BASE + "/folders", json={"name": "研究"}).json()["id"]
    task = register(client, source, mode="once", destination=top)
    result = finished(client, task["id"])["result"]
    assert result["done"] == result["total"] == 3
    assert result["added"] == result["reused"] == result["failed"] == 1
    assert "bad.pdf" in result["errors"][0]
    assert len(docs(client, top)) == len(docs(client)) == 1
    assert not client.post(URL + "/" + task["id"] + "/sync").is_success
    with st.db() as con:
        assert not con.execute("SELECT 1 FROM sync_sources").fetchall()
        assert not con.execute("SELECT 1 FROM sync_files").fetchall()
    assert str(source) not in client.get(BASE).text
    assert (sub / "1.MD").read_text() == "# Example" and secret.read_text() == "# Outside"


def test_changed_deleted_and_restored_files_keep_history(client, source):
    sub = source / "sub"
    sub.mkdir()
    note = sub / "memo.md"
    note.write_text("# First")
    task = register(client, source)
    assert finished(client, task["id"])["result"]["added"] == 1
    root = task["folder"]
    assert [f["path"] for f in client.get(BASE).json()["folders"]] == [
        source.name,
        source.name + "/sub",
    ]
    first = docs(client, root)[0]
    base = "/api/docs/" + first["id"]
    assert client.post(base + "/ask", json={"q": "hello", "origin": {"type": "doc"}}).is_success
    original = client.get(base).json()
    opened = original["document"]["opened"]
    version = client.get(BASE).json()["version"]
    assert sync(client, task)["unchanged"] == 1
    assert client.get(BASE).json()["version"] == version
    assert client.get(base).json()["document"]["opened"] == opened
    note.write_bytes(b"\0")
    assert sync(client, task)["failed"] == 1
    assert docs(client) == [first] and not docs(client, "archive")
    note.write_text("# Other")
    assert sync(client, task)["updated"] == 1
    latest = docs(client, root)[0]
    assert latest["id"] != first["id"]
    archived = docs(client, "archive")
    assert archived[0]["id"] == first["id"] and archived[0]["location"].endswith("sub/memo.md")
    assert client.get(base).json()["threads"] == original["threads"]
    assert client.get(base + "/download").text == "# First"
    assert not docs(client, "") and docs(client) == [latest]
    summary = client.get(BASE).json()
    assert summary["count"] == summary["archive"] == 1
    assert (
        client.post(
            BASE + "/move",
            json={
                "selection": {"ids": [first["id"]], "version": summary["version"]},
                "destination": None,
            },
        ).status_code
        == 409
    )
    note.unlink()
    assert sync(client, task)["removed"] == 1
    assert not docs(client) and len(docs(client, "archive")) == 2
    note.write_text("# First")
    assert sync(client, task)["added"] == 1
    assert docs(client, root) == [first]
    assert client.get(base).json()["threads"] == original["threads"]
    result = client.post(
        BASE + "/move",
        json={
            "selection": {"folder": "archive", "version": client.get(BASE).json()["version"]},
            "destination": None,
        },
    )
    assert result.is_success and docs(client, "")[0]["id"] == latest["id"]
    assert not docs(client, "archive")
    assert note.read_text() == "# First"


def test_moves_duplicates_and_manual_organization(client, source):
    existing = client.post("/api/import", files={"file": ("manual.md", b"# Common")}).json()
    (source / "a.md").write_text("# Common")
    (source / "b.md").write_text("# More")
    task = register(client, source)
    report = finished(client, task["id"])["result"]
    assert report["reused"] == report["added"] == 1
    root = task["folder"]
    b = docs(client, root)[0]
    nested = source / "new"
    nested.mkdir()
    (source / "b.md").rename(nested / "renamed.md")
    (source / "a.md").unlink()
    assert sync(client, task)["failed"] == 0
    renamed = docs(client, root)[0]
    assert (
        renamed["id"] == b["id"] and renamed["name"] == "renamed.md" and renamed["folder"] != root
    )
    assert docs(client, "")[0]["id"] == existing["id"]
    assert not docs(client, "archive")
    (source / "duplicate.md").write_text("# More")
    sync(client, task)
    (nested / "renamed.md").unlink()
    sync(client, task)
    assert docs(client, root)[0]["folder"] == root
    assert client.post(
        BASE + "/move",
        json={
            "selection": {"folder": root, "version": client.get(BASE).json()["version"]},
            "destination": None,
        },
    ).is_success
    (source / "duplicate.md").write_text("# Updated")
    assert sync(client, task)["updated"] == 1
    assert len(docs(client, "")) == 2
    assert not docs(client, "archive")
    assert len(docs(client, root)) == 1


def test_registration_survives_restart_and_auto_sync_can_be_disabled(source):
    note = source / "a.md"
    note.write_text("One")
    with TestClient(app, headers=HEAD) as c:
        task = register(c, source, "auto")
        key = task["id"]
        previous = finished(c, key)
        assert c.post(URL, json={"path": str(source / ".." / source.name)}).status_code == 409
        assert c.put(BASE + "/folders/" + task["folder"], json={"name": "Local"}).is_success
    note.write_text("Two")
    with TestClient(app, headers=HEAD) as c:
        assert finished(c, key, previous["checked"])["result"]["updated"] == 1
        assert len(docs(c, task["folder"])) == 1
        assert c.put(URL + "/" + key, json={"automatic": False}).is_success
    note.write_text("Three")
    with TestClient(app, headers=HEAD) as c:
        assert finished(c, key)["mode"] == "manual"
        assert sync(c, task)["updated"] == 1
        source.rename(source.with_name("offline"))
        assert sync(c, task)["failed"] == 1
        assert len(docs(c)) == 1 and len(docs(c, "archive")) == 2
        source.symlink_to(source.with_name("offline"))
        assert sync(c, task)["failed"] == 1
        assert c.delete(URL + "/" + key).is_success
        assert c.get(URL).json()["tasks"] == []
        assert len(docs(c)) == 1 and len(docs(c, "archive")) == 2


def test_automatic_interval_and_cancel(source, monkeypatch):
    started, resume = threading.Event(), threading.Event()
    original = st.import_document

    def delayed(*args, **kwargs):
        started.set()
        assert resume.wait(10)
        return original(*args, **kwargs)

    monkeypatch.setattr(directories, "INTERVAL", 0.35)
    monkeypatch.setattr(st, "import_document", delayed)
    with TestClient(app, headers=HEAD) as c:
        task = register(c, source, "auto")
        key = task["id"]
        previous = finished(c, key)
        assert c.delete(BASE + "/folders/" + task["folder"]).status_code == 409
        (source / "a.md").write_text("One")
        (source / "b.md").write_text("Two")
        try:
            assert started.wait(5)
            assert c.post(URL + "/" + key + "/sync").status_code == 409
            assert c.put(URL + "/" + key, json={"automatic": False}).is_success
            assert c.post(URL + "/" + key + "/cancel").is_success
        finally:
            resume.set()
        result = finished(c, key, previous["checked"])["result"]
        assert result["cancelled"] and result["done"] == 1
        assert sync(c, task)["added"] == 1


def test_invalid_paths_origin_and_custom_storage_exclusion(client, source, tmp_path):
    note = source / "a.md"
    note.write_text("# Test")
    for path in ["relative", " ", "\0", note, source / "missing", st.HOME]:
        assert client.post(URL, json={"path": str(path)}).status_code == 422
    assert (
        client.post(URL, json={"path": str(source)}, headers={"Origin": "http://other"}).status_code
        == 403
    )
    (st.HOME / "private.md").write_text("# Inside library")
    task = register(client, tmp_path)
    result = finished(client, task["id"])["result"]
    assert result["added"] == result["total"] == 1
    assert sync(client, task)["total"] == 1


def test_switch_once_to_sync_uses_same_destination(client, source):
    sub = source / "例"
    sub.mkdir()
    note = sub / "v.md"
    note.write_text("# First")
    once = register(client, source, "once")
    assert finished(client, once["id"])["result"]["added"] == 1
    task = register(client, source)
    assert task["folder"] == once["folder"]
    assert finished(client, task["id"])["result"]["reused"] == 1
    assert len(client.get(URL).json()["tasks"]) == 1
    old = docs(client)[0]
    timestamp = note.stat().st_mtime_ns
    note.write_text("# Other")
    os.utime(note, ns=(timestamp, timestamp))
    assert sync(client, task)["updated"] == 1
    assert len(docs(client)) == 1 and docs(client)[0]["id"] != old["id"]
    assert docs(client, "archive")[0]["id"] == old["id"]


def test_failed_subtree_scan_does_not_archive_documents(client, source, monkeypatch):
    sub = source / "more"
    sub.mkdir()
    (sub / "private.md").write_text("# Still here")
    task = register(client, source)
    assert finished(client, task["id"])["result"]["added"] == 1
    first = docs(client)

    def unreadable(*args, **kwargs):
        kwargs["onerror"](PermissionError(13, "unreadable", "more"))
        return iter(())

    monkeypatch.setattr(os, "fwalk", unreadable)
    assert sync(client, task)["failed"] == 1
    assert docs(client) == first and not docs(client, "archive")


def test_markdown_pagination_retries_locally_and_preserves_source(client, source, monkeypatch):
    note = source / "table.md"
    note.write_text("# Table\n\n| A | B |\n|---|---|\n| 1 | 2 |\n")

    def cannot_paginate(*args):
        raise st.markup.PaginationError

    monkeypatch.setattr(st.markup, "render_markdown", cannot_paginate)
    task = register(client, source)
    assert finished(client, task["id"])["result"]["added"] == 1
    saved = docs(client)[0]
    assert saved["format"] == "markdown" and saved["total"] == 1
    assert client.get("/api/docs/" + saved["id"] + "/download").content == note.read_bytes()
