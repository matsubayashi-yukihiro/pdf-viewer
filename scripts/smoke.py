"""Opt-in inference using only generated inputs or the bundled example."""

import os
import sys
import tempfile
from pathlib import Path

import pymupdf as pdf
from fastapi.testclient import TestClient

from folio import llm, storage
from folio.app import app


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
            if manual:
                d = c.post("/api/sample").json()
                origin = {"type": "rect", "p": 3, "boxes": [{"p": 3, "box": [42, 360, 530, 530]}]}
                q = "低遅延と省電力の連続再生時間はそれぞれ何時間？一文でページ番号とともに答えてください。"
            else:
                with pdf.open() as doc:
                    page = doc.new_page()
                    page.insert_text(
                        (40, 80), "Folio test manual. Eco mode: 45 hours. Normal mode: 30 hours."
                    )
                    if codex:
                        page.draw_rect((45, 130, 240, 230), fill=(0, 0, 1))
                    d = c.post("/api/import", files={"file": ("test.pdf", doc.tobytes())}).json()
                origin = {"type": "page", "p": 1}
                q = "省電力モードの再生時間は？一文でページ番号とともに答えてください。"
                if codex:
                    q += "画像の長方形の色も日本語で答えてください。"
            base = "/api/docs/" + d["id"]
            body = {
                "q": q,
                "mode": "live",
                "origin": origin,
                "scope": "selection" if manual else "page",
            }
            preview = c.post(base + "/preview", json=body).json()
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
                assert "青" in answer["text"] and answer["trace"]["cited"] == [1]


if __name__ == "__main__":
    run("--manual" in sys.argv, "--codex" in sys.argv)
