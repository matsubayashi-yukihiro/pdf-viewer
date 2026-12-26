import asyncio
import base64
import json
import shutil
import threading
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import unquote

import httpx
import pymupdf as pdf
import pytest
from fastapi.testclient import TestClient
from fixtures import make

from folio import codex, llm, markup, naming, sections
from folio import storage as st
from folio.app import app, cancel_stream, stream_result
from folio.document_tools import DocumentTools

HEAD = {"X-Folio": "1"}
STREAM = {"Accept": "application/x-ndjson"}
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


def stream_events(c, path, **req):
    req["mode"] = "live"
    preview = post(c, path + "/preview", **req)
    r = c.post(path + "/ask", json={**req, "confirm": preview["confirm"]}, headers=STREAM)
    assert r.status_code == 200 and r.headers["content-type"] == "application/x-ndjson"
    return [json.loads(line) for line in r.iter_lines()]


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
    # Finishing a turn on A must not undo the user's selection of B.
    assert c.get(manual).json()["threads"][0]["active"] == b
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
    messages = sent[0][1]["messages"]
    assert "ASCIIアート" in messages[0]["content"] and "svg" in messages[0]["content"]
    assert llm.GRAPH_STYLE in messages[0]["content"]
    (source,) = c.get(path).json()["threads"][0]["messages"][-1]["trace"]["sources"]
    assert source["imageRef"] == json.loads(messages[-1]["content"][1]["text"])["画像参照"]
    assert source["kind"] == "rect" and source["boxes"] == args["origin"]["boxes"]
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


@pytest.mark.parametrize("suffix", [".PDF", ".markdown", ".htm", ""])
def test_rename_and_download_original(client, tmp_path, suffix):
    src = tmp_path / ("original" + suffix)
    content = {
        ".markdown": b"\xef\xbb\xbf# Heading\r\nBody",
        ".htm": b"<h1>Heading</h1><script>window.original = true</script>",
    }.get(suffix, (tmp_path / "slides.pdf").read_bytes())
    src.write_bytes(content)
    path = load(client, src)
    post(client, path + "/ask", origin=PAGE, q="Existing question")
    client.put(path + "/view", json={"position": {"page": 1, "x": 13}})
    client.put(path + "/project", json={"project": "test"})
    before = client.get(path).json()
    viewer = client.get(path + "/file").content
    name = "実験の記録 - Sato (2024)" + (suffix or ".pdf")
    req = {"stem": "実験の記録 - Sato (2024)", "previous": src.name}
    assert client.put(path + "/name", json=req).json() == {"name": name}
    assert client.put(path + "/name", json=req).status_code == 409
    after = client.get(path).json()
    assert after["document"] == {**before["document"], "name": name}
    assert after["threads"] == before["threads"]
    assert client.get(path + "/file").content == viewer
    download = client.get(path + "/download")
    assert download.content == src.read_bytes() == content
    assert download.headers["content-type"] == "application/octet-stream"
    assert (
        unquote(download.headers["content-disposition"]) == "attachment; filename*=utf-8''" + name
    )
    assert load(client, src) == path
    assert [d["name"] for d in client.get("/api/library").json()["docs"]] == [name]


def test_rename_rejects_unsafe_names(client, tmp_path):
    path = load(client, tmp_path / "paper.pdf")
    for stem in (
        "",
        "  ",
        ".",
        "..",
        "../foo",
        "a\\b",
        "CON",
        "a:b",
        "a\nB",
        "a\u202eb",
        "紙" * 84,
    ):
        req = {"previous": "paper.pdf", "stem": stem}
        assert client.put(path + "/name", json=req).status_code == 422
    assert client.get(path).json()["document"]["name"] == "paper.pdf"
    assert client.get("/api/docs/missing/download").status_code == 404
    assert client.put("/api/docs/missing/name", json=req).status_code == 404


@pytest.mark.parametrize(
    "fields,expected",
    [
        (
            {"title": "Mapping Flow in Thin Films", "author": "Mori", "year": 2023},
            "Mapping_Flow_in_Thin_Films_Mori_2023",
        ),
        (
            {"title": " 計測　結果 (A)\n__（改訂版）.PDF ", "author": "研究  開発部"},
            "計測_結果_A_改訂版_研究_開発部",
        ),
        ({"title": "Two-phase\tflow", "year": "2024"}, "Two-phase_flow_2024"),
    ],
)
def test_suggest_underscore_separators(fields, expected):
    assert naming.suggestion(json.dumps(fields), ".pdf") == expected


def test_suggest_uses_only_two_pages_and_selected_model(client, tmp_path, stub):
    src = tmp_path / "PRIVATE_NAME.pdf"
    with pdf.open() as pdf_file:
        for label in ("PAGE_ONE", "PAGE_TWO", "PRIVATE_THREE"):
            pdf_file.new_page().insert_text((30, 60), label)
        pdf_file.save(src)
    path = load(client, src)
    client.put(path + "/project", json={"project": "PRIVATE_PROJECT"})
    client.put(path + "/memory", json={"text": "PRIVATE_NOTE"})
    post(client, path + "/ask", origin=PAGE, q="PRIVATE_QUESTION")
    before = client.get(path).json()
    req = dict(llm.config(), mode="live", model="fixture", effort="high")
    for change in ({"mode": "mock"}, {"url": "elsewhere"}, {"vision": False}):
        assert client.post(path + "/name/suggest", json={**req, **change}).status_code in (409, 422)
    assert not stub.exists()
    result = post(client, path + "/name/suggest", **req)
    assert result["stem"] == "AURA_H1_取扱説明書_AURA_2025"
    calls = [json.loads(line) for line in stub.read_text().splitlines()]
    start, turn = calls[-2]["params"], calls[-1]["params"]
    assert "dynamicTools" not in start and start["model"] == "fixture" and turn["effort"] == "high"
    parts = turn["input"]
    text = "".join(x["text"] for x in parts if x["type"] == "text")
    assert "PAGE_ONE" in text and "PAGE_TWO" in text and "PRIVATE" not in text
    assert "画像参照" not in text and "svg" not in start["developerInstructions"]
    images = [base64.b64decode(x["url"].split(",")[1]) for x in parts if x["type"] == "image"]
    assert images == [st.render(before["document"]["id"], n) for n in (1, 2)]
    after = client.get(path).json()
    assert after["threads"] == before["threads"] and after["document"] == before["document"]


