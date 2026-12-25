import base64
import json
import shutil
from pathlib import Path

import pymupdf as pdf
import pytest
from fastapi.testclient import TestClient
from fixtures import make

from folio import codex, llm
from folio import storage as st
from folio.app import app

HEAD = {"X-Folio": "1"}
PAGE = {"type": "page", "p": 1}


@pytest.fixture(scope="session")
def examples(tmp_path_factory):
    folder = tmp_path_factory.mktemp("pdfs")
    make(folder)
    return folder


@pytest.fixture
def client(tmp_path, monkeypatch, examples):
    for example in examples.glob("*.pdf"):
        shutil.copyfile(example, tmp_path / example.name)
    monkeypatch.setattr(st, "HOME", tmp_path / "library")
    monkeypatch.setenv("FOLIO_PROVIDER", "http")
    monkeypatch.setenv("FOLIO_BASE_URL", "http://127.0.0.1:18858/v1")
    monkeypatch.setenv("FOLIO_MODEL", "fixture")
    monkeypatch.setenv("FOLIO_VISION", "1")
    monkeypatch.delenv("FOLIO_API_KEY", raising=False)
    with TestClient(app, headers=HEAD) as c:
        yield c


def load(c, path):
    r = c.post("/api/import", files={"file": (path.name, path.read_bytes())})
    assert r.status_code == 200, r.text
    return "/api/docs/" + r.json()["id"]


def post(c, path, **body):
    r = c.post(path, json=body)
    assert r.status_code == 200, r.text
    return r.json()


def test_manual_isolation(client, tmp_path):
    c = client
    manual = load(c, st.ROOT / "assets/manual.pdf")
    origin = {"type": "rect", "p": 3, "boxes": [{"p": 3, "box": [42, 360, 530, 530]}]}
    q = "この二つの設定は何が違う？"
    plan = post(c, manual + "/preview", q=q, origin=origin)
    assert plan["sources"][0]["image"]
    assert 5 in [s["p"] for s in plan["sources"]]
    base = post(c, manual + "/ask", q=q, origin=origin)

    def fork(tab, parent):
        return post(c, manual + "/tabs/" + tab + "/fork/" + parent)["tab"]

    a = fork(base["tab"], base["answer"])
    b = fork(base["tab"], base["answer"])
    answer = post(c, manual + "/ask", tab=a, parent=base["answer"], q="電池持ちだけ A_ONLY")
    req = dict(tab=b, parent=base["answer"], q="応答速度だけ B_ONLY")
    preview = post(c, manual + "/preview", **req)
    assert [x["text"] for x in preview["history"]][0] == q
    assert len(preview["history"]) == 2
    assert "A_ONLY" not in str(llm.payload(preview))
    result = post(c, manual + "/ask", **req)
    assert c.post(manual + "/ask", json=req).status_code == 409
    follow = post(c, manual + "/preview", tab=b, parent=result["answer"], q="続き")
    assert len(follow["history"]) == 4
    assert "B_ONLY" in str(follow) and "A_ONLY" not in str(follow)
    thread = c.get(manual).json()["threads"][0]
    user = next(m["id"] for m in thread["messages"] if m["text"].endswith("A_ONLY"))
    explicit = post(c, manual + "/preview", tab=b, parent=result["answer"], q="続き", refs=[user])
    assert "A_ONLY" in str(llm.payload(explicit)) and len(explicit["history"]) == 4
    assert c.post(manual + "/tabs/" + b + "/fork/" + answer["answer"], json={}).status_code == 422
    post(c, manual + "/messages/" + answer["answer"] + "/save")
    post(
        c,
        manual + "/ask",
        origin={"type": "page", "p": 4},
        q="注意書きは？",
        refs=[answer["answer"]],
    )
    trace = c.get(manual).json()["threads"][0]["messages"][-1]["trace"]
    assert trace["refs"] == [answer["answer"]] and trace["history"] == []
    other = load(c, tmp_path / "slides.pdf")
    for extra in [
        {"origin": PAGE, "refs": [answer["answer"]]},
        {"tab": b, "parent": result["answer"]},
    ]:
        assert c.post(other + "/preview", json={"q": "other", **extra}).status_code == 404
    assert c.get(other).json()["threads"] == []


