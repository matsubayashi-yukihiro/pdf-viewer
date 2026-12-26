"""Document management uses a private fixture, never the user's library."""

import json
import sqlite3

import pytest
from fastapi.testclient import TestClient

from folio import llm
from folio import storage as st
from folio.app import app

BASE = "/api/library"
HEAD = {"X-Folio": "1"}


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setattr(st, "HOME", tmp_path)
    monkeypatch.setenv("FOLIO_PROVIDER", "http")
    monkeypatch.setenv("FOLIO_BASE_URL", "http://127.0.0.1:18858/v1")
    monkeypatch.setenv("FOLIO_MODEL", "library-fixture")
    monkeypatch.setenv("FOLIO_VISION", "1")
    with TestClient(app, headers=HEAD) as c:
        yield c


def post(client, route, **data):
    response = client.post(BASE + route, json=data)
    assert response.is_success, response.text
    return response.json()


def listing(client, **params):
    response = client.get(BASE + "/files", params=params)
    assert response.is_success, response.text
    return response.json()


def scope(client, **filter):
    return dict(version=listing(client)["version"], **filter)


def upload(client, name, text, **data):
    result = client.post("/api/import", files={"file": (name, text.encode())}, data=data)
    assert result.is_success, result.text
    return result.json()


def question(client, task="review", **filter):
    return dict(
        q="資料を分析して",
        task=task,
        selection=scope(client, **filter),
        connection={"mode": "live", **client.get(BASE).json()["config"]},
    )


def turns(client, target):
    return client.get(BASE + "/threads/" + target["thread"]).json()


def indexed(count, pages=1):
    with st.db(True) as con:
        con.executemany(
            "INSERT INTO documents(id,name,total,opened) VALUES(?,?,?,?)",
            [(str(n).zfill(6), f"Paper_{n:06}.pdf", pages, n) for n in range(count)],
        )
        con.executemany(
            "INSERT INTO pages(doc,p,text,links) VALUES(?,?,?,?)",
            [
                (str(n).zfill(6), p, f"Evidence {n}.{p}", "[]")
                for n in range(count)
                for p in range(1, pages + 1)
            ],
        )


def test_old_library_migration(tmp_path, monkeypatch):
    monkeypatch.setattr(st, "HOME", tmp_path)
    con = sqlite3.connect(tmp_path / "library.sqlite")
    con.execute("""CREATE TABLE documents(id TEXT PRIMARY KEY,name TEXT,total INTEGER,opened REAL,
                  project TEXT DEFAULT '',view TEXT DEFAULT '{}')""")
    con.execute("""INSERT INTO documents VALUES('old','old',1,1,'Project A','{"thread":"t"}')""")
    con.commit()
    con.close()
    st.init()
    st.init()
    with st.db() as con:
        migrated = st.document(con, "old")
        assert migrated["folder"] is None and migrated["format"] == "pdf"
        assert migrated["view"]["thread"] == "t" and migrated["project"] == "Project A"


def test_catalog_with_ten_thousand_files(client):
    indexed(10000)
    summary = client.get(BASE).json()
    assert summary["count"] == 10000 and len(summary["docs"]) == 50
    assert listing(client, offset=9999, sort="name")["docs"][0]["name"] == "Paper_009999.pdf"
    assert listing(client, q="pAper _0099", format="pdf")["count"] == 100
    assert listing(client, q="%")["count"] == 0
    assert client.get(BASE + "/files?limit=101").status_code == 422
    looked = client.post(BASE + "/lookup", json=["000011", "000000"]).json()
    assert {d["name"] for d in looked} == {"Paper_000011.pdf", "Paper_000000.pdf"}
    folder = post(client, "/folders", name="まとめ")["id"]
    selection = scope(client, q="_0099")
    assert post(client, "/move", selection=selection, destination=folder)["count"] == 100
    assert listing(client, folder=folder)["count"] == 100
    assert (
        client.post(BASE + "/move", json=dict(selection=selection, destination=None)).status_code
        == 409
    )