def test_suggest_scan_text_only_and_bad_responses(client, tmp_path, monkeypatch):
    sent = []
    answer = '{"title":"Film: A/B?","author":"Tanaka","year":2024}'

    class Reply:
        def raise_for_status(self):
            pass

        def json(self):
            return {"choices": [{"message": {"content": answer}}]}

    def send(url, **kwargs):
        sent.append(kwargs["json"]["messages"][-1]["content"])
        return Reply()

    monkeypatch.setattr(llm.httpx, "post", send)
    path = load(client, tmp_path / "scan.pdf")
    req = dict(llm.config(), mode="live")
    assert post(client, path + "/name/suggest", **req)["stem"] == "Film：_A／B？_Tanaka_2024"
    assert [x["type"] for x in sent[0]] == ["text", "image_url", "text"]
    monkeypatch.setenv("FOLIO_VISION", "0")
    req["vision"] = False
    assert client.post(path + "/name/suggest", json=req).status_code == 422
    assert len(sent) == 1
    path = load(client, tmp_path / "slides.pdf")
    answer = '```json\n{"title":"Diagram A.pdf","author":null}\n```'
    assert post(client, path + "/name/suggest", **req)["stem"] == "Diagram_A"
    answer = json.dumps({"title": "計測" * 100, "year": "不明"})
    stem = post(client, path + "/name/suggest", **req)["stem"]
    assert stem.endswith("…") and len((stem + ".pdf").encode()) <= 255
    assert isinstance(sent[-1], str) and all(x in sent[-1] for x in ("Diagram A", "Diagram B"))
    for answer in ('{"title":""}', "no JSON", "[]"):
        assert client.post(path + "/name/suggest", json=req).status_code in (422, 502)
    assert client.get(path).json()["document"]["name"] == "slides.pdf"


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
        for doc in ("math", "marked", "plain", "same_layout"):
            st.path(doc).with_suffix(".html").write_text("plain" if doc == "plain" else html)
            with pdf.open() as old:
                old.new_page().insert_text((50, 50), "OldLayout")
                creator = "Folio HTML v2 (Chromium)" if doc == "same_layout" else "Chromium"
                old.set_metadata({"creator": creator})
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
    for doc in ("marked", "plain", "same_layout"):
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
    assert "svg" in payload["messages"][0]["content"]
    assert "画像参照" not in payload["messages"][-1]["content"]
    scan = load(c, tmp_path / "scan.pdf")
    assert c.post(scan + "/preview", json=dict(q="?", origin=PAGE, mode="live")).status_code == 422


def test_cancel_only_requested_stream_before_save(monkeypatch):
    monkeypatch.setattr(app.state, "streams", {}, raising=False)
    release = threading.Event()
    saved = []

    def generate(emit):
        emit("delta", "途中")
        assert release.wait(5)
        return "遅れて完了"

    def save(text):
        saved.append(text)
        return {"answer": text}

    async def exercise():
        first = stream_result("first", generate, save)
        second = stream_result("second", generate, save)
        try:
            for stream in (first, second):
                assert json.loads(await anext(stream)) == {"type": "delta", "text": "途中"}
            assert await cancel_stream("first") == {"cancelled": True}
            assert [json.loads(line) async for line in first] == [{"type": "cancelled"}]
            assert await cancel_stream("first") == {"cancelled": False}
        finally:
            release.set()
        assert [json.loads(line) async for line in second] == [
            {"type": "done", "target": {"answer": "遅れて完了"}}
        ]
        assert not app.state.streams

    asyncio.run(exercise())
    assert saved == ["遅れて完了"]


@pytest.mark.parametrize("native", [False, True])
@pytest.mark.parametrize("finished", [False, True])
def test_http_stream(client, tmp_path, monkeypatch, native, finished):
    if native:
        monkeypatch.setenv("FOLIO_BASE_URL", "http://127.0.0.1:11434/api")
    path = load(client, tmp_path / "slides.pdf")
    parts = ["本文\n", "後半 [p.1]"]

    @contextmanager
    def fake(method, url, **kw):
        assert method == "POST" and kw["json"]["stream"] is True
        if native:
            media = "application/x-ndjson"
            chunks = [json.dumps({"message": {"thinking": "private", "content": s}}) for s in parts]
            if finished:
                chunks.append('{"done":true}')
        else:
            media = "text/event-stream"
            chunks = [": ping", 'data: {"choices":[{"delta":{"reasoning_content":"private"}}]}']
            chunks += [
                "data: " + json.dumps({"choices": [{"delta": {"content": s}}]}) for s in parts
            ]
            if finished:
                chunks.extend(['data: {"choices":[]}', "data: [DONE]"])
        yield httpx.Response(
            200,
            request=httpx.Request(method, url),
            headers={"content-type": media},
            content="\n".join(chunks),
        )

    monkeypatch.setattr(llm.httpx, "stream", fake)
    events = stream_events(client, path, origin=PAGE, q="質問", scope="page")
    assert [e["text"] for e in events if e["type"] == "delta"] == parts
    assert "private" not in str(events)
    threads = client.get(path).json()["threads"]
    if not finished:
        assert events[-1]["type"] == "error" and not threads
        return
    assert events[-1]["type"] == "done"
    message = threads[0]["messages"][-1]
    assert message["text"] == "".join(parts) and message["trace"]["cited"] == [1]


