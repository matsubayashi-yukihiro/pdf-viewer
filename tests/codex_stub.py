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


assert sys.argv[1:] == ["app-server", "--listen", "stdio://"]
mode = os.getenv("STUB_MODE")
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
            if mode == "timeout":
                time.sleep(20)
                break
            emit(id=msg["id"], result={"turn": {"id": "a", "status": "inProgress"}})
            params = {"threadId": "t", "turnId": "a"}
            emit(method="error", params={**params, "willRetry": True})
            emit(id=42, method="item/commandExecution/requestApproval", params=params)
            assert json.loads(next(sys.stdin))["error"]["code"] == -32601
            item = {
                "id": "m",
                "type": "agentMessage",
                "text": "テスト回答 [p.1]",
                "phase": "final_answer",
            }
            for n, changes in enumerate(({"threadId": "other"}, {"turnId": "other"}, {})):
                extra = {**item, "id": f"noise-{n}", "text": "ignore"}
                if not changes:
                    extra["phase"] = "commentary"
                emit(method="item/completed", params={**params, **changes, "item": extra})
            emit(
                method="item/agentMessage/delta",
                params={**params, "itemId": "m", "delta": "テスト"},
            )
            emit(method="item/completed", params={**params, "item": item})
            turn = {"id": "a", "status": "completed", "items": [item]}
            if mode == "limit":
                turn.update(status="failed", error={"codexErrorInfo": "usageLimitExceeded"})
            emit(method="turn/completed", params={"threadId": "t", "turn": turn})
            break
        else:
            raise AssertionError(method)