def test_folders_and_import_preserve_location_threads_and_identity(client):
    top = post(client, "/folders", name="研究")["id"]
    for name in ["研究", "..", "A/B", "ABC\\DEF", "   "]:
        assert client.post(BASE + "/folders", json={"name": name}).status_code in (409, 422)
    a = upload(client, "a.md", "# A", folder=top, directory="原著/摩擦")
    b = upload(client, "b.md", "# B")
    assert listing(client, folder=top)["docs"][0]["id"] == a["id"]
    assert listing(client, folder="")["docs"][0]["id"] == b["id"]
    assert upload(client, "a2.md", "# A", directory="ignored")["folder"] == a["folder"]
    assert len(client.get(BASE).json()["folders"]) == 3
    assert client.delete(BASE + "/folders/" + top).status_code == 409
    assert client.put(BASE + "/folders/" + top, json={"name": "実験"}).is_success
    assert "実験/原著/摩擦" in [r["path"] for r in client.get(BASE).json()["folders"]]
    base = "/api/docs/" + a["id"]
    assert client.post(base + "/ask", json={"q": "hello", "origin": {"type": "doc"}}).is_success
    prev = client.get(base).json()
    assert (
        client.post(
            BASE + "/move",
            json={"selection": scope(client, ids=[b["id"]], folder=top), "destination": None},
        ).status_code
        == 409
    )
    post(client, "/move", selection=scope(client, ids=[a["id"]]), destination=None)
    after = client.get(base).json()
    assert after["document"]["folder"] is None
    assert prev["threads"] == after["threads"] and len(after["threads"]) == 1
    assert client.delete(BASE + "/folders/" + a["folder"]).is_success


def test_validated_proposal_is_atomic_and_bound_to_saved_sources(client, monkeypatch):
    indexed(54, 2)
    calls = []

    def infer(plan):
        if not plan["sources"]:
            return "organize", "fixture"
        assert all(s["p"] == 1 for s in plan["sources"])
        numbers = [s["file"]["番号"] for s in plan["sources"]]
        calls.append(numbers)
        return st.encode({"groups": [{"path": "実験/測定", "files": numbers}]}), "fixture"

    monkeypatch.setattr(llm, "infer", infer)
    req = question(client, "auto")
    target = post(client, "/ask", **req)
    assert [len(batch) for batch in calls] == [40, 14]
    assert client.get(BASE).json()["folders"] == []
    assert turns(client, target)[0]["trace"]["moves"] == 54
    url = "/turns/" + target["answer"]
    assert len(client.get(BASE + url + "/files?offset=50").json()) == 4
    # A conflict in the very last row rolls back all other updates and new folders.
    with st.db(True) as con:
        con.execute("UPDATE documents SET name='renamed.pdf' WHERE id='000053'")
    assert client.post(BASE + url + "/apply").status_code == 409
    assert listing(client, folder="")["count"] == 54
    assert client.get(BASE).json()["folders"] == []
    latest = post(client, "/ask", **question(client, "organize"))
    path = "/turns/" + latest["answer"] + "/apply"
    assert post(client, path)["count"] == 54
    assert client.post(BASE + path).status_code == 409
    assert turns(client, latest)[0]["applied"]
    assert listing(client, folder="")["count"] == 0


@pytest.mark.parametrize(
    "path,ids", [("../outside", [1]), ("A", [1, 1]), ("A", [2]), ("C:/tmp", [1])]
)
def test_model_cannot_move_unselected_or_invent_paths(client, monkeypatch, path, ids):
    indexed(2)
    monkeypatch.setattr(
        llm,
        "infer",
        lambda plan: (st.encode({"groups": [{"path": path, "files": ids}]}), "fixture"),
    )
    response = client.post(BASE + "/ask", json=question(client, "organize", ids=["000000"]))
    assert response.status_code == 502
    assert client.get(BASE + "/threads").json() == []
    assert client.get(BASE).json()["folders"] == []