@pytest.mark.parametrize("native", [False, True])
@pytest.mark.parametrize("transport", ["stream", "json_fallback", "json"])
def test_truncated_http_answer_is_not_saved(client, tmp_path, monkeypatch, native, transport):
    path = load(client, tmp_path / "slides.pdf")
    req = dict(origin=PAGE, q="説明して", scope="page")
    message = {"content": "途中までの回答"}
    if native:
        monkeypatch.setenv("FOLIO_BASE_URL", "http://127.0.0.1:11434/api")
        result = {"message": message, "done": True, "done_reason": "length"}
    else:
        key = "delta" if transport == "stream" else "message"
        result = {"choices": [{key: message, "finish_reason": "length"}]}

    def response(url, **kw):
        request = httpx.Request("POST", url)
        if transport == "stream":
            line = json.dumps(result)
            data = line + "\n" if native else f"data: {line}\n\ndata: [DONE]\n\n"
            return httpx.Response(200, request=request, content=data)
        return httpx.Response(200, request=request, json=result)

    @contextmanager
    def stream(method, url, **kw):
        yield response(url, **kw)

    monkeypatch.setattr(llm.httpx, "stream", stream)
    monkeypatch.setattr(llm.httpx, "post", response)
    if transport == "json":
        body = post(client, path + "/preview", mode="live", **req)
        result_req = {**req, "mode": "live", "confirm": body["confirm"]}
        reply = client.post(path + "/ask", json=result_req)
        assert reply.status_code == 502 and "出力上限" in reply.json()["detail"]
    else:
        events = stream_events(client, path, **req)
        assert events[-2] == {"type": "delta", "text": message["content"]}
        last = events[-1]
        assert last["type"] == "error" and "出力上限" in last["text"]
    assert not client.get(path).json()["threads"]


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
    assert "ASCIIアート" in llm.SYSTEM and "svg" in llm.SYSTEM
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
    assert answer["trace"]["sources"][0]["imageRef"] in text
    assert answer["trace"]["effort"] == "medium"


def test_preview_cannot_be_sent_to_a_sibling_with_identical_history(client, tmp_path, stub):
    path = load(client, tmp_path / "slides.pdf")
    base = post(client, path + "/ask", origin=PAGE, q="共通の質問")
    sibling = post(client, f"{path}/tabs/{base['tab']}/fork/{base['answer']}")
    req = dict(tab=base["tab"], parent=base["answer"], q="続き", scope="page", mode="live")
    preview = post(client, path + "/preview", **req)
    changed = {**req, "tab": sibling["tab"], "confirm": preview["confirm"]}
    assert client.post(path + "/ask", json=changed).status_code == 409
    assert not stub.exists()
    assert len(client.get(path).json()["threads"][0]["messages"]) == 2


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


@pytest.mark.parametrize("mode", ["retry", "limit", "error"])
def test_codex_stream(client, tmp_path, monkeypatch, stub, mode):
    path = load(client, tmp_path / "slides.pdf")
    monkeypatch.setenv("STUB_MODE", mode)
    req = dict(origin=PAGE, q="原文で確認", scope="search")
    r = client.post(path + "/ask", json={**req, "mode": "live"}, headers=STREAM)
    assert r.status_code == 409 and not stub.exists()
    events = stream_events(client, path, **req)
    assert not any(s in str(events) for s in ("ignore", "PRIVATE_DIAGNOSTIC", "unverified"))
    threads = client.get(path).json()["threads"]
    if mode != "error":
        assert [e["text"] for e in events if e["type"] == "delta"] == ["テスト", "回答"]
    if mode == "retry":
        assert any("検索" in e.get("text", "") for e in events)
        assert events[-2] == {"type": "replace", "text": "テスト回答 [p.1]"}
        assert events[-1]["type"] == "done"
        user, answer = threads[0]["messages"]
        assert user["text"] == req["q"] and answer["text"] == events[-2]["text"]
        assert events[-1]["target"]["answer"] == answer["id"]
    else:
        assert events[-1]["type"] == "error" and not threads
        if mode == "limit":
            assert "利用上限" in events[-1]["text"]


def chapter_book(client, tmp_path):
    """Reproduce the 88-page report, including shared pages and §6.10."""
    name = tmp_path / "chapters.pdf"
    with pdf.open() as file:
        for n in range(1, 89):
            page = file.new_page()
            page.insert_text((45, 130), f"Evidence on physical page {n}.")
            if n == 20:
                page.insert_text((45, 180), "See section 6.10.")
        file.set_toc(
            [
                [1, "Title", 1],
                [2, "CHAPTER 01 Start", 5],
                [3, "1.6 Alternatives", 15],
                [2, "CHAPTER 02 Next", 22],
                [2, "CHAPTER 06Dynamics", 56],
                [3, "6.1 Intro", 56],
                [3, "6.2 Details", 57, 250],
                [4, "6.2.1 Example", 58],
                [3, "6.9 Limitations", 69],
                [3, "6.10 Water", 69, 300],
                [2, "CHAPTER 07 Closing", 73],
            ]
        )
        file.save(name)
    return load(client, name)


def test_numbered_reading_and_followups(client, tmp_path):
    path = chapter_book(client, tmp_path)
    origin = {"type": "doc"}
    items = client.get(path + "/sections").json()
    assert items[4]["start"] == 56 and items[4]["end"] == 72
    assert items[7]["parent"] == 6 and items[7]["level"] == 4
    assert items[5]["end"] == 57
    assert items[9]["number"] == "6.10"

    def pages(**kw):
        plan = post(client, path + "/preview", **kw)
        return [s["p"] for s in plan["sources"]]

    target = list(range(56, 73))
    for q in (
        "6節について解説して",
        "第６章の内容",
        "第六章",
        "§6",
        "Chapter 06",
        "§6.1以降",
        "§6.1–6.10",
    ):
        assert pages(origin=origin, q=q) == target
    assert pages(origin=origin, q="全文を確認") == list(range(1, 89))
    assert pages(origin=origin, q="§6.10") == [69, 70, 71, 72]
    assert pages(origin=origin, q="第6章の第2節") == list(range(57, 69))
    assert pages(origin=origin, q="第6章の第2節の第1項") == list(range(58, 69))
    assert pages(origin=origin, q="p.68–72") == list(range(68, 73))
    assert pages(origin=origin, q="68ページから72ページ") == list(range(68, 73))
    ambiguous = client.post(path + "/preview", json=dict(origin=origin, q="6節", current=16))
    assert ambiguous.status_code == 422
    assert {s["number"] for s in ambiguous.json()["detail"]["sections"]} == {"6", "1.6"}
    assert pages(origin=origin, q="6節", current=16, section=4) == target
    for bad in ("p.89", "第9章", "p.9-2"):
        assert client.post(path + "/ask", json=dict(origin=origin, q=bad)).status_code == 422

    base = post(client, path + "/ask", q="第6章", origin=origin)
    tab, parent = base["tab"], base["answer"]
    question = client.get(path).json()["threads"][0]["messages"][0]["id"]
    branches = [post(client, f"{path}/tabs/{tab}/fork/{mid}")["tab"] for mid in [parent, question]]
    changed = post(client, path + "/ask", tab=tab, parent=parent, q="§6.10を詳しく")
    assert pages(tab=tab, parent=changed["answer"], q="続き") == [69, 70, 71, 72]
    for branch, mid in zip(branches, [parent, question]):
        assert pages(tab=branch, parent=mid, q="その根拠は？") == target
        assert pages(tab=branch, parent=mid, q="p.20も追加") == target + [20]
        assert pages(tab=branch, parent=mid, q="続き", reset=True) == list(range(1, 89))
        assert set(pages(tab=branch, parent=mid, q="前後のページも")) == set(range(55, 74))