def test_projects(client, tmp_path):
    c = client
    a, b, d = [load(c, tmp_path / s) for s in ("scan.pdf", "slides.pdf", "paper.pdf")]
    for path in (a, b):
        assert c.put(path + "/project", json={"project": "A"}).is_success
    assert c.put(a + "/memory", json={"text": "foo"}).is_success

    def notes(path, omit=[]):
        return post(c, path + "/preview", q="hello", origin=PAGE, omit=omit)["memory"]

    mid = notes(b)[0]["id"]
    assert notes(a) == notes(b) and not notes(d) and not notes(b, [mid])
    post(c, b + "/ask", q="hello", origin=PAGE)
    read = c.get(b).json()
    version = read["threads"][0]["messages"][-1]["trace"]["versions"][mid]
    assert version == read["memory"][0]["version"]
    c.put(b + "/memory", json={"id": mid, "text": "edited"})
    assert notes(a)[0]["text"] == "edited"
    assert version != c.get(b).json()["memory"][0]["version"]
    c.put(d + "/project", json={"project": "D"})
    assert not notes(d)
    c.delete(a + "/memory/" + mid)
    assert not notes(b)


def test_clip_and_live_gate(client, tmp_path, monkeypatch):
    c = client
    path = load(c, tmp_path / "scan.pdf")
    args = dict(
        q="表を説明",
        origin={"type": "rect", "p": 1, "boxes": [{"p": 1, "box": [45, 400, 465, 520]}]},
        scope="selection",
        mode="live",
    )
    plan = post(c, path + "/preview", **args)
    assert not plan["sources"][0]["text"]
    sent = []

    class R:
        def raise_for_status(self):
            pass

        def json(self):
            return {"choices": [{"message": {"content": "$x=1$ [p.1]"}}]}

    def fake(url, **kw):
        sent.append((url, kw["json"]))
        return R()

    monkeypatch.setattr(llm.httpx, "post", fake)
    assert c.post(path + "/ask", json=args).status_code == 409
    assert (
        c.post(path + "/ask", json={**args, "confirm": plan["confirm"], "q": "変更"}).status_code
        == 409
    )
    assert not sent
    result = post(c, path + "/ask", **args, confirm=plan["confirm"])
    assert len(sent) == 1 and sent[0][0] == plan["destination"]
    image = next(
        part for part in sent[0][1]["messages"][-1]["content"] if part["type"] == "image_url"
    )
    pix = pdf.Pixmap(base64.b64decode(image["image_url"]["url"].split(",")[1]))
    assert pix.width / pix.height == pytest.approx(3.5, abs=0.03)
    assert result["answer"]
    rotated = load(c, tmp_path / "rotated.pdf")
    pix = pdf.Pixmap(c.get(rotated + "/image/1?box=121,364,259,534").content)
    assert pix.width > pix.height and pix.pixel(45, 45) == (255, 0, 0)


def test_page_scope_and_book(client, tmp_path):
    c = client
    path = load(c, tmp_path / "paper.pdf")
    o = {"type": "page", "p": 2}
    all_ = post(c, path + "/preview", q="前ページの式から導出して", origin=o)
    assert [s["p"] for s in all_["sources"]] == [2, 1] and all(s["image"] for s in all_["sources"])
    single = post(c, path + "/preview", q="前ページの式から導出して", origin=o, scope="page")
    assert [s["p"] for s in single["sources"]] == [2]
    book = load(c, tmp_path / "book.pdf")
    before = c.get(book).json()["progress"]["indexed"]
    assert before < 320
    assert c.get(book + "/file", headers={"range": "bytes=0-100"}).status_code == 206
    whole = post(c, book + "/preview", q="全文を確認して", origin={"type": "doc"})
    assert any("320" in s and "索引" in s for s in whole["notes"])
    assert 241 in [s["p"] for s in whole["sources"]]
    assert (
        c.post(
            book + "/ask",
            json={"q": "Q", "origin": PAGE},
            headers={"origin": "http://foreign.invalid"},
        ).status_code
        == 403
    )