def test_review_batches_all_filtered_pages_history_and_stream(client, monkeypatch):
    indexed(67, 3)
    monkeypatch.setenv("FOLIO_CONTEXT_CHARS", "4400")
    calls = []

    def infer(plan, tools=None, emit=None):
        calls.append(plan)
        if plan["sources"]:
            payload = llm.payload(plan)["messages"][-1]["content"]
            assert "文書" in payload and "Evidence" in payload
            return "根拠", "fixture"
        assert all(s == "根拠" for s in plan["summaries"])
        if emit:
            emit("delta", "統合済み")
        return "統合済み", "fixture"

    monkeypatch.setattr(llm, "infer", infer)
    req = question(client, q="paper")
    result = client.post(BASE + "/ask", headers={"Accept": "application/x-ndjson"}, json=req)
    events = [json.loads(line) for line in result.iter_lines()]
    assert events[-1]["type"] == "done" and events[-2]["type"] == "delta"
    target = events[-1]["target"]
    seen = [(s["doc"], s["p"]) for c in calls for s in c["sources"]]
    assert seen == [(str(n).zfill(6), p) for n in range(67) for p in range(1, 4)]
    assert turns(client, target)[0]["trace"]["batches"] == len(calls) - 1 > 1
    assert all(llm.GRAPH_STYLE not in llm.instructions(c) for c in calls[:-1])
    assert llm.GRAPH_STYLE in llm.instructions(calls[-1])
    follow = {**req, "thread": target["thread"], "parent": target["answer"]}
    same = post(client, "/ask", **follow)
    assert len(calls[-1]["history"]) == 2
    assert client.post(BASE + "/ask", json=follow).status_code == 409
    calls.clear()
    narrow = {
        **question(client, ids=["000002"]),
        "thread": same["thread"],
        "parent": same["answer"],
    }
    post(client, "/ask", **narrow)
    assert not calls[0]["history"]
    assert llm.GRAPH_STYLE in llm.instructions(calls[0])
    assert {s["doc"] for s in calls[0]["sources"]} == {"000002"}


def test_branches_stop_at_selected_message_and_respect_file_scope(client, monkeypatch):
    indexed(2)
    seen = []

    def infer(plan, emit=None):
        seen.append([m["text"] for m in plan["history"]])
        return "reply to " + plan["q"], "fixture"

    monkeypatch.setattr(llm, "infer", infer)
    req = question(client)

    def send(q, **extra):
        return post(client, "/ask", **{**req, "q": q, **extra})

    main = send("first")
    later = send("second", thread=main["thread"], parent=main["answer"])
    branch = send("branch", fork="answer", parent=main["answer"], fork_number=2)
    assert seen[-1] == ["first", "reply to first"]
    assert branch["thread"] != main["thread"]
    send("more", thread=branch["thread"], parent=branch["answer"])
    assert seen[-1] == ["first", "reply to first", "branch", "reply to branch"]
    child = send("child", fork="question", parent=branch["answer"], fork_number=3)
    assert seen[-1] == ["first", "reply to first", "branch"]
    assert [t["question"] for t in turns(client, child)] == ["first", "branch", "child"]
    assert turns(client, child)[1]["answer"] is None
    assert [t["question"] for t in turns(client, main)] == ["first", "second"]
    assert [t["question"] for t in turns(client, branch)] == ["first", "branch", "more"]
    send("next", thread=main["thread"], parent=later["answer"])
    assert seen[-1] == ["first", "reply to first", "second", "reply to second"]
    narrow = send(
        "narrow", fork="answer", parent=child["answer"], selection=scope(client, ids=["000001"])
    )
    assert not seen[-1]
    early = send("earlier draft", fork="answer", parent=main["answer"], fork_number=1)
    [group] = client.get(BASE + "/threads").json()
    assert [tab["number"] for tab in group["tabs"]] == list(range(5))
    assert [tab["id"] for tab in group["tabs"]] == [
        target["thread"] for target in (main, early, branch, child, narrow)
    ]
    invalid = {**req, "fork": "answer", "thread": main["thread"], "parent": main["answer"]}
    assert client.post(BASE + "/ask", json=invalid).status_code == 422


