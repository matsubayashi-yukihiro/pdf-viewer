import re
import time
from unittest.mock import patch

import pymupdf as pdf
from fastapi.testclient import TestClient

from folio import markup
from folio import storage as st
from folio.app import app


TABLE = """| 荷重の経路 | ちょうど触れる頂点高さ | 圧縮が生じる側 |
| --- | --- | --- |
| 粒なしで直接触れる | $z=g$ | $x>0$ |
| 頂点とウェハの間に一粒ある | $z=g-H$ | $x>-H$ |
"""


def test_markdown_tex_tokens(tmp_path):
    note = tmp_path / "test.md"
    literal = r"""費用は $5 and $10。 \$x\$ と `$x$`。

~~~python
print("$x$")
~~~

    $$code$$
"""
    note.write_text(literal)
    html, math = markup.markdown_html(note)
    assert not math
    assert all(s in html for s in ("$5 and $10", "$x$", "<code>$x$</code>", "$$code$$"))
    note.write_text(r"""| $|x|$ | Sample |
|---|---|
| $\|x_i\|_2$ | $P(a|b)$ |
| $[x]_+$ | $x<y$ |

> \(\alpha_i\) と $a_* b_*$
> \[
> \begin{aligned}
> a &= 1\\
> b &= 2
> \end{aligned}
> \]

~~~math
\sqrt{x}
~~~
""")
    html, math = markup.markdown_html(note)
    assert math and html.count('data-folio-tex="inline"') == 7
    assert html.count("<td>") == 4 and html.count("<th>") == 2
    assert all(s in html for s in (r"\|x_i\|", "P(a|b)", "x&lt;y", "[x]_+", "a_* b_*"))
    assert r"a &amp;= 1\\" in html and 'data-folio-tex="display"' in html
    assert r"\sqrt{x}" in html and 'data-folio-tex="fence"' in html
    assert markup.readable_source(note, "markdown") == note.read_text()


def test_markdown_math_prints_tex_glyphs_and_keeps_links(tmp_path, monkeypatch):
    monkeypatch.setattr(st, "HOME", tmp_path / "library")
    source = (
        "# 記録\n\n[移動](#測定-結果)\n\n"
        + TABLE
        + r"""
## 測定 結果

前段 $x<y$ 後段、\(a_i^2\) と不正な式 $\BadCommand$、`$code$`。

$$
\begin{aligned}
u &= \frac{17}{23}\\
v &= \sqrt{x^2+y^2}
\end{aligned}\tag{7}
$$

<script>document.write("NeverPrinted")</script>

"""
        + "$$a="
        + "+".join(["x_{k}"] * 30)
        + r"\tag{99}$$"
    ).encode()
    with TestClient(app, headers={"X-Folio": "1"}) as client:
        result = client.post("/api/import", files={"file": ("note.md", source)})
        assert result.is_success, result.text
        path = "/api/docs/" + result.json()["id"]
        assert client.get(path + "/download").content == source
        pages = client.get(path + "/file").content
        with st.PDF_LOCK, pdf.open(stream=pages, filetype="pdf") as file:
            assert len(file) == 1 and file.metadata["creator"] == st.MARKDOWN_CREATOR
            assert file.get_toc() == [[1, "記録", 1], [2, "測定 結果", 1]]
            page = file[0]
            text, links = st.extract(page)
            assert links == [1] and "NeverPrinted" not in text
            raw = re.sub(r"\s", "", page.get_text())
            assert "前段x<y後段" in raw and "\u200b" not in raw
            assert "粒なしで直接触れるz=gx>0頂点とウェハ" in raw
            assert "$code$" in text and r"$\BadCommand$" in text
            assert r"\frac" not in text and "$z=" not in text
            compact = re.sub(r"\s", "", text)
            assert all(s in compact for s in ("z=g", "x>0", "z=g−H", "x>−H", "x<y"))
            fonts = {f[3].split("+")[-1] for f in page.get_fonts()}
            assert {"KaTeX_Main-Regular", "KaTeX_Math-Italic"} <= fonts
            top, bottom = (page.search_for(s)[0] for s in ("17", "23"))
            assert top.y1 < bottom.y0 and abs(top.x0 - bottom.x0) < 1
            number = page.search_for("(99)")[0]
            assert 500 < number.x0 < number.x1 < page.rect.width - 39
            assert all(
                39 < x0 < x1 < page.rect.width - 39 for x0, _, x1, *_ in page.get_text("words")
            )


def test_plain_markdown_is_not_reparsed_for_pdf_range_requests(tmp_path, monkeypatch):
    monkeypatch.setattr(st, "HOME", tmp_path / "library")
    with TestClient(app, headers={"X-Folio": "1"}) as client:
        with patch.object(markup, "markdown_html", wraps=markup.markdown_html) as parse:
            result = client.post("/api/import", files={"file": ("plain.md", b"# Ordinary note")})
            assert result.is_success
            path = "/api/docs/" + result.json()["id"]
            assert client.get(path).is_success
            for start in (0, 100):
                chunk = client.get(path + "/file", headers={"Range": f"bytes={start}-{start + 99}"})
                assert chunk.status_code == 206
            assert parse.call_count == 1


def test_older_markdown_reflows_once_on_open_and_protects_marks(tmp_path, monkeypatch):
    monkeypatch.setattr(st, "HOME", tmp_path / "library")
    st.init()
    view = {"position": {"page": 1, "x": 100, "y": 500, "scale": "auto"}}
    with st.db(True) as con:
        for doc in ("math", "plain", "marked", "same_layout"):
            source = "ordinary" if doc == "plain" else TABLE
            st.original_path(doc, "markdown").write_text(source)
            with pdf.open() as old:
                old.new_page().insert_text((50, 50), "OldLayout")
                if doc == "same_layout":
                    old.set_metadata({"creator": "Folio Markdown v1 (KaTeX)"})
                old.save(st.path(doc))
            con.execute(
                "INSERT INTO documents(id,name,total,opened,view) VALUES(?,?,1,42,?)",
                (doc, doc + ".markdown", st.encode(view)),
            )
            con.execute("INSERT INTO pages VALUES(?,1,'OldLayout','[]')", (doc,))
            con.execute("INSERT INTO layouts VALUES(?,1,0,'[]','[]')", (doc,))
            con.execute("INSERT INTO outlines VALUES(?,'[]',0)", (doc,))
        con.execute("INSERT INTO threads VALUES('t','marked','{}','saved','tab',42)")
    old_pages = {doc: st.path(doc).read_bytes() for doc in ("math", "plain", "marked", "same_layout")}
    with TestClient(app) as client:
        assert st.path("math").read_bytes() == old_pages["math"]
        path = "/api/docs/math"
        assert client.get(path).json()["document"]["view"] == view
        new = st.path("math").stat().st_mtime_ns
        assert client.get(path + "/file").content != old_pages["math"]
        assert st.path("math").stat().st_mtime_ns == new
        deadline = time.monotonic() + 15
        while not client.get(path + "/progress").json()["ready"]:
            assert time.monotonic() < deadline
            time.sleep(0.03)
        with st.db() as con:
            text, _ = st.page_data(con, "math", 1)
            assert "頂点高さ" in text and "OldLayout" not in text
        with patch.object(markup, "markdown_html", wraps=markup.markdown_html) as parse:
            for doc in ("plain", "marked", "same_layout"):
                assert client.get("/api/docs/" + doc).is_success
                assert client.get("/api/docs/" + doc + "/file").content == old_pages[doc]
            parse.assert_called_once_with(st.original_path("plain", "markdown"))