def test_restart_and_duplicate(client, tmp_path):
    c = client
    name = tmp_path / "slides.pdf"
    doc = load(c, name)
    target = post(c, doc + "/ask", origin=PAGE, q="slide")
    view = {
        "position": {"page": 2, "rotation": 90, "x": 45, "y": 22, "scale": "1.25"},
        "thread": target["thread"],
    }
    c.put(doc + "/view", json=view)
    copy = tmp_path / "different.pdf"
    copy.write_bytes(name.read_bytes())
    assert load(c, copy) == doc
    assert load(c, copy.rename(tmp_path / "slides")) == doc
    assert c.get(doc).json()["document"]["format"] == "pdf"
    assert c.get(doc + "/file").content == name.read_bytes()
    with TestClient(app, headers=HEAD) as next_client:
        data = next_client.get(doc).json()
        assert data["document"]["view"] == view
        assert data["threads"][0]["tabs"][0]["tip"] == target["answer"]
        assert len(next_client.get("/api/library").json()["docs"]) == 1
    assert c.post("/api/import", files={"file": ("invalid.pdf", b"no")}).status_code == 422


def test_markdown_import_and_reopen(client, tmp_path):
    src = tmp_path / "実験.MD"
    src.write_text(
        "# 実験記録\n\n[Jump](#実験-結果)\n\n**試料** と `sample_id`\n\n"
        "| 項目 | Value |\n| --- | ---: |\n| 速度 | 42 |\n\n"
        "~~~python\nprint(42)\n~~~\n\n"
        + "Observation after one minute.\n\n" * 35
        + "### 実験 結果\n\nFinal measurement.\n",
        encoding="utf-8-sig",
    )
    path = load(client, src)
    doc = client.get(path).json()["document"]
    assert doc["format"] == "markdown" and doc["total"] >= 2
    assert (st.HOME / (doc["id"] + ".md")).read_bytes() == src.read_bytes()
    pages = client.get(path + "/file")
    assert pages.headers["content-type"] == "application/pdf"
    with st.PDF_LOCK, pdf.open(stream=pages.content, filetype="pdf") as file:
        assert file.get_toc() == [[1, "実験記録", 1], [2, "実験 結果", len(file)]]
        assert file[0].get_links()[0]["page"] == len(file) - 1
    preview = post(client, path + "/preview", q="速度は？", origin=PAGE)
    text = preview["sources"][0]["text"]
    assert all(word in text for word in ("試料", "sample_id", "速度", "print(42)"))
    assert not any(s in text for s in ("**", "~~~", "---", "#", "|"))
    assert "Final measurement" in preview["sources"][1]["text"]
    result = post(client, path + "/ask", q="速度は？", origin=PAGE)
    view = {"position": {"page": 2, "scale": "auto", "x": 40, "y": 100, "rotation": 0}}
    assert client.put(path + "/view", json=view).is_success
    alias = tmp_path / "copy.markdown"
    alias.write_bytes(src.read_bytes())
    assert load(client, alias) == path
    assert client.get(path + "/file").content == pages.content
    fresh = client.get(path).json()
    assert fresh["document"]["view"] == view
    assert fresh["threads"][0]["messages"][-1]["id"] == result["answer"]
    other = tmp_path / "copy.html"
    other.write_bytes(src.read_bytes())
    other_path = load(client, other)
    assert other_path != path and not client.get(other_path).json()["threads"]
    assert {d["format"] for d in client.get("/api/library").json()["docs"]} == {"html", "markdown"}


def test_html_static_pages(client, tmp_path):
    src = tmp_path / "資料.HTM"
    src.write_bytes(
        (
            '<!doctype html><meta charset="Shift_JIS"><title>PrivateTitle</title>'
            "<style>h2 { page-break-before: always }</style>"
            "<h1>試験手順</h1><p>Start &amp; stop</p>"
            '<script>document.write("SecretScript")</script>'
            '<a id="danger" href="javascript:alert(1)">External</a>'
            '<a href="#missing">Missing</a><a href="#end">Next</a>'
            '<img src="https://example.invalid/remote.png" alt="測定図">'
            '<img src="file:///nonexistent.png" alt="別紙">'
            '<h2 id="end">測定結果</h2><p>Pressure 123</p>'
            '<img src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwC'
            'AAAAC0lEQVR42mP8/x8AAwMCAO+a+qcAAAAASUVORK5CYII=" alt="">'
        ).encode("cp932")
    )
    path = load(client, src)
    doc = client.get(path).json()["document"]
    assert doc["format"] == "html" and doc["total"] == 2
    assert (st.HOME / (doc["id"] + ".html")).read_bytes() == src.read_bytes()
    res = client.get(path + "/file")
    assert res.headers["content-type"] == "application/pdf"
    with st.PDF_LOCK, pdf.open(stream=res.content, filetype="pdf") as file:
        assert file.get_toc() == [[1, "試験手順", 1], [2, "測定結果", 2]]
        links = file[0].get_links()
        assert len(links) == 1 and links[0]["page"] == 1
        assert links[0]["kind"] in (pdf.LINK_GOTO, pdf.LINK_NAMED)
        assert st.extract(file[0])[1] == [2]
        assert file[1].get_images()
    source = post(client, path + "/preview", q="要約", origin=PAGE, scope="page")["sources"][0]
    assert all(word in source["text"] for word in ("試験手順", "Start & stop", "測定図", "別紙"))
    assert not any(word in source["text"] for word in ("PrivateTitle", "SecretScript", "Pressure"))
    box = [0, 0, 595, 842]
    origin = {"type": "rect", "p": 2, "boxes": [{"p": 2, "box": box}]}
    crop = post(client, path + "/preview", q="値は？", origin=origin, scope="selection")
    assert crop["sources"][0]["image"] and "123" in crop["sources"][0]["text"]
    assert client.get(path + "/image/2?size=205").content.startswith(b"\x89PNG")