def test_equation_terms_are_not_chapter_references(client, tmp_path, stub):
    path = chapter_book(client, tmp_path)
    req = dict(origin={"type": "doc"}, current=60, mode="live")
    plan = post(client, path + "/preview", q="式の第1項と第2項の意味は？", **req)
    assert plan["target"]["kind"] == "search"
    assert {s["p"] for s in plan["sources"]} == {59, 60, 61}
    formula = load(client, tmp_path / "paper.pdf")
    plan = post(client, formula + "/preview", origin=PAGE, q="右辺の第3項は？", mode="live")
    assert plan["target"]["kind"] == "search"


def test_standalone_item_with_matching_heading():
    items = sections.build(
        [(1, "第1章", 1, False), (2, "第2節", 3, False), (3, "第1項", 4, False)], 6
    )
    assert sections.referenced(items, "第1項を解説", 5) == [items[2]]


def test_search_keeps_explicit_pages_and_local_result_limit(client, tmp_path):
    path = chapter_book(client, tmp_path)
    req = dict(origin={"type": "doc"}, current=80, scope="search", mode="live")
    plan = post(client, path + "/preview", q="p.15–16を説明して", **req)
    assert [s["p"] for s in plan["sources"]] == [15, 16] and not plan["viewer"]
    search = post(client, path + "/preview", q="Evidence", **req)
    pages = [s["p"] for s in search["sources"]]
    assert len(pages) <= 8 and pages == search["target"]["pages"]


def test_unbookmarked_and_page_limited(client, tmp_path):
    name = tmp_path / "plain.pdf"
    with pdf.open() as file:
        for label in (
            "Chapter 6 ........ 3",
            "Text",
            "Chapter 6 Motion",
            "6.1 Forces",
            "Chapter 7 End",
        ):
            page = file.new_page()
            page.insert_text((40, 66), label)
        file.save(name)
    path = load(client, name)
    headings = client.get(path + "/sections").json()
    assert [s["number"] for s in headings] == ["6", "6.1", "7"]
    assert all(s["inferred"] for s in headings)
    plan = post(client, path + "/preview", q="第6章を詳しく", origin={"type": "doc"})
    assert [s["p"] for s in plan["sources"]] == [3, 4]
    page = post(client, path + "/preview", q="第6章 p.4", origin=PAGE, scope="page")
    assert [s["p"] for s in page["sources"]] == [1] and not page["catalog"]


def test_reading_batches_do_not_drop_text_or_leak_to_other_turns(client, tmp_path, monkeypatch):
    path = load(client, tmp_path / "book.pdf")
    monkeypatch.setenv("FOLIO_CONTEXT_CHARS", "9500")
    req = dict(origin={"type": "doc"}, q="第6章を要約", mode="live")
    body = post(client, path + "/preview", **req)
    assert len(body["batches"]) > 1
    calls = []

    def infer(plan, tools=None, emit=None):
        calls.append(plan)
        if plan["sources"]:
            return f"要点 [p.{plan['sources'][0]['p']}]", plan["model"]
        return "統合 [p.201] [p.240] [p.1]", plan["model"]

    monkeypatch.setattr(llm, "infer", infer)
    post(client, path + "/ask", **req, confirm=body["confirm"])
    assert len(calls) == len(body["batches"]) + 1
    assert [s["p"] for c in calls for s in c["sources"]] == list(range(201, 241))
    assert len(calls[-1]["summaries"]) == len(calls) - 1
    assert all("要点" in s for s in calls[-1]["summaries"])
    assert all("作図はせず" in llm.instructions(call) for call in calls[:-1])
    assert all(llm.GRAPH_STYLE not in llm.instructions(call) for call in calls[:-1])
    assert llm.GRAPH_STYLE in llm.instructions(calls[-1])
    assert "svg" in llm.instructions(calls[-1]) and "作図はせず" not in llm.instructions(calls[-1])
    trace = client.get(path).json()["threads"][0]["messages"][-1]["trace"]
    assert trace["cited"] == [201, 240] and len(trace["sources"]) == 40
    assert trace["batches"] == len(body["batches"])
    monkeypatch.setenv("FOLIO_CONTEXT_CHARS", "1850")
    assert client.post(path + "/ask", json={**req, "confirm": body["confirm"]}).status_code == 409
    tiny = post(client, path + "/preview", **req)
    assert "".join(s["text"] for s in tiny["sources"]) == "".join(
        s["text"] for s in body["sources"]
    )
    assert len(tiny["sources"]) > 40