@pytest.mark.parametrize("task,ext", [("markdown", ".md"), ("html", ".html")])
def test_textbook_is_a_real_document_and_scoped(client, monkeypatch, task, ext):
    original = upload(client, "article.md", "# Article\n\nanalysis", directory="論文")
    upload(client, "secret.md", "# PRIVATE")

    def infer(plan, emit=None):
        payload = llm.payload(plan)["messages"][-1]["content"]
        assert "PRIVATE" not in payload and "article.md" in payload and "Article" in payload
        if task == "markdown":
            return "```markdown\n# Tutorial\n\nExercise\n```", "fixture"
        return (
            '<h1 onclick="bad()">Tutorial</h1><script>alert(1)</script><img src="https://bad"><p>Exercise</p>',
            "fixture",
        )

    monkeypatch.setattr(llm, "infer", infer)
    req = question(client, task, folder=original["folder"])
    target = post(client, "/ask", **req)
    new = turns(client, target)[0]["created"]
    assert new["folder"] == original["folder"] and new["name"].endswith(ext)
    assert original["id"] != new["id"] and new["total"] >= 1
    saved = client.get("/api/docs/" + new["id"] + "/download").text
    assert "Tutorial" in saved and "Exercise" in saved
    assert "bad" not in saved and "script" not in saved and "```" not in saved
    assert client.get("/api/docs/" + original["id"]).json()["threads"] == []
    assert listing(client, folder=original["folder"])["count"] == 2
    assert client.post(BASE + "/ask", json=req).status_code == 409


def test_reject_config_drift_and_mock_stays_local(client, monkeypatch):
    indexed(1)
    monkeypatch.setattr(
        llm, "infer", lambda *_args, **_kwargs: pytest.fail("unexpected model call")
    )
    req = question(client)
    req["connection"]["url"] = "https://example.invalid"
    assert client.post(BASE + "/ask", json=req).status_code == 409
    req.pop("connection")
    target = post(client, "/ask", **req)
    assert "模擬回答" in turns(client, target)[0]["answer"]
    assert client.post(BASE + "/ask", json={**req, "task": "html"}).status_code == 422
    assert listing(client)["count"] == 1


def test_codex_search_708_documents_never_batches(client, monkeypatch):
    from folio import library_chat

    indexed(708)
    with st.db(True) as con:
        con.execute("UPDATE pages SET text='熱伝導率の検算' WHERE doc='000705'")
        con.execute("UPDATE pages SET text='old' WHERE doc='000704'")
    monkeypatch.setenv("FOLIO_PROVIDER", "codex")
    monkeypatch.setenv("FOLIO_CODEX_BIN", "/bin/false")
    monkeypatch.setenv("FOLIO_EFFORT", "medium")
    monkeypatch.setattr(library_chat, "sources", lambda *_: pytest.fail("unexpected batch read"))
    calls = []

    def infer(plan, tools=None, emit=None):
        calls.append(plan["q"])
        assert not plan["sources"] and "Evidence" not in str(llm.payload(plan))
        if tools is None:
            assert llm.GRAPH_STYLE not in llm.instructions(plan)
            return "review", "fixture"  # Even an old classifier cannot initiate bulk review.
        assert "708文書" in tools.instructions
        assert llm.GRAPH_STYLE in llm.instructions(plan)
        assert 'loc="outside upper center"' in tools.instructions
        names = tools.call("search_files", {"query": "00705", "offset": 0})
        assert names["success"] and "熱伝導率" not in str(names)
        args = {"file": 0, "query": "熱伝導率 検算", "offset": 0}
        data = tools.call("search_content", args)
        hit, = json.loads(data["contentItems"][0]["text"])["hits"]
        assert hit["name"] == "Paper_000705.pdf" and hit["p"] == 1
        assert hit["snippet"] == "熱伝導率の検算"
        return "Paper_000705.pdf", "fixture"

    monkeypatch.setattr(llm, "infer", infer)
    req = question(client, "auto")
    req["q"] = "熱伝導率のノートを探して。全件を読まないで"
    result = post(client, "/ask", **req)
    trace = turns(client, result)[0]["trace"]
    assert len(calls) == 2
    assert trace["task"] == "search" and trace["batches"] == 0 and trace["count"] == 708
    assert len(trace["searches"]) == 2 and trace["reads"] == []
    assert trace["matches"][0]["name"] == "Paper_000705.pdf"
    files = client.get(BASE + "/turns/" + result["answer"] + "/files").json()
    assert files[0]["hit"] and files[0]["file"] == 706 and len(files) == 50


