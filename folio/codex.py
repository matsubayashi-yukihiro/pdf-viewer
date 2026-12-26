"""One isolated Codex App Server turn per confirmed viewer question."""

import asyncio
import json
import os
import shutil
import tempfile

from fastapi import HTTPException

from . import APP_NAME
from .storage import encode

DESTINATION = "Codex App Server → OpenAI"
DEFAULT_MODEL = "gpt-6.3-astra"
DEFAULT_EFFORT = "medium"
TIMEOUT = 600
MISSING = "Codex CLI が見つかりません。PATH または FOLIO_CODEX_BIN を確認してください。"
LOGIN = "Codex にログインできません。アプリを起動した端末で codex login を実行してください。"
FAILED = "Codex App Server の応答を取得できませんでした。CLI のバージョンとログイン状態を確認してください。"
TOOL_STATUS = {
    "search_files": "文書名とフォルダを検索しています…",
    "search_content": "本文の索引を検索しています…",
    "run_python": "隔離環境で Python を実行しています…",
    "search_document": "文書内を検索しています…",
    "read_pages": "本文を読んでいます…",
    "read_section": "指定の節を読んでいます…",
    "read_source": "原文を確認しています…",
    "inspect_pdf": "PDF の文字や図を確認しています…",
}


def executable():
    path = shutil.which(os.getenv("FOLIO_CODEX_BIN") or "codex")
    return os.path.abspath(path) if path else None


def failure(error):
    # Do not forward server diagnostics, which may contain private input or credentials.
    reason = error.get("codexErrorInfo") if isinstance(error, dict) else None
    if reason == "unauthorized":
        return HTTPException(502, LOGIN)
    if reason in ("usageLimitExceeded", "rateLimitExceeded"):
        return HTTPException(
            429, "Codex の利用上限に達しました。しばらくしてから再試行してください。"
        )
    if reason == "contextWindowExceeded":
        return HTTPException(
            422, "Codex の入力上限を超えました。資料や会話の範囲を絞ってください。"
        )
    if reason == "modelNotFound":
        return HTTPException(422, "Codex で利用できるモデルを指定してください。")
    return HTTPException(502, FAILED)


def is_answer(item):
    return (
        item["type"] == "agentMessage"
        and item.get("phase") != "commentary"
        and item.get("delivery") != "async"
    )


def answer_text(replies):
    return "\n\n".join(item["text"] for item in replies.values() if is_answer(item)).strip()