@pytest.mark.parametrize("library", [False, True])
def test_note_reduction_only_requests_figures_in_final_answer(monkeypatch, library):
    from folio import library_chat

    prompts = []

    def infer(plan, emit=None):
        prompts.append(llm.instructions(plan))
        return "要点", "fixture"

    monkeypatch.setattr(llm, "infer", infer)
    plan = {"budget": 512}
    if library:
        plan["system"] = library_chat.SYSTEM
    # Two notes fit separately, then the shortened versions fit together.
    llm.combine(
        plan, ["a" * 300, "b" * 300], "圧縮", None, final=library_chat.REVIEW if library else None
    )
    assert len(prompts) == 3
    expected = library_chat.SYSTEM if library else llm.READING
    assert all(p.startswith(expected) for p in prompts)
    assert [llm.GRAPH_STYLE in p for p in prompts] == [False, False, True]


def test_small_budget_skips_only_optional_images(client, tmp_path, monkeypatch):
    path = load(client, tmp_path / "book.pdf")
    req = dict(origin={"type": "doc"}, q="p.1–2の図を説明", scope="all", mode="live")
    monkeypatch.setenv("FOLIO_CONTEXT_CHARS", "1900")
    plan = post(client, path + "/preview", **req)
    assert len(plan["batches"]) > 1 and not any(s["image"] for s in plan["sources"])
    assert any("文字資料のみ" in note for note in plan["notes"])
    with st.db() as con:
        for p in (1, 2):
            text = "".join(s["text"] for s in plan["sources"] if s["p"] == p)
            assert text == st.page_data(con, plan["doc"], p)[0]
    scan = load(client, tmp_path / "scan.pdf")
    reply = client.post(scan + "/preview", json={**req, "q": "図を説明"})
    assert reply.status_code == 422 and "画像" in reply.json()["detail"]


def test_stream_batches_only_show_progress_and_final_answer(client, tmp_path, monkeypatch):
    path = load(client, tmp_path / "book.pdf")
    monkeypatch.setenv("FOLIO_CONTEXT_CHARS", "36000")

    def infer(plan, tools=None, emit=None):
        if plan["sources"]:
            assert emit is None
            return "内部メモ", plan["model"]
        assert len(plan["summaries"]) == 2
        emit("delta", "統合")
        return "統合 [p.201]", plan["model"]

    monkeypatch.setattr(llm, "infer", infer)
    events = stream_events(client, path, origin={"type": "doc"}, q="第6章")
    assert "内部メモ" not in str(events)
    assert "1/2" in events[0]["text"] and "2/2" in events[1]["text"]
    assert events[-2] == {"type": "delta", "text": "統合"}
    assert events[-1]["type"] == "done"
    answer = client.get(path).json()["threads"][0]["messages"][-1]
    assert answer["text"] == "統合 [p.201]" and answer["trace"]["batches"] == 2


def test_dynamic_search_and_isolation(client, tmp_path, monkeypatch, stub):
    path = load(client, tmp_path / "book.pdf")
    req = dict(q="Where is calibration?", origin={"type": "doc"}, mode="live", scope="search")
    preview = post(client, path + "/preview", **req)
    assert not preview["sources"] and preview["catalog"]["total"] == 320
    assert preview["catalog"]["sections"][5]["start"] == 201
    monkeypatch.setenv("STUB_MODE", "tools")
    result = post(client, path + "/ask", **req, confirm=preview["confirm"])
    calls = [json.loads(line) for line in stub.read_text().splitlines()]
    setup = next(m["params"] for m in calls if m["method"] == "thread/start")
    assert setup["isolatedDynamicTools"] and not setup["config"]["features.shell_tool"]
    assert {t["name"] for t in setup["dynamicTools"]} == {
        "read_pages",
        "search_document",
        "read_section",
        "inspect_pdf",
        "run_python",
    }
    trace = client.get(path).json()["threads"][0]["messages"][-1]["trace"]
    sources = {s["p"]: s for s in trace["sources"]}
    assert sources[1]["snippet"] and not sources[241]["snippet"]
    assert sources[241]["image"] and sources[241]["layout"]
    assert len(trace["additional"]) == 10
    follow = post(
        client,
        path + "/preview",
        q="続きを説明して",
        tab=result["tab"],
        parent=result["answer"],
        mode="live",
        scope="search",
    )
    assert not follow["sources"]
    assert set(follow["target"]["pages"]) == set(range(201, 209)) | {241}
    limited = post(client, path + "/preview", q="p.241", origin=PAGE, mode="live", scope="page")
    assert not limited["catalog"]
    assert [s["p"] for s in limited["sources"]] == [1]


def test_pdf_agent_opens_original_and_records_crop(client, tmp_path, monkeypatch, stub):
    path = load(client, tmp_path / "slides.pdf")
    doc = path.split("/")[-1]
    st.index(doc)
    with st.db(True) as con:
        con.execute("UPDATE pages SET text='STALE' WHERE doc=?", (doc,))
    monkeypatch.setenv("STUB_MODE", "inspect")
    req = dict(q="このページを説明して", origin=PAGE, mode="live")
    body = post(client, path + "/preview", **req)
    assert body["scope"] == "search"
    assert body["viewer"] == {"current": 1, "pages": [1, 2]}
    assert body["fileAccess"] == {"format": "pdf", "vision": True, "pages": None}
    assert not stub.exists()
    post(client, path + "/ask", **req, confirm=body["confirm"])
    calls = [json.loads(line) for line in stub.read_text().splitlines()]
    turn = next(c for c in calls if c["method"] == "turn/start")
    assert all(x["type"] == "text" for x in turn["params"]["input"])
    assert "Diagram A" in str(turn) and "Diagram B" in str(turn)
    assert all(v not in str(turn) for v in ("STALE", str(st.HOME), doc))
    trace = client.get(path).json()["threads"][0]["messages"][-1]["trace"]
    assert trace["cited"] == [1] and trace["target"]["pages"] == [1]
    page, neighbor, crop = trace["sources"]
    assert neighbor["p"] == 2 and neighbor["context"]
    assert page["original"] and page["layout"] and not page["image"]
    assert crop["kind"] == "rect" and crop["spans"] and crop["image"]
    assert crop["boxes"] == [{"p": 1, "box": [30, 355, 305, 430]}]
    assert [s["kind"] for s in trace["additional"]] == ["page", "rect"]


