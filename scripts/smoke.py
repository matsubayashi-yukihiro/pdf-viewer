"""Opt-in inference using only generated inputs or the bundled example."""

import os
import sys
import tempfile
from pathlib import Path

import pymupdf as pdf
from fastapi.testclient import TestClient

from folio import llm, storage
from folio.app import app


def check_analysis(c):
    """End-to-end tool calls with generated material only."""
    assert c.get("/api/library").json()["count"] == 0
    for name, text in [
        ("motion.md", "# Motion\nDistance = speed times time."),
        ("cooling.md", "# Cooling\nT(0) = 8. The governing equation is dT/dt = -T."),
    ]:
        note = c.post("/api/import", files={"file": (name, text.encode())}).raise_for_status().json()
        storage.index(note["id"])
    version = c.get("/api/library/files").json()["version"]
    query = "冷却 (cooling) のノートだけを探し、原文を読んで、Pythonで t=0 から 2 まで数値積分してグラフ化。t=2 での値を小数第2位まで示し解析解で検算して。"
    target = c.post("/api/library/ask", json=dict(
        q=query, selection=dict(version=version), connection={"mode":"live", **llm.config()},
    )).raise_for_status().json()
    turn = c.get("/api/library/threads/" + target["thread"]).json()[0]
    trace = turn["trace"]
    print(turn["answer"], trace["searches"], trace["reads"])
    assert trace["task"] == "search" and not trace["batches"] and "1.08" in turn["answer"]
    assert len({r["file"] for r in trace["reads"]}) == 1
    assert trace["matches"][0]["name"] == "cooling.md"
    key = next(k for run in trace["calculations"] if run["ok"] for k in run["plots"])
    plot = c.get("/api/plots/" + key).raise_for_status().content
    assert plot.startswith(b"\x89PNG")
    print("Saved graph", len(plot), "bytes")

    with pdf.open() as article:
        page = article.new_page()
        page.insert_text((50, 100), "Eq. (1): Integral of x^2 from x=0 to x=3 equals 12.")
        data = article.tobytes()
    doc = c.post("/api/import", files={"file": ("example.pdf", data)}).raise_for_status().json()
    base = "/api/docs/" + doc["id"]
    req = dict(
        mode="live", scope="search", origin={"type": "page", "p": 1},
        q="ここを検算して。元の式と計算結果が合うか、出典付きで短く教えて。",
    )
    preview = c.post(base + "/preview", json=req).raise_for_status().json()
    c.post(base + "/ask", json={**req, "confirm": preview["confirm"]}).raise_for_status()
    reply = c.get(base).json()["threads"][0]["messages"][-1]
    trace = reply["trace"]
    print(reply["text"], trace["calculations"])
    assert trace["cited"] == [1] and any(s.get("original") for s in trace["additional"])
    assert "12" in reply["text"] and "9" in reply["text"]
    assert any(run["ok"] and "9" in run["output"] for run in trace["calculations"])


def check_library(c):
    assert c.get("/api/library").json()["count"] == 0
    connection = {"mode": "live", **llm.config()}
    docs = []
    for name, text in [
        ("spring.md", "# Spring\nA spring of stiffness 8 N/m obeys F = k x."),
        ("pendulum.md", "# Pendulum\nA simple pendulum has a period of 3 seconds."),
    ]:
        doc = c.post("/api/import", files={"file": (name, text.encode())}).raise_for_status().json()
        docs.append(doc["id"])

    def ask(q, task="auto", ids=None):
        version = c.get("/api/library/files").json()["version"]
        r = c.post(
            "/api/library/ask",
            json=dict(
                task=task, q=q, selection=dict(version=version, ids=ids), connection=connection
            ),
        )
        print(task, r.status_code, r.text)
        target = r.raise_for_status().json()
        turn = c.get("/api/library/threads/" + target["thread"]).json()[0]
        print(turn["trace"]["task"], turn["answer"])
        return turn

    turn = ask("両方のファイルを「力学」フォルダにまとめてフォルダ分けしてください。")
    assert turn["trace"]["moves"] == 2
    c.post("/api/library/turns/" + turn["id"] + "/apply").raise_for_status()
    assert c.get("/api/library").json()["folders"][0]["count"] == 2
    review = ask("2つの実験を比較し、数値と単位を含め2文でレビューしてください。", "review")
    assert "8" in review["answer"] and "3" in review["answer"]
    for task in ("markdown", "html"):
        turn = ask(
            "この文書を読む短い教科書を作ってください。例題では x=2 m での力を求め、全体を300字以内にします。",
            task,
            docs[:1],
        )
        doc = turn["created"]
        body = c.get("/api/docs/" + doc["id"] + "/download").raise_for_status().text
        print(doc["name"], doc["total"], body[:400])
        assert doc["format"] == task and "16" in body and doc["total"] >= 1