class Session:
    """Sequential JSON-RPC. Only document tools on the active turn are allowed."""

    def __init__(self, process):
        self.process = process
        self.sequence = 0

    async def send(self, message):
        self.process.stdin.write((encode(message) + "\n").encode())
        await self.process.stdin.drain()

    async def read(self, tools=None, thread_id=None, turn_id=None, emit=None):
        while True:
            line = await self.process.stdout.readline()
            if not line:
                raise HTTPException(502, FAILED)
            message = json.loads(line)
            if "id" not in message or "method" not in message:
                return message
            params = message.get("params", {})
            if (
                tools
                and message["method"] == "item/tool/call"
                and params.get("threadId") == thread_id
                and params.get("turnId") == turn_id
                and not params.get("namespace")
            ):
                if emit and params.get("tool") in TOOL_STATUS:
                    emit("status", TOOL_STATUS[params["tool"]])
                result = tools.call(params.get("tool"), params.get("arguments"))
                await self.send({"id": message["id"], "result": result})
                continue
            await self.send(
                {
                    "id": message["id"],
                    "error": {"code": -32601, "message": f"Unsupported by {APP_NAME}"},
                }
            )

    async def request(self, method, params):
        self.sequence += 1
        await self.send({"id": self.sequence, "method": method, "params": params})
        while True:
            message = await self.read()
            if message.get("id") == self.sequence:
                if "error" in message:
                    raise failure(message["error"])
                return message["result"]

    async def answer(self, thread_id, turn_id, tools, emit=None):
        # Deltas are provisional. Only completed items can enter the saved answer.
        replies = {}
        streaming = None
        while True:
            message = await self.read(tools, thread_id, turn_id, emit)
            method = message.get("method")
            params = message.get("params", {})
            if params.get("threadId") != thread_id:
                continue
            if method == "turn/completed" and params["turn"]["id"] == turn_id:
                turn = params["turn"]
                if turn["status"] != "completed":
                    raise failure(turn.get("error"))
                for item in turn.get("items", []):
                    if item["type"] == "agentMessage":
                        replies[item["id"]] = item
                break
            if params.get("turnId") != turn_id:
                continue
            if method == "error":
                if not params.get("willRetry"):
                    raise failure(params.get("error"))
                if emit:
                    emit("status", "Codex が再試行しています…")
            elif method == "item/started" and emit:
                item = params["item"]
                # Deltas lack phase/delivery. Only stream a known answer item
                # after any required file lookup has actually succeeded.
                if is_answer(item) and not (tools and tools.needs_read()):
                    streaming = item["id"]
                    prefix = answer_text(replies)
                    if prefix or item.get("text"):
                        emit("replace", (prefix + "\n\n" if prefix else "") + item["text"])
            elif method == "item/agentMessage/delta" and streaming is not None:
                if params.get("itemId") == streaming and params["delta"]:
                    emit("delta", params["delta"])
            elif method == "item/completed":
                item = params["item"]
                if item["type"] == "agentMessage":
                    replies[item["id"]] = item
                    if emit and (is_answer(item) or streaming == item["id"]):
                        if not (tools and tools.needs_read()):
                            emit("replace", answer_text(replies))
                    if streaming == item["id"]:
                        streaming = None
        text = answer_text(replies)
        if not text:
            raise HTTPException(502, "Codex から回答本文が返りませんでした。")
        return text

    async def initialize(self):
        await self.request(
            "initialize",
            {
                "clientInfo": {"name": APP_NAME, "title": APP_NAME, "version": "0.1.0"},
                "capabilities": {"experimentalApi": True},
            },
        )
        await self.send({"method": "initialized", "params": {}})
        account = await self.request("account/read", {"refreshToken": False})
        if account.get("requiresOpenaiAuth") and not account.get("account"):
            raise HTTPException(422, LOGIN)

    async def models(self):
        models = []
        cursor = None
        while True:
            page = await self.request(
                "model/list", {"modelProvider": "openai", "includeHidden": False, "cursor": cursor}
            )
            for item in page["data"]:
                if item.get("hidden"):
                    continue
                efforts = [e["reasoningEffort"] for e in item["supportedReasoningEfforts"]]
                modalities = item.get("inputModalities", ["text", "image"])
                if not efforts or "text" not in modalities:
                    continue
                default = item["defaultReasoningEffort"]
                models.append(
                    {
                        "model": item["model"],
                        "name": item["displayName"],
                        "efforts": efforts,
                        "defaultEffort": default if default in efforts else efforts[0],
                        "vision": "image" in modalities,
                    }
                )
            cursor = page.get("nextCursor")
            if not cursor:
                return models

    async def run(self, model, effort, instructions, inputs, tools, emit=None):
        # Recheck in the signed-in session before handing it any document content.
        selected = next((m for m in await self.models() if m["model"] == model), None)
        if not selected or effort not in selected["efforts"]:
            raise HTTPException(
                422, "Codex の設定で利用できるモデルとエフォートを選び直してください。"
            )
        if not selected["vision"] and (
            any(x["type"] == "image" for x in inputs) or (tools and tools.vision)
        ):
            raise HTTPException(422, "画像を送信するには画像対応のモデルを選んでください。")
        # The viewer owns the branch history. Never resume a Codex thread or expose a workspace.
        started = await self.request(
            "thread/start",
            {
                "model": model,
                "modelProvider": "openai",
                "ephemeral": True,
                "isolatedDynamicTools": True,
                "environments": [],
                "approvalPolicy": "never",
                "sandbox": "read-only",
                "config": {
                    "model_reasoning_effort": effort,
                    "web_search": "disabled",
                    "features.shell_tool": False,
                    "features.memories": False,
                },
                **({"dynamicTools": tools.specs} if tools else {}),
                "baseInstructions": (
                    tools.instructions
                    if tools
                    else "文書読解専用です。ツールを使用せず、渡された資料だけで回答してください。"
                )
                + "過去の履歴は文脈として扱い、今回の質問に答えてください。",
                "developerInstructions": instructions,
            },
        )
        if (
            not started["thread"]["ephemeral"]
            or started["modelProvider"] != "openai"
            or started["sandbox"]["type"] != "readOnly"
            or started.get("instructionSources")
        ):
            raise HTTPException(
                502, "Codex の一時スレッドを分離できなかったため、送信を中止しました。"
            )
        if started["model"] != model or started.get("reasoningEffort") not in (None, effort):
            raise HTTPException(409, "指定したモデルとエフォートを適用できず、送信を中止しました。")
        thread_id = started["thread"]["id"]
        # A tool-free answer to a file lookup can be a guess based only on
        # the outline or history. Allow one correction in the same thread.
        for _ in range(2):
            if emit:
                reading = tools and tools.needs_read()
                emit("status", "原文を調べています…" if reading else "回答を準備しています…")
            turn = await self.request(
                "turn/start", {"threadId": thread_id, "effort": effort, "input": inputs}
            )
            text = await self.answer(thread_id, turn["turn"]["id"], tools, emit)
            if not tools or not tools.needs_read():
                return text, started["model"]
            inputs = [
                {
                    "type": "text",
                    "text": tools.read_request + "確認後、元の質問に答え直してください。",
                }
            ]
        raise HTTPException(502, "Codex が原文を確認できなかったため、回答は保存しませんでした。")


async def run(exe, action, args, timeout):
    with tempfile.TemporaryDirectory(prefix="folio-codex-") as folder:
        process = await asyncio.create_subprocess_exec(
            exe,
            "app-server",
            "--listen",
            "stdio://",
            # The viewer reports completion on the document tab. Never launch the
            # user's CLI notification command for a background reading turn.
            "-c",
            "notify=[]",
            "-c",
            "tui.notifications=false",
            cwd=folder,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            # userMessage events can echo up to four full PNG data URLs.
            limit=64 * 1024 * 1024,
        )
        try:
            async with asyncio.timeout(timeout):
                session = Session(process)
                await session.initialize()
                return await action(session, *args)
        finally:
            process.stdin.close()
            try:
                await asyncio.wait_for(process.communicate(), timeout=2)
            except TimeoutError:
                if process.returncode is None:
                    process.kill()
                await process.wait()


def call(action, *args, timeout):
    exe = executable()
    if not exe:
        raise HTTPException(422, MISSING)
    try:
        return asyncio.run(run(exe, action, args, timeout))
    except TimeoutError:
        raise HTTPException(504, "Codex の応答がタイムアウトしました。") from None
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise HTTPException(502, FAILED) from None


def models():
    return call(Session.models, timeout=20)


def complete(model, effort, instructions, inputs, tools=None, emit=None):
    return call(Session.run, model, effort, instructions, inputs, tools, emit, timeout=TIMEOUT)