@pytest.mark.parametrize("mode, status", [("skip_read", 502), ("retry", 200)])
def test_pdf_lookup_needs_original_evidence(client, tmp_path, monkeypatch, stub, mode, status):
    path = load(client, tmp_path / "slides.pdf")
    monkeypatch.setenv("STUB_MODE", mode)
    req = dict(q="このページは？", origin=PAGE, mode="live", scope="search")
    preview = post(client, path + "/preview", **req)
    r = client.post(path + "/ask", json={**req, "confirm": preview["confirm"]})
    assert r.status_code == status, r.text
    assert stub.read_text().count('"method":"turn/start"') == 2
    threads = client.get(path).json()["threads"]
    if status == 502:
        assert not threads and "原文" in r.text
    else:
        assert len(threads[0]["messages"]) == 2
        assert threads[0]["messages"][-1]["trace"]["sources"][0]["original"]


def test_pdf_scope_and_vision_enforced_in_tools(client, tmp_path, monkeypatch, stub):
    path = load(client, tmp_path / "slides.pdf")
    req = dict(q="p.2を見て", origin=PAGE, mode="live", scope="page")
    body = post(client, path + "/preview", **req)
    assert not body["catalog"] and body["fileAccess"]["pages"] == [1]
    tools = DocumentTools(body)
    assert {t["name"] for t in tools.specs} == {"read_pages", "inspect_pdf"}
    read = dict(start=1, end=2, image=False, layout=True)
    inspect = dict(page=1, box=[], image=False, offset=0)
    assert not tools.call("search_document", {"query": "Diagram", "start": 1})["success"]
    assert not tools.call("read_pages", read)["success"]
    for change in (
        {"page": 2},
        {"page": True},
        {"doc": "other"},
        {"box": [0, 0, 900, 450]},
        {"box": [4, 30, 2, 50]},
        {"box": [0, 0, 80, float("nan")]},
        {"box": [0, 10]},
        {"offset": -1},
    ):
        result = tools.call("inspect_pdf", {**inspect, **change})
        assert not result["success"] and "Diagram" not in str(result)
    assert not tools.sent
    assert tools.call("read_pages", {**read, "end": 1})["success"]
    assert tools.call("inspect_pdf", inspect)["success"]

    # Explicit ranges are enforced before opening pages.
    restricted = post(client, path + "/preview", **{**req, "scope": "all"})
    assert restricted["fileAccess"]["pages"] == [2]
    assert not DocumentTools(restricted).call("inspect_pdf", inspect)["success"]
    origin = dict(type="rect", p=1, boxes=[dict(p=1, box=[40, 350, 200, 430])])
    crop = post(client, path + "/preview", q="何？", mode="live", origin=origin, scope="selection")
    assert not crop["fileAccess"] and not crop["catalog"]
    monkeypatch.setenv("FOLIO_VISION", "0")
    text = post(client, path + "/preview", **req)
    assert not text["sources"][0]["image"]
    tools = DocumentTools(text)
    assert not tools.call("inspect_pdf", {**inspect, "image": True})["success"]
    assert not tools.call("read_pages", {**read, "end": 1, "image": True})["success"]
    assert tools.call("inspect_pdf", inspect)["success"]


def test_selection_calculation_has_no_document_access(client, tmp_path, monkeypatch, stub):
    path = load(client, tmp_path / "slides.pdf")
    monkeypatch.setenv("STUB_MODE", "calculation")
    origin = dict(type="rect", p=1, boxes=[dict(p=1, box=[40, 350, 200, 430])])
    events = stream_events(client, path, q="検算と作図", origin=origin, scope="selection")
    assert events[-1]["type"] == "done"
    assert any("Python" in e.get("text", "") for e in events)
    calls = [json.loads(line) for line in stub.read_text().splitlines()]
    setup = next(m["params"] for m in calls if m["method"] == "thread/start")
    assert [t["name"] for t in setup["dynamicTools"]] == ["run_python"]
    assert llm.GRAPH_STYLE in setup["developerInstructions"]
    assert all(
        rule in setup["baseInstructions"]
        for rule in (
            'color="#364b62", linestyle="--"',
            'color="#007969", linestyle="-"',
            'ax.grid(False, axis="x")',
            'color="#dfd2c0", alpha=0.35, linewidth=0',
            'layout="constrained"',
            'loc="outside upper center"',
            "frameon=False",
        )
    )
    trace = client.get(path).json()["threads"][0]["messages"][-1]["trace"]
    assert trace["scope"] == "selection" and not trace["additional"]
    run, = trace["calculations"]
    assert run["ok"] and "plt.plot" in run["code"] and "42" in run["output"]
    plot = client.get("/api/plots/" + run["plots"][0])
    assert plot.headers["content-type"] == "image/png" and plot.content.startswith(b"\x89PNG")
    assert client.get("/api/plots/no-such-plot").status_code == 404