def test_library_tools_only_expose_selection(client):
    from folio.library_tools import LibraryTools

    note = upload(client, "選択.md", "# Note\n\nThermal diffusion CHECK")
    other = upload(client, "秘密.md", "# Note\n\nThermal diffusion PRIVATE")
    st.index(note["id"])
    st.index(other["id"])
    trace = dict(pages=1, images=0)
    tools = LibraryTools([{**note, "path": "ノート"}], False, trace)
    read = dict(file=1, start=1, end=1, image=False, layout=False)
    assert not tools.call("read_pages", read)["success"]
    for name, args in [
        ("search_files", dict(query="秘密", offset=0)),
        ("search_content", dict(query="PRIVATE", offset=0, file=0)),
        ("search_content", dict(query='" OR *', offset=0, file=0)),
    ]:
        result = tools.call(name, args)
        assert result["success"] and not json.loads(result["contentItems"][0]["text"])["hits"]
    assert not tools.call("read_pages", read)["success"]
    content = dict(file=0, query="THERMAL", offset=0)
    hits = tools.call("search_content", content)
    assert hits["success"] and "CHECK" in str(hits) and "PRIVATE" not in str(hits)
    for change in ({"file": True}, {"file": 2}, {"file": -1}, {"path": "/outside"},
                   {"doc": other["id"]}, {"image": True}):
        assert not tools.call("read_pages", {**read, **change})["success"]
    assert not tools.call("search_content", {**content, "file": 2})["success"]
    assert tools.call("read_pages", read)["success"]
    assert tools.call("read_source", dict(file=1, offset=0, query=""))["success"]
    assert trace["reads"][0]["pages"] == [1] and trace["reads"][1]["source"]


def test_library_search_paging_and_index_updates(client):
    from folio.library_tools import LibraryTools

    indexed(33)
    with st.db() as con:
        files = [{**r, "path":"研究"} for r in con.execute("SELECT * FROM documents ORDER BY id")]
    tools = LibraryTools(files, False, dict(pages=33, images=0))

    def query(name, offset, **args):
        result = tools.call(name, dict(offset=offset, **args))
        assert result["success"]
        return json.loads(result["contentItems"][0]["text"])

    assert query("search_files", 0, query="研究")["next"] == 25
    assert len(query("search_files", 25, query="")["hits"]) == 8
    assert query("search_content", 0, file=0, query="Evidence")["next"] == 12
    assert len(query("search_content", 24, file=0, query="Evidence")["hits"]) == 9
    with st.db(True) as con:
        con.execute("DELETE FROM pages WHERE doc='000000'")
    assert query("search_content", 0, file=1, query="Evidence")["未索引ページ数"] == 1
    assert not query("search_content", 0, file=1, query="Evidence")["hits"]
