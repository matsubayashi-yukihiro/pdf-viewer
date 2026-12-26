#!/usr/bin/env python3
"""Local stdio peer for the API and browser tests. Only runs with a test log path."""

import json
import os
import sys
import time


def emit(**msg):
    print(json.dumps(msg), flush=True)


def model(name, default, *levels):
    return {
        "model": name,
        "displayName": name.upper(),
        "defaultReasoningEffort": default,
        "supportedReasoningEfforts": [{"reasoningEffort": x} for x in levels],
    }


assert sys.argv[1:] == [
    "app-server", "--listen", "stdio://", "-c", "notify=[]", "-c", "tui.notifications=false"
]
mode = os.getenv("STUB_MODE")
turns = 0
with open(os.environ["STUB_LOG"], "a") as log:
    for line in sys.stdin:
        log.write(line)
        log.flush()
        msg = json.loads(line)
        method = msg.get("method")
        if method == "initialize":
            emit(id=msg["id"], result={})
        elif method == "initialized":
            continue
        elif method == "account/read":
            account = None if mode == "logged_out" else {"type": "chatgpt"}
            emit(id=msg["id"], result={"requiresOpenaiAuth": True, "account": account})
        elif method == "model/list":
            assert msg["params"]["modelProvider"] == "openai"
            if msg["params"].get("cursor") is None:
                data = [
                    model("gpt-6.3-astra", "medium", "low", "medium", "high", "max"),
                    {**model("hidden", "low", "low"), "hidden": True},
                ]
                emit(id=msg["id"], result={"data": data, "nextCursor": "second"})
            else:
                assert msg["params"]["cursor"] == "second"
                data = [
                    model("fixture", "low", "low", "high"),
                    {**model("text-only", "low", "low"), "inputModalities": ["text"]},
                ]
                emit(id=msg["id"], result={"data": data, "nextCursor": None})
        elif method == "thread/start":
            naming = "書誌情報" in msg["params"]["developerInstructions"]
            tools = {t["name"] for t in msg["params"].get("dynamicTools", [])}
            if mode == "error":
                emit(id=msg["id"], error={"code": -32600, "message": "PRIVATE_DIAGNOSTIC"})
                break
            emit(
                id=msg["id"],
                result={
                    "thread": {"id": "t", "ephemeral": mode != "persistent"},
                    "model": msg["params"]["model"],
                    "reasoningEffort": "max"
                    if mode == "mismatch"
                    else msg["params"]["config"]["model_reasoning_effort"],
                    "modelProvider": "openai",
                    "sandbox": {"type": "readOnly", "networkAccess": False},
                },
            )
        elif method == "turn/start":
            turns += 1
            figure = ""
            if mode == "timeout":
                time.sleep(20)
                break
            emit(id=msg["id"], result={"turn": {"id": "a", "status": "inProgress"}})
            params = {"threadId": "t", "turnId": "a"}
            emit(method="error", params={**params, "willRetry": True})
            emit(id=42, method="item/commandExecution/requestApproval", params=params)
            assert json.loads(next(sys.stdin))["error"]["code"] == -32601

            def call(tool, args, current=params, **change):
                emit(
                    id=44,
                    method="item/tool/call",
                    params={
                        **current,
                        "tool": tool,
                        "arguments": args,
                        "callId": "test",
                        **change,
                    },
                )
                return json.loads(next(sys.stdin))

            if "search_files" in tools:
                assert not call("read_pages", dict(
                    file=1, start=1, end=1, image=False, layout=False
                ))["result"]["success"]
                matches = call("search_files", dict(query="reading.md", offset=0))["result"]
                hit, = json.loads(matches["contentItems"][0]["text"])["hits"]
                source = call("read_source", dict(file=hit["file"], query="", offset=0))["result"]
                assert source["success"] and "file-preview" in str(source)
            elif mode == "tools":
                query = {"query": "Calibration", "start": 1}
                assert "error" in call("search_document", query, turnId="other")
                assert not call("search_document", {**query, "doc": "other"})["result"]["success"]
                hits = call("search_document", query)["result"]["contentItems"]
                assert [h["p"] for h in json.loads(hits[0]["text"])["hits"]] == [1, 241]
                chapter = call("read_section", {"id": 5})["result"]["contentItems"]
                assert json.loads(chapter[0]["text"])["p"] == 201
                assert json.loads(chapter[-1]["text"]) == {"next": 209, "end": 240}
                args = {"start": 241, "end": 241, "image": True, "layout": True}
                assert not call("read_pages", {**args, "end": 321})["result"]["success"]
                page = call("read_pages", args)["result"]["contentItems"]
                assert "align the dial" in page[0]["text"] and "ブロック" in page[0]["text"]
                assert page[1]["imageUrl"].startswith("data:image/png;base64,")
            elif mode == "skip_read" or (mode == "retry" and turns == 1):
                call("search_document", {"query": "Diagram", "start": 1})
            elif "read_source" in tools:
                args = {"query": "", "offset": 0}
                assert not call("read_source", {**args, "path": "another"})["result"]["success"]
                source = call("read_source", args)["result"]
                assert source["success"]
                assert "NEVER_SEND" not in str(source)
                assert "file-preview" in str(source)
                args = {"start": 1, "end": 1, "image": False, "layout": False}
                assert call("read_pages", args)["result"]["success"]
            elif {"inspect_pdf", "search_document"} <= tools:
                args = {"start": 1, "end": 1, "image": False, "layout": True}
                result = call("read_pages", args)["result"]
                assert result["success"] and "回転前の幅" in result["contentItems"][0]["text"]
                if mode == "browser":
                    # The opening page is a starting point. Fetch a page outside its neighbors.
                    assert call("read_pages", {**args, "start": 4, "end": 4})["result"]["success"]
                    args = {"page": 1, "box": [40, 100, 270, 165], "image": True, "offset": 0}
                    crop = call("inspect_pdf", args)["result"]["contentItems"]
                    ref = json.loads(crop[0]["text"])["画像参照"]
                    figure = f"\n\n![確認した部分]({ref})"
                if mode == "inspect":
                    assert "Diagram A" in result["contentItems"][0]["text"]
                    args = {"page": 1, "box": [30, 20, 305, 95], "image": True, "offset": 0}
                    assert "error" in call("inspect_pdf", args, threadId="other")
                    assert not call("inspect_pdf", {**args, "path": "/other"})["result"]["success"]
                    crop = call("inspect_pdf", args)["result"]["contentItems"]
                    assert "Diagram A" in crop[0]["text"] and "基準線" in crop[0]["text"]
                    assert crop[1]["imageUrl"].startswith("data:image/png;base64,")
            if mode == "calculation" or "search_files" in tools:
                assert "run_python" in tools
                assert not call("run_python", dict(code="print(7)", cwd=".."))["result"]["success"]
                code = "import matplotlib.pyplot as plt\nprint(6*7)\nplt.plot([0,1],[0,42])\nplt.show()"
                calc = call("run_python", dict(code=code))["result"]
                assert calc["success"] and "42" in calc["contentItems"][0]["text"]
                assert calc["contentItems"][1]["imageUrl"].startswith("data:image/png;base64,")
            item = {
                "id": "m",
                "type": "agentMessage",
                "text": '{"title":"AURA H1 取扱説明書","author":"AURA","year":"2025"}'
                if naming
                else "テスト回答 [p.1]" + figure,
                "phase": "final_answer",
            }
            for n, changes in enumerate(({"threadId": "other"}, {"turnId": "other"}, {}, {})):
                extra = {**item, "id": f"noise-{n}", "text": "ignore"}
                if n == 2:
                    extra["phase"] = "commentary"
                if n == 3:
                    extra["delivery"] = "async"
                emit(
                    method="item/started",
                    params={**params, **changes, "item": {**extra, "text": ""}},
                )
                emit(
                    method="item/agentMessage/delta",
                    params={
                        **params,
                        **changes,
                        "itemId": extra["id"],
                        "delta": "ignore",
                    },
                )
                emit(method="item/completed", params={**params, **changes, "item": extra})
            if mode in ("skip_read", "retry") and turns == 1:
                item["text"] = "unverified"
            emit(method="item/started", params={**params, "item": {**item, "text": ""}})
            emit(
                method="item/reasoning/textDelta",
                params={**params, "itemId": "m", "delta": "ignore"},
            )
            emit(
                method="item/agentMessage/delta",
                params={**params, "itemId": "m", "delta": item["text"][:3]},
            )
            if mode == "browser":
                deadline = time.monotonic() + 15
                while (
                    os.path.exists(os.environ["STUB_LOG"] + ".pause")
                    and time.monotonic() < deadline
                ):
                    time.sleep(0.02)
            emit(
                method="item/agentMessage/delta",
                params={**params, "itemId": "m", "delta": item["text"][3:5]},
            )
            emit(method="item/completed", params={**params, "item": item})
            turn = {"id": "a", "status": "completed", "items": [item]}
            if mode == "limit":
                turn.update(status="failed", error={"codexErrorInfo": "usageLimitExceeded"})
            emit(method="turn/completed", params={"threadId": "t", "turn": turn})
            if mode in ("skip_read", "retry") and turns == 1:
                continue
            break
        else:
            raise AssertionError(method)
