"""Optional live image check via llm-doc-viewer and vision_server.py. Uses generated scans only."""

import os
import tempfile
from pathlib import Path

import pymupdf as pdf
from fastapi.testclient import TestClient

from folio import storage
from folio.app import app

os.environ.update(
    FOLIO_PROVIDER="http",
    FOLIO_BASE_URL="http://127.0.0.1:18858/v1",
    FOLIO_MODEL="SmolVLM-256M-Instruct",
    FOLIO_VISION="1",
)
os.environ.pop("FOLIO_API_KEY", None)
with tempfile.TemporaryDirectory() as d:
    storage.HOME = Path(d)
    with TestClient(app, headers={"X-Folio": "1"}) as client:
        for color in [(0.96, 0.02, 0.04), (0, 0.08, 0.94)]:
            with pdf.open() as scan:
                page = scan.new_page(width=500, height=420)
                page.draw_rect((100, 100, 400, 330), fill=color, color=color)
                doc = client.post(
                    "/api/import", files={"file": ("scan.pdf", scan.tobytes())}
                ).json()
            path = "/api/docs/" + doc["id"]
            req = {
                "mode": "live",
                "origin": {"type": "rect", "p": 1, "boxes": [{"p": 1, "box": [65, 50, 435, 355]}]},
                "scope": "selection",
                "q": "Please answer in English. What color is the rectangle in the image?",
            }
            plan = client.post(path + "/preview", json=req).json()
            assert (
                len(plan["sources"]) == 1
                and plan["sources"][0]["image"]
                and not plan["sources"][0]["text"]
            )
            req["confirm"] = plan["confirm"]
            response = client.post(path + "/ask", json=req)
            response.raise_for_status()
            msg = client.get(path).json()["threads"][0]["messages"][-1]
            assert msg["trace"]["mode"] == "live"
            print(color, msg["text"], flush=True)
            assert ("red" if color[0] else "blue") in msg["text"].lower()