def test_html_print_math_and_svg(client, tmp_path):
    src = tmp_path / "research.html"
    src.write_text(
        """<!doctype html><html lang="ja"><style>
        @media print { nav { display:none } }
        @media screen { h1 { display:none } }
        </style><nav>ScreenOnly</nav><h1>電荷収支</h1>
        <math display="block"><semantics>
          <mfrac><mn>17</mn><mn>23</mn></mfrac>
          <annotation encoding="application/x-tex">RawFormula</annotation>
        </semantics></math>
        <math><mi>f</mi><mo stretchy="true">(</mo><mi>x</mi><mo stretchy="true">)</mo></math>
        <math><mi mathvariant="normal">ℯ</mi></math>
        <svg viewBox="0 0 160 50" width="160" height="50">
          <rect x="0" y="0" width="150" height="45" fill="#006b64"/>
          <text x="5" y="25">Voltage</text>
        </svg></html>"""
    )
    path = load(client, src)
    res = client.get(path + "/file")
    with st.PDF_LOCK, pdf.open(stream=res.content, filetype="pdf") as file:
        page = file[0]
        top, bottom = page.search_for("17")[0], page.search_for("23")[0]
        assert top.y1 < bottom.y0 and abs(top.x0 - bottom.x0) < 1
        # Latin Modern's CFF outlines can be unnamed Type 3 fonts in Chromium PDFs.
        # Check the actual glyphs, tight parentheses and a STIX-only fallback.
        assert "𝑓(𝑥)" in page.get_text().replace("\n", "")
        blocks = page.get_text("dict", flags=0)["blocks"]
        spans = [s for block in blocks for line in block["lines"] for s in line["spans"]]
        assert any("17" in s["text"] and "STIX" not in s["font"] for s in spans)
        assert any("ℯ" in s["text"] and "STIX" in s["font"] for s in spans)
        assert page.get_drawings() and page.search_for("Voltage")
    text = post(client, path + "/preview", q="説明", origin=PAGE)["sources"][0]["text"]
    assert "電荷収支" in text and "RawFormula" not in text and "ScreenOnly" not in text


def test_old_html_pages_and_index_are_rebuilt_once(tmp_path, monkeypatch, examples):
    monkeypatch.setattr(st, "HOME", tmp_path / "library")
    st.init()
    doc = "old"
    st.path(doc).with_suffix(".html").write_text("<h1>再作成</h1><p>NewContent</p>")
    with pdf.open(examples / "slides.pdf") as old:
        old.set_toc([[1, "再作成", 2]])
        old.save(st.path(doc))
    with st.db(True) as con:
        con.execute(
            "INSERT INTO documents(id,name,total,opened,view) VALUES(?,?,2,42,?)",
            (doc, "saved.html", st.encode({"position": {"page": 2}, "width": 450})),
        )
        con.execute("INSERT INTO pages VALUES(?,1,'StaleContent','[]')", (doc,))
    with TestClient(app, headers=HEAD) as c:
        path = "/api/docs/" + doc
        d = c.get(path).json()["document"]
        assert d["total"] == 1 and d["opened"] == 42 and d["view"]["width"] == 450
        assert d["view"]["position"]["page"] == 1
        source = post(c, path + "/preview", q="質問", origin=PAGE)["sources"][0]
        assert "NewContent" in source["text"] and "StaleContent" not in source["text"]
    before = st.path(doc).stat().st_mtime_ns
    st.upgrade_html()
    assert st.path(doc).stat().st_mtime_ns == before