def check_markup(c):
    cases = [
        (
            "test.html",
            "<style>h2{break-before:page}</style><p>Test A</p>"
            "<h2>Input</h2><p>x = 4</p><h2>Notes</h2><p>Example</p>"
            "<h2>Result</h2><p>y = x<sup>3</sup></p>",
            2,
            "64",
            4,
        ),
        ("test.md", "# Input\n\n$x = 5$\n\n# Result\n\n$y = x^3$\n", 1, "125", 1),
    ]
    for name, content, current, expected, page in cases:
        d = (
            c.post("/api/import", files={"file": (name, content.encode())})
            .raise_for_status()
            .json()
        )
        base = "/api/docs/" + d["id"]
        req = dict(
            q="いま開いているページの x と、Result の原文にある式から y を算出し、"
            "式が載るページも開いて確認し出典を付けてください。",
            mode="live",
            origin={"type": "doc"},
            current=current,
            scope="search",
        )
        preview = c.post(base + "/preview", json=req).raise_for_status().json()
        print(name, "viewer", preview["viewer"])
        assert preview["viewer"]["current"] == current
        if name.endswith(".html"):
            assert preview["viewer"]["pages"] == [1, 2, 3]
        r = c.post(base + "/ask", json={**req, "confirm": preview["confirm"]})
        print(r.status_code, r.text)
        r.raise_for_status()
        answer = c.get(base).json()["threads"][0]["messages"][-1]
        trace = answer["trace"]
        print(name, trace["sourceReads"], trace["cited"], answer["text"])
        assert expected in answer["text"] and trace["sourceReads"] and page in trace["cited"]


def run(manual=False, codex=False):
    if codex:
        os.environ.update(FOLIO_PROVIDER="codex", FOLIO_VISION="1")
        assert llm.config()["provider"] == "codex"
    else:
        os.environ.update(
            FOLIO_PROVIDER="http",
            FOLIO_BASE_URL="http://127.0.0.1:11434/api",
            FOLIO_MODEL="gpt-oss:20b",
            FOLIO_VISION="0",
            FOLIO_NUM_GPU="14",
            FOLIO_NUM_CTX="4096",
            FOLIO_NUM_BATCH="128",
            FOLIO_NUM_PREDICT="300",
            FOLIO_KEEP_ALIVE="0",
        )
        os.environ.pop("FOLIO_API_KEY", None)
        assert llm.config()["local"]
    with tempfile.TemporaryDirectory() as folder:
        storage.HOME = Path(folder)
        with TestClient(app, headers={"X-Folio": "1"}) as c:
            if "--analysis" in sys.argv:
                assert codex
                return check_analysis(c)
            if "--library" in sys.argv:
                return check_library(c)
            if manual:
                d = c.post("/api/sample").json()
                origin = {"type": "rect", "p": 3, "boxes": [{"p": 3, "box": [42, 360, 530, 530]}]}
                q = "低遅延と省電力の連続再生時間はそれぞれ何時間？一文でページ番号とともに答えてください。"
            else:
                with pdf.open() as doc:
                    page = doc.new_page()
                    page.insert_text(
                        (40, 80), "llm-doc-viewer test manual. Eco mode: 45 hours. Normal mode: 30 hours."
                    )
                    if codex:
                        page.draw_rect((45, 130, 240, 230), fill=(0, 0, 1))
                        for y, shift in ((270, -4), (310, 4)):
                            page.insert_text((60, y), "x", fontsize=12)
                            page.insert_text((66, y + shift), "2", fontsize=7)
                    d = c.post("/api/import", files={"file": ("test.pdf", doc.tobytes())}).json()
                origin = {"type": "page", "p": 1}
                q = "省電力モードの再生時間は？一文でページ番号とともに答えてください。"
                if codex:
                    q += (
                        "長方形の色も日本語で答えてください。下に並ぶ2つの式を拡大し、"
                        "文字の基準線も調べて、それぞれの2は上付きか下付きか順に答えてください。"
                    )
            base = "/api/docs/" + d["id"]
            body = {
                "q": q,
                "mode": "live",
                "origin": origin,
                "scope": "selection" if manual else "search" if codex else "page",
            }
            preview = c.post(base + "/preview", json=body).json()
            if codex and not manual:
                assert preview["fileAccess"] and preview["viewer"]["current"] == 1
                assert not any(s["image"] for s in preview["sources"])
            body["confirm"] = preview["confirm"]
            r = c.post(base + "/ask", json=body)
            print(r.status_code, r.text)
            r.raise_for_status()
            answer = c.get(base).json()["threads"][0]["messages"][-1]
            trace = answer["trace"]
            print(trace["model"], trace.get("effort") or "", answer["text"])
            if codex:
                assert trace["model"] == preview["model"] == llm.config()["model"]
                assert trace["effort"] == preview["effort"] == llm.config()["effort"]
            assert "45" in answer["text"]
            if manual:
                assert "18" in answer["text"] and answer["trace"]["cited"] == [3]
            elif codex:
                print("PDF reads", trace["additional"])
                assert "青" in answer["text"] and answer["trace"]["cited"] == [1]
                assert 0 <= answer["text"].find("上付") < answer["text"].find("下付")
                assert any(s.get("spans") for s in trace["additional"])
                assert any(s["image"] for s in trace["additional"])
                if "--markup" in sys.argv:
                    check_markup(c)


if __name__ == "__main__":
    run("--manual" in sys.argv, "--codex" in sys.argv)