def test_pdf_scan_and_layout_pagination(client, tmp_path, stub, monkeypatch):
    path = load(client, tmp_path / "scan.pdf")
    req = dict(q="何がある？", origin={"type": "doc"}, mode="live")
    body = post(client, path + "/preview", **req)
    assert not body["sources"] and body["scope"] == "search"
    tools = DocumentTools(body)
    args = dict(page=1, box=[], image=False, offset=0)
    assert not tools.call("inspect_pdf", args)["success"] and tools.needs_read()
    response = tools.call("read_pages", dict(start=1, end=1, image=False, layout=False))
    assert response["contentItems"][-1]["type"] == "inputImage" and not tools.needs_read()
    scan = post(client, path + "/preview", current=1, **req)
    assert scan["viewer"] == {"current": 1, "pages": [1]} and scan["sources"][0]["image"]
    with monkeypatch.context() as patch:
        patch.setenv("FOLIO_VISION", "0")
        text_only = post(client, path + "/preview", current=1, **req)
        assert text_only["viewer"] == {"current": 1, "pages": []} and not text_only["sources"]
    src = tmp_path / "dense.pdf"
    with st.PDF_LOCK, pdf.open() as f:
        page = f.new_page(width=600, height=900)
        for i in range(400):
            page.insert_text((10 + 140 * (i % 4), 10 + 8 * (i // 4)), f"row{i}", fontsize=6)
        f.save(src)
    path = load(client, src)
    tools = DocumentTools(post(client, path + "/preview", **req))
    rows = []
    while True:
        text = tools.call("inspect_pdf", args)["contentItems"][0]["text"]
        data = json.loads(text)
        rows.extend(r[-1] for r in next(v for k, v in data.items() if "基準線" in k))
        if "next" not in data:
            break
        assert args["offset"] < data["next"] <= 400
        args["offset"] = data["next"]
    assert args["offset"] > 0 and len(rows) == 400 and set(rows) == {f"row{i}" for i in range(400)}


def test_opening_viewer_context_is_bound_to_first_send(client, tmp_path, stub, monkeypatch):
    path = load(client, tmp_path / "book.pdf")
    req = dict(origin={"type": "doc"}, current=159, q="ここを説明して", mode="live")
    body = post(client, path + "/preview", **req)
    assert body["viewer"] == {"current": 159, "pages": [158, 159, 160]}
    assert [s["p"] for s in body["sources"]] == [159, 158, 160]
    assert all(s["context"] and not s["image"] for s in body["sources"])
    payload = str(llm.payload(body))
    assert "会話開始時の閲覧ページ" in payload
    assert all(f"station {p}" in payload for p in (158, 159, 160))
    assert "station 157" not in payload and "station 161" not in payload
    assert body["batches"] == [3]
    changed = {**req, "current": 160, "confirm": body["confirm"]}
    assert client.post(path + "/ask", json=changed).status_code == 409
    assert not stub.exists()
    result = post(client, path + "/ask", **req, confirm=body["confirm"])
    branch = post(client, path + "/tabs/" + result["tab"] + "/fork/" + result["answer"])
    for tab in (result["tab"], branch["tab"]):
        follow = post(
            client,
            path + "/preview",
            mode="live",
            tab=tab,
            parent=result["answer"],
            current=20,
            q="続きは？",
            scope="search",
        )
        assert not follow["viewer"] and not follow["sources"]
        assert follow["target"]["pages"] == [1]
    end = post(client, path + "/preview", **{**req, "current": 320})
    assert end["viewer"]["pages"] == [319, 320]
    page = post(client, path + "/preview", **{**req, "origin": PAGE, "scope": "page"})
    assert not page["viewer"] and [s["p"] for s in page["sources"]] == [1]
    chapter = post(client, path + "/preview", **{**req, "q": "p.71–72", "scope": "all"})
    assert not chapter["viewer"] and [s["p"] for s in chapter["sources"]] == [71, 72]
    lookup = post(client, path + "/preview", **{**req, "q": "p.71–72", "scope": "search"})
    assert not lookup["viewer"] and [s["p"] for s in lookup["sources"]] == [71, 72]
    monkeypatch.setenv("FOLIO_CONTEXT_CHARS", "3000")
    small = post(client, path + "/preview", **req)
    assert len(small["batches"]) == 1 and small["sources"][0]["p"] == 159


@pytest.mark.parametrize("kind", ["html", "markdown"])
def test_markup_agent_and_viewer_context(client, tmp_path, stub, kind, monkeypatch):
    src = tmp_path / ("sample." + kind)
    if kind == "html":
        src.write_text("""<style>h2 {break-before:page} .secret {display:none}</style>
        <p>file-preview First</p><script>NEVER_SEND</script>
        <p class="secret">NEVER_SEND</p><!--NEVER_SEND--><h2>Second</h2>
        <p>x<sup>2</sup> x<sub>2</sub></p><h2>Third</h2><p>last line</p>""")
        expected = ["<sup>2</sup>", "<sub>2</sub>"]
    else:
        src.write_text("# file-preview\n\n" + "Text with $x_2$ and **bold**.\n\n" * 130)
        expected = ["$x_2$", "**bold**"]
    path = load(client, src)
    req = dict(origin={"type": "doc"}, current=2, q="式を読んで", mode="live")
    body = post(client, path + "/preview", **req)
    assert body["viewer"] == {"current": 2, "pages": [1, 2, 3]}
    assert {s["p"] for s in body["sources"]} == {1, 2, 3}
    assert "NEVER_SEND" not in str(llm.payload(body))
    assert body["fileAccess"]["format"] == kind and len(body["batches"]) == 1
    tools = DocumentTools(body)
    data = tools.call("read_source", {"query": "file-preview", "offset": 0})
    assert data["success"] and all(v in str(data) for v in expected)
    assert "NEVER_SEND" not in str(data)
    post(client, path + "/ask", **req, confirm=body["confirm"])
    trace = client.get(path).json()["threads"][0]["messages"][-1]["trace"]
    assert trace["sourceReads"][0]["start"] == 0 and trace["viewer"]["current"] == 2
    restricted = post(client, path + "/preview", **{**req, "scope": "page", "origin": PAGE})
    assert not restricted["viewer"]
    assert not DocumentTools(restricted).call("read_source", {"query": "", "offset": 0})["success"]

    def unavailable(*args):
        raise markup.BrowserUnavailable

    monkeypatch.setattr(markup, "readable_source", unavailable)
    fallback = DocumentTools(body)
    assert not fallback.call("read_source", {"query": "", "offset": 0})["success"]
    assert fallback.needs_read() and "read_pages" in fallback.read_request
    assert fallback.call("read_pages", dict(start=2, end=2, image=False, layout=False))["success"]
    assert not fallback.needs_read() and not fallback.source_reads


def test_answer_image_references_match_only_supplied_pages_and_crops(client, tmp_path, stub):
    path = load(client, tmp_path / "slides.pdf")
    plan = post(client, path + "/preview", origin=PAGE, q="図を解説", mode="live")
    tools = DocumentTools(plan)
    args = dict(start=1, end=1, image=True, layout=False)
    text, _ = tools.call("read_pages", args)["contentItems"]
    refs = [json.loads(text["text"])["画像参照"]]
    for box in ([130, 150, 440, 400], [485, 150, 690, 400]):
        args = dict(page=1, box=box, image=True, offset=0)
        text, _ = tools.call("inspect_pdf", args)["contentItems"]
        refs.append(json.loads(text["text"])["画像参照"])
    assert len(set(refs)) == 3
    plan["additional"] = list(tools.sent.values())
    trace = llm.trace(plan, f"![図]({refs[1]})\n\n```svg\n<svg><text>[p.2]</text></svg>\n```")
    sources = trace["sources"]
    assert [s["imageRef"] for s in sources if s["image"]] == refs
    assert all("imageRef" not in s for s in sources if s["p"] == 2)
    assert trace["cited"] == [1]
    assert llm.trace(plan, "![未提供](#folio-image-2)")["cited"] == []


def test_pdf_baselines_and_rotated_crops(client, tmp_path, stub):
    src = tmp_path / "typeset.pdf"
    with st.PDF_LOCK, pdf.open() as f:
        for shift in (-4, 4):
            page = f.new_page(width=595, height=842)
            page.insert_text((60, 140), "x", fontsize=12)
            page.insert_text((66, 140 + shift), "2", fontsize=7)
        f.save(src)
    path = load(client, src)
    body = post(client, path + "/preview", origin=PAGE, q="読み分けて", scope="search", mode="live")
    tools = DocumentTools(body)
    for p, baseline in ((2, 144), (1, 136)):
        response = tools.call("read_pages", dict(start=p, end=p, image=False, layout=False))
        assert json.loads(response["contentItems"][0]["text"])["本文"] == "x2"
        args = dict(page=p, box=[50, 120, 100, 160], image=True, offset=0)
        text, image = tools.call("inspect_pdf", args)["contentItems"]
        parsed = json.loads(text["text"])
        x, two = next(v for k, v in parsed.items() if "基準線" in k)
        assert x[5:7] == [140, 12] and two[5:7] == [baseline, 7]
        assert tools.needs_read() == (p == 2)
        with st.PDF_LOCK:
            pix = pdf.Pixmap(base64.b64decode(image["imageUrl"].split(",")[1]))
            assert (pix.width, pix.height) == (250, 200)
    assert st.path(body["doc"]).read_bytes() == src.read_bytes()
    rotated = load(client, tmp_path / "rotated.pdf")
    body = post(client, rotated + "/preview", origin=PAGE, q="色は？", scope="search", mode="live")
    tools = DocumentTools(body)
    args = dict(page=1, box=[100, 140, 200, 190], image=True, offset=0)
    text, image = tools.call("inspect_pdf", args)["contentItems"]
    assert json.loads(text["text"])["表示回転 (度)"] == 90
    box = next(iter(tools.sent.values()))["boxes"][0]["box"]
    assert box == [135, 468, 235, 518]
    with st.PDF_LOCK:
        pix = pdf.Pixmap(base64.b64decode(image["imageUrl"].split(",")[1]))
        assert (pix.width, pix.height) == (250, 500)
        assert pix.pixel(125, 250) == (255, 0, 0)


def test_html_latex_tables_match_viewer_pages(client, tmp_path):
    import time

    src = tmp_path / "math.html"
    src.write_text(r"""<html><style>h2 { break-before: page }</style>
      <h1>Chapter 1</h1><p>First</p><h2>1.1 Force</h2>
      <math display="block"><semantics><mfrac><mn>3</mn><mn>5</mn></mfrac>
      <annotation encoding="application/x-tex">\frac{3}{5}</annotation></semantics></math>
      <table><tr><th>Mode</th><th>Power</th></tr>
      <tr><td>Active</td><td><math><semantics><mi>x</mi>
      <annotation encoding="application/x-tex">x</annotation></semantics></math></td></tr>
      <tr><td>Rest</td><td>0</td></tr></table>
      <math style="display:none"><semantics><mi>X</mi>
      <annotation encoding="application/x-tex">HiddenText</annotation></semantics></math></html>""")
    path = load(client, src)
    deadline = time.monotonic() + 30
    while not client.get(path + "/progress").json()["ready"]:
        assert time.monotonic() < deadline
        time.sleep(0.1)
    body = post(client, path + "/preview", origin={"type": "doc"}, q="全文")
    first, second = body["sources"]
    assert not first.get("supplement") and second["image"]
    assert r"\frac{3}{5}" in second["supplement"]
    assert '[["Mode","Power"],["Active","$x$"],["Rest","0"]]' in second["supplement"]
    assert "HiddenText" not in str(body)
    assert "LaTeX" in str(llm.input_parts(body))
    assert not post(client, path + "/preview", origin=PAGE, scope="page", q="数式")["sources"][
        0
    ].get("supplement")


def test_pdf_ruled_table_and_reading_order():
    with st.PDF_LOCK, pdf.open() as file:
        page = file.new_page()
        for x in (40, 140, 240):
            page.draw_line((x, 40), (x, 100))
        for y in (40, 70, 100):
            page.draw_line((40, y), (240, y))
        for y, row in enumerate([("Mode", "Value"), ("A", "42")]):
            for x, word in enumerate(row):
                page.insert_text((45 + x * 100, 60 + y * 30), word)
        visual, blocks, extra = st.layout(page, page.get_text(), "pdf")
    assert visual and blocks[0][1] < blocks[-1][1]
    assert extra == [{"table": [["Mode", "Value"], ["A", "42"]]}]


def test_failed_batch_is_not_saved(client, tmp_path, monkeypatch):
    from fastapi import HTTPException

    path = load(client, tmp_path / "book.pdf")
    monkeypatch.setenv("FOLIO_CONTEXT_CHARS", "36000")
    req = dict(origin={"type": "doc"}, q="第6章", mode="live")
    body = post(client, path + "/preview", **req)
    assert body["batches"] == [20, 40]
    attempts = []

    def fail(plan, tools=None):
        attempts.append(plan["sources"][0]["p"])
        if len(attempts) > 1:
            raise HTTPException(502, "failed")
        return "Part [p.201]", plan["model"]

    monkeypatch.setattr(llm, "infer", fail)
    result = client.post(path + "/ask", json={**req, "confirm": body["confirm"]})
    assert result.status_code == 502 and attempts == [201, 221]
    assert client.get(path).json()["threads"] == []