def test_html_math_refresh_keeps_reading_position_and_protects_threads(tmp_path, monkeypatch):
    monkeypatch.setattr(st, "HOME", tmp_path / "library")
    st.init()
    position = {"page": 1, "x": 280, "y": 352, "scale": "1.25", "rotation": 0}
    html = "<h1>Section</h1><math><mi>x</mi></math>"
    with st.db(True) as con:
        for doc in ("math", "marked", "plain"):
            st.path(doc).with_suffix(".html").write_text("plain" if doc == "plain" else html)
            with pdf.open() as old:
                old.new_page().insert_text((50, 50), "OldLayout")
                old.set_metadata({"creator": "Chromium"})
                old.set_toc([[1, "Section", 1]])
                old.save(st.path(doc))
            con.execute(
                "INSERT INTO documents(id,name,total,opened,view) VALUES(?,?,1,42,?)",
                (doc, doc + ".html", st.encode({"position": position})),
            )
        con.execute("INSERT INTO threads VALUES('t','marked','{}','saved','tab',42)")
    st.upgrade_html()
    with st.db() as con:
        assert st.document(con, "math")["view"]["position"] == position
    with pdf.open(st.path("math")) as changed:
        assert changed.metadata["creator"] == st.HTML_CREATOR
        assert "𝑥" in changed[0].get_text()
    for doc in ("marked", "plain"):
        with pdf.open(st.path(doc)) as untouched:
            assert "OldLayout" in untouched[0].get_text()


def test_invalid_markup_does_not_enter_library(client):
    for name, body in [
        ("invalid.txt", b"Hello"),
        ("empty.md", b" \n "),
        ("binary.html", b"data\0binary"),
        ("broken.markdown", b"\x81"),
        ("script.html", b"<script>document.write('hi')</script>"),
        ("huge.html", b'<p style="font-size:1600px">Cannot fit</p>'),
    ]:
        result = client.post("/api/import", files={"file": (name, body)})
        assert result.status_code == 422
    assert client.get("/api/library").json()["docs"] == []
    assert not list(st.HOME.glob("*.pdf"))
    assert client.post("/api/sample", json={}).is_success


def test_frozen_sources_and_current_memory(client, tmp_path, monkeypatch):
    c = client
    path = load(c, tmp_path / "book.pdf")
    params = dict(q="全体を調べて", origin={"type": "doc"}, mode="live")
    body = post(c, path + "/preview", **params)
    sent = []

    def complete(plan):
        sent.append(plan)
        return "テスト [p.1]", plan["model"]

    monkeypatch.setattr(llm, "complete", complete)
    # Simulate the page ranking changing during the user's inspection.
    import folio.context as context

    monkeypatch.setattr(context, "retrieve", lambda *a: ([], ["new index"]))
    post(c, path + "/ask", **params, confirm=body["confirm"])
    assert sent[0]["sources"] == body["sources"] and sent[0]["notes"] == body["notes"]
    assert c.put(path + "/project", json={"project": "demo"}).is_success
    assert c.put(path + "/memory", json={"text": "changed"}).is_success
    assert c.post(path + "/ask", json={**params, "confirm": body["confirm"]}).status_code == 409
    assert len(sent) == 1


def test_selection_across_pages(client, tmp_path):
    c = client
    path = load(c, tmp_path / "paper.pdf")
    origin = {
        "type": "text",
        "text": "unique selection from pages 1 and 2",
        "p": 1,
        "boxes": [{"p": p, "box": [10, 10, 180, 50]} for p in [1, 2]],
    }
    a = post(c, path + "/preview", q="何ですか", origin=origin, scope="selection")
    assert a["sources"][0]["text"] == origin["text"]
    trace = llm.trace(a, "[p.1] [p.2]")
    assert [s["boxes"][0]["p"] for s in trace["sources"]] == [1, 2]
    assert trace["cited"] == [1, 2]
    b = post(c, path + "/preview", q="何ですか", origin=origin, scope="page")
    assert [s["p"] for s in b["sources"]] == [1]
    assert "unique selection" not in str(llm.payload(b))


def test_native_ollama(client, tmp_path, monkeypatch):
    monkeypatch.setenv("FOLIO_BASE_URL", "http://127.0.0.1:11434/api")
    monkeypatch.setenv("FOLIO_NUM_GPU", "14")
    monkeypatch.setenv("FOLIO_MODEL", "gpt-oss:20b")
    monkeypatch.setenv("FOLIO_VISION", "0")
    c = client
    path = load(c, tmp_path / "slides.pdf")
    body = post(c, path + "/preview", q="どのページ？", origin=PAGE, scope="page", mode="live")
    assert body["destination"].endswith("/api/chat")
    payload = llm.payload(body)
    assert payload["think"] == "low" and payload["options"]["num_gpu"] == 14
    assert "images" not in payload["messages"][-1]
    scan = load(c, tmp_path / "scan.pdf")
    assert c.post(scan + "/preview", json=dict(q="?", origin=PAGE, mode="live")).status_code == 422


@pytest.fixture
def stub(tmp_path, monkeypatch):
    exe = tmp_path / "codex"
    shutil.copyfile(Path(__file__).with_name("codex_stub.py"), exe)
    exe.chmod(0o700)
    log = tmp_path / "requests.jsonl"
    monkeypatch.setenv("FOLIO_CODEX_BIN", str(exe))
    monkeypatch.setenv("FOLIO_PROVIDER", "codex")
    monkeypatch.setenv("FOLIO_MODEL", "")
    monkeypatch.setenv("FOLIO_EFFORT", "")
    monkeypatch.setenv("STUB_LOG", str(log))
    monkeypatch.delenv("STUB_MODE", raising=False)
    return log


def test_codex_configuration(stub, monkeypatch):
    for key in ("FOLIO_PROVIDER", "FOLIO_MODEL", "FOLIO_EFFORT", "FOLIO_BASE_URL", "FOLIO_VISION"):
        monkeypatch.delenv(key, raising=False)
    config = llm.connection({})
    assert config["provider"] == "codex" and config["ready"] and not config["local"]
    assert config["model"] == "gpt-6.3-astra" and config["effort"] == "medium" and config["vision"]
    assert llm.connection({"effort": "high"})["effort"] == "high"
    monkeypatch.setenv("FOLIO_EFFORT", "max")
    assert llm.connection({"effort": "high"})["effort"] == "max"
    assert llm.connection({"base_url": "http://localhost:11434/api"})["provider"] == "http"
    monkeypatch.setenv("FOLIO_BASE_URL", "http://localhost:11434/api")
    http = llm.connection({"provider": "codex", "model": "gpt-6.3-astra"})
    assert http["provider"] == "http" and http["model"] != "gpt-6.3-astra"
    monkeypatch.setenv("FOLIO_PROVIDER", "codex")
    monkeypatch.setenv("FOLIO_CODEX_BIN", str(stub.parent / "absent"))
    assert not llm.config()["ready"]
    assert not stub.exists()


def test_codex_model_list(client, monkeypatch, stub):
    models = post(client, "/api/codex/models")
    assert [m["model"] for m in models] == ["gpt-6.3-astra", "fixture"]
    assert models[1]["efforts"] == ["low", "high"] and models[1]["defaultEffort"] == "low"
    monkeypatch.setenv("FOLIO_VISION", "0")
    assert post(client, "/api/codex/models")[-1]["model"] == "text-only"
    assert "thread/start" not in stub.read_text()
    monkeypatch.setenv("FOLIO_PROVIDER", "http")
    assert client.post("/api/codex/models").status_code == 422


def test_codex_choice_and_confirmation(client, tmp_path, stub):
    path = load(client, tmp_path / "slides.pdf")
    req = dict(q="選択", origin=PAGE, mode="live", scope="page", model="fixture", effort="high")
    preview = post(client, path + "/preview", **req)
    assert preview["model"] == "fixture" and preview["effort"] == "high"
    for change in ({"model": "gpt-6.3-astra"}, {"effort": "low"}):
        modified = {**req, **change, "confirm": preview["confirm"]}
        assert client.post(path + "/ask", json=modified).status_code == 409
    assert not stub.exists()
    for change in ({"model": "unknown"}, {"effort": "medium"}):
        invalid = {**req, **change}
        invalid["confirm"] = post(client, path + "/preview", **invalid)["confirm"]
        assert client.post(path + "/ask", json=invalid).status_code == 422
    assert "thread/start" not in stub.read_text()
    post(client, path + "/ask", **req, confirm=preview["confirm"])
    calls = [json.loads(line) for line in stub.read_text().splitlines()]
    assert calls[-2]["params"]["model"] == "fixture"
    assert calls[-2]["params"]["config"]["model_reasoning_effort"] == "high"
    assert calls[-1]["params"]["effort"] == "high"
    trace = client.get(path).json()["threads"][0]["messages"][-1]["trace"]
    assert trace["model"] == "fixture" and trace["effort"] == "high"


def test_codex_confirmed_branch(client, tmp_path, monkeypatch, stub):
    c = client
    path = load(c, tmp_path / "slides.pdf")
    assert c.put(path + "/project", json={"project": "demo"}).is_success
    assert c.put(path + "/memory", json={"text": "MEMORY"}).is_success
    base = post(c, path + "/ask", origin=PAGE, q="ANCESTOR")
    tab = post(c, f"{path}/tabs/{base['tab']}/fork/{base['answer']}")["tab"]
    post(c, path + "/ask", tab=base["tab"], parent=base["answer"], q="SIBLING")
    post(c, path + "/ask", origin=PAGE, q="QUOTE")
    ref = c.get(path).json()["threads"][0]["messages"][0]["id"]
    req = dict(tab=tab, parent=base["answer"], q="今回", refs=[ref], scope="page", mode="live")
    preview = post(c, path + "/preview", **req)
    assert preview["provider"] == "codex" and preview["destination"] == codex.DESTINATION
    assert c.post(path + "/ask", json=req).status_code == 409
    monkeypatch.setenv("FOLIO_MODEL", "fixture")
    assert c.post(path + "/ask", json={**req, "confirm": preview["confirm"]}).status_code == 409
    monkeypatch.setenv("FOLIO_MODEL", "")
    preview = post(c, path + "/preview", **req)
    app.state.previews.clear()
    assert c.post(path + "/ask", json={**req, "confirm": preview["confirm"]}).status_code == 409
    preview = post(c, path + "/preview", **req)
    assert not stub.exists()
    response = post(c, path + "/ask", **req, confirm=preview["confirm"])
    calls = [json.loads(line) for line in stub.read_text().splitlines()]
    assert [r["method"] for r in calls] == [
        "initialize",
        "initialized",
        "account/read",
        "model/list",
        "model/list",
        "thread/start",
        "turn/start",
    ]
    setup = calls[-2]["params"]
    assert setup["ephemeral"] and setup["isolatedDynamicTools"] and setup["environments"] == []
    assert setup["sandbox"] == "read-only" and setup["approvalPolicy"] == "never"
    assert setup["developerInstructions"] == llm.SYSTEM and setup["model"] == "gpt-6.3-astra"
    inputs = calls[-1]["params"]["input"]
    assert calls[-1]["params"]["threadId"] == "t" and calls[-1]["params"]["effort"] == "medium"
    text = "".join(i["text"] for i in inputs if i["type"] == "text")
    assert all(x in text for x in ("ANCESTOR", "QUOTE", "MEMORY", "今回", "Diagram A"))
    assert "SIBLING" not in text and "Diagram B" not in text
    image = next(i for i in inputs if i["type"] == "image")
    assert image["url"].startswith("data:image/png;base64,")
    answer = c.get(path).json()["threads"][0]["messages"][-1]
    assert answer["id"] == response["answer"] and answer["text"] == "テスト回答 [p.1]"
    assert answer["trace"]["model"] == "gpt-6.3-astra" and answer["trace"]["cited"] == [1]
    assert answer["trace"]["effort"] == "medium"


@pytest.mark.parametrize(
    "mode, status",
    [
        ("logged_out", 422),
        ("error", 502),
        ("persistent", 502),
        ("mismatch", 409),
        ("limit", 429),
        ("timeout", 504),
    ],
)
def test_codex_failure(client, tmp_path, monkeypatch, stub, mode, status):
    path = load(client, tmp_path / "slides.pdf")
    monkeypatch.setenv("STUB_MODE", mode)
    if mode == "timeout":
        monkeypatch.setattr(codex, "TIMEOUT", 0.5)
    req = dict(q="test", origin=PAGE, mode="live", scope="page")
    preview = post(client, path + "/preview", **req)
    result = client.post(path + "/ask", json={**req, "confirm": preview["confirm"]})
    assert result.status_code == status and "PRIVATE_DIAGNOSTIC" not in result.text
    if mode == "logged_out":
        assert "codex login" in result.text
    if mode in ("logged_out", "error", "persistent", "mismatch"):
        assert "turn/start" not in stub.read_text()
    assert client.get(path).json()["threads"] == []
