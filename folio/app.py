from __future__ import annotations

import asyncio
import logging
import queue
import threading
import time
import uuid
from collections import OrderedDict
from contextlib import asynccontextmanager
from urllib.parse import urlsplit

from fastapi import FastAPI, File, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import codex, llm, naming
from . import storage as st
from .context import Question, freeze, lineage, plan, resolve
from .storage import db, document, encode, one


def uid():
    return uuid.uuid4().hex


def worker(jobs, stop):
    while not stop.is_set():
        doc = jobs.get()
        if doc is None:
            return
        try:
            st.index(doc, stop)
        except Exception:
            logging.exception("Index interrupted for %s", doc)


@asynccontextmanager
async def lifespan(app):
    st.init()
    st.upgrade_html()
    app.state.previews = OrderedDict()
    app.state.preview_lock = threading.Lock()
    jobs = app.state.jobs = queue.Queue()
    stop = threading.Event()
    with db() as con:
        for d in con.execute("""SELECT id FROM documents WHERE NOT EXISTS
                             (SELECT 1 FROM outlines WHERE doc=id) OR total>
                             (SELECT count(*) FROM pages WHERE doc=id) ORDER BY opened DESC"""):
            jobs.put(d[0])
    thread = threading.Thread(target=worker, args=(jobs, stop), daemon=True)
    thread.start()
    try:
        yield
    finally:
        stop.set()
        jobs.put(None)
        thread.join(timeout=5)


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1", "testserver"])


@app.middleware("http")
async def local_only(request: Request, call_next):
    if request.method not in ("GET", "HEAD"):
        origin = request.headers.get("origin")
        if request.headers.get("x-folio") != "1" or (
            origin and urlsplit(origin).netloc != request.headers.get("host")
        ):
            return JSONResponse({"detail": "同じ画面から操作してください。"}, status_code=403)
    resp = await call_next(request)
    resp.headers["Content-Security-Policy"] = (
        "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; "
        "style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' blob: data:; "
        "connect-src 'self' blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'"
    )
    resp.headers["Referrer-Policy"] = "no-referrer"
    resp.headers["X-Content-Type-Options"] = "nosniff"
    if request.url.path.startswith("/api/"):
        resp.headers["Cache-Control"] = "no-store"
    return resp


@app.get("/api/library")
def library():
    with db() as con:
        docs = [
            st.describe(r)
            for r in con.execute("SELECT id,name,total,project FROM documents ORDER BY opened DESC")
        ]
        projects = [
            r[0]
            for r in con.execute(
                "SELECT project FROM documents WHERE project!='' UNION SELECT project FROM memories"
            )
        ]
    return dict(docs=docs, projects=projects, config=llm.config())


@app.post("/api/codex/models")
def codex_models():
    config = llm.config()
    if config["provider"] != "codex":
        raise HTTPException(422, "Codex 接続が選択されていません。")
    options = [m for m in codex.models() if not config["vision"] or m["vision"]]
    if not options:
        raise HTTPException(422, "現在の入力設定に対応する Codex モデルがありません。")
    return options


@app.post("/api/import")
def upload(file: UploadFile = File(...)):
    d = st.import_document(file.file, file.filename or "document.pdf")
    app.state.jobs.put(d["id"])
    return d


@app.post("/api/sample")
def sample():
    with open(st.ROOT / "assets/manual.pdf", "rb") as stream:
        d = st.import_document(stream, "AURA H1 取扱説明書.pdf")
    app.state.jobs.put(d["id"])
    return d


def memory_rows(con, project):
    if not project:
        return []
    return [
        {**dict(r), "version": llm.fingerprint(r["text"])}
        for r in con.execute("SELECT * FROM memories WHERE project=? ORDER BY rowid", (project,))
    ]


@app.get("/api/docs/{doc}")
def read(doc: str):
    with db() as con:
        d = document(con, doc)
        return dict(
            document=d,
            threads=st.threads(con, doc),
            progress=st.progress(con, doc),
            memory=memory_rows(con, d["project"]),
        )


@app.get("/api/docs/{doc}/progress")
def progress(doc: str):
    with db() as con:
        return st.progress(con, doc)


@app.get("/api/docs/{doc}/sections")
def sections(doc: str):
    with db() as con:
        return st.outline(con, document(con, doc))


@app.get("/api/docs/{doc}/file")
def pdf_file(doc: str):
    with db() as con:
        document(con, doc)
    return FileResponse(
        st.path(doc), media_type="application/pdf", headers={"Content-Disposition": "attachment"}
    )


@app.get("/api/docs/{doc}/download")
def download(doc: str):
    with db() as con:
        d = document(con, doc)
    # Serve the original bytes as an attachment, including untrusted HTML.
    source = st.original_path(doc, d["format"])
    if not source.is_file():
        raise HTTPException(404, "取り込み時のファイルが見つかりません。")
    return FileResponse(
        source, media_type="application/octet-stream", filename=naming.download_name(d)
    )


@app.post("/api/docs/{doc}/name/suggest")
def suggest_name(doc: str, req: naming.SuggestionRequest):
    return {"stem": naming.suggest(doc, req)}


class Rename(BaseModel):
    previous: str
    stem: str


@app.put("/api/docs/{doc}/name")
def rename(doc: str, body: Rename):
    with db(True) as con:
        d = document(con, doc)
        if d["name"] != body.previous:
            raise HTTPException(
                409, "別の画面でファイル名が変更されました。画面を再読み込みしてください。"
            )
        name = naming.filename(body.stem, d["extension"])
        con.execute("UPDATE documents SET name=? WHERE id=?", (name, doc))
    return {"name": name}


@app.get("/api/docs/{doc}/image/{p}")
def image(doc: str, p: int, box: str = "", size: int = 1600):
    with db() as con:
        d = document(con, doc)
    try:
        rect = tuple(float(n) for n in box.split(",")) if box else None
        if not 1 <= p <= d["total"] or (
            rect and (len(rect) != 4 or any(not abs(x) < 1e8 for x in rect))
        ):
            raise ValueError()
    except ValueError:
        raise HTTPException(422, "ページまたは座標が不正です。")
    return Response(st.render(doc, p, rect, max(80, min(size, 1800))), media_type="image/png")


@app.put("/api/docs/{doc}/view")
def save_view(doc: str, state: dict):
    with db(True) as con:
        con.execute(
            "UPDATE documents SET view=?,opened=? WHERE id=?", (encode(state), time.time(), doc)
        )
    return True


class Project(BaseModel):
    project: str = Field(max_length=100)


@app.put("/api/docs/{doc}/project")
def assign(doc: str, body: Project):
    with db(True) as con:
        con.execute("UPDATE documents SET project=? WHERE id=?", (body.project.strip(), doc))
    return True


class Note(BaseModel):
    id: str = ""
    text: str = Field(min_length=1, max_length=6000)


@app.put("/api/docs/{doc}/memory")
def remember(doc: str, body: Note):
    with db(True) as con:
        project = document(con, doc)["project"]
        if not project or not body.text.strip():
            raise HTTPException(422, "プロジェクト名と記憶を指定してください。")
        if body.id:
            con.execute(
                "UPDATE memories SET text=? WHERE project=? AND id=?",
                (body.text.strip(), project, body.id),
            )
        else:
            con.execute("INSERT INTO memories VALUES(?,?,?)", (uid(), project, body.text.strip()))
    return True


@app.delete("/api/docs/{doc}/memory/{mid}")
def forget(doc: str, mid: str):
    with db(True) as con:
        project = document(con, doc)["project"]
        con.execute("DELETE FROM memories WHERE project=? AND id=?", (project, mid))
    return True


@app.post("/api/docs/{doc}/messages/{mid}/save")
def save_message(doc: str, mid: str):
    with db(True) as con:
        con.execute(
            """UPDATE messages SET saved=1-saved WHERE id=?
                       AND thread IN (SELECT id FROM threads WHERE doc=?)""",
            (mid, doc),
        )
    return True


def find_tab(con, doc, tab):
    return one(
        con,
        "SELECT b.* FROM tabs b JOIN threads t ON b.thread=t.id WHERE t.doc=? AND b.id=?",
        doc,
        tab,
    )


@app.post("/api/docs/{doc}/tabs/{tab}/select")
def select(doc: str, tab: str):
    with db(True) as con:
        t = find_tab(con, doc, tab)
        con.execute("UPDATE threads SET active=? WHERE id=?", (tab, t["thread"]))
    return True


@app.post("/api/docs/{doc}/tabs/{tab}/fork/{mid}")
def branch(doc: str, tab: str, mid: str):
    with db(True) as con:
        t = find_tab(con, doc, tab)
        thread = t["thread"]
        if not any(m["id"] == mid for m in lineage(con, thread, t["tip"])):
            raise HTTPException(422, "現在の枝にある発言から分岐してください。")
        number = con.execute("SELECT MAX(number)+1 FROM tabs WHERE thread=?", (thread,)).fetchone()[
            0
        ]
        new = uid()
        con.execute(
            "INSERT INTO tabs VALUES(?,?,?,?,?,?,?)", (new, thread, number, mid, mid, tab, "")
        )
        con.execute("UPDATE threads SET active=?,updated=? WHERE id=?", (new, time.time(), thread))
        return {"thread": thread, "tab": new}


@app.delete("/api/docs/{doc}/tabs/{tab}")
def cancel(doc: str, tab: str):
    with db(True) as con:
        t = find_tab(con, doc, tab)
        if t["number"] == 0 or t["fork"] != t["tip"]:
            raise HTTPException(409, "送信済みのタブは取り消せません。")
        con.execute("DELETE FROM tabs WHERE id=?", (tab,))
        target = one(
            con,
            "SELECT id FROM tabs WHERE thread=? ORDER BY (id=?) DESC,number LIMIT 1",
            t["thread"],
            t["source"],
        )
        con.execute("UPDATE threads SET active=? WHERE id=?", (target["id"], t["thread"]))
        return {"thread": t["thread"], "tab": target["id"]}


@app.post("/api/docs/{doc}/preview")
def preview(doc: str, req: Question):
    with db() as con:
        config = llm.config()
        body = plan(con, doc, req, config)
    token = llm.fingerprint(body)
    if req.mode == "live":
        # Retain a bounded number of previews while the index can still change.
        with app.state.preview_lock:
            previews = app.state.previews
            previews[token] = (time.monotonic(), config["vision"], freeze(body))
            previews.move_to_end(token)
            if len(previews) > 16:
                previews.popitem(last=False)
    return {**body, "confirm": token}


@app.post("/api/docs/{doc}/ask")
def ask(doc: str, req: Question, request: Request):
    config = llm.config()
    frozen = None
    if req.mode == "live":
        with app.state.preview_lock:
            entry = app.state.previews.get(req.confirm)
        if entry and time.monotonic() - entry[0] < 900 and entry[1] == config["vision"]:
            frozen = entry[2]
    with db() as con:
        body = plan(con, doc, req, config, frozen)
    if req.mode == "live":
        if not config["ready"]:
            if config["provider"] == "codex":
                raise HTTPException(422, codex.MISSING)
            raise HTTPException(422, "モデルの接続先とサーバー側のAPIキーを確認してください。")
        if frozen is None or req.confirm != llm.fingerprint(body):
            raise HTTPException(
                409,
                "参照内容が変わったか、確認期限が切れました。送信内容をもう一度確認してください。",
            )
    # Check the preview before opening the stream so conflicts still return HTTP 409.
    if req.mode == "live" and request.headers.get("accept") == "application/x-ndjson":
        return StreamingResponse(
            stream_answer(doc, req, body),
            media_type="application/x-ndjson",
            headers={"X-Accel-Buffering": "no"},
        )
    return save_answer(doc, req, body, *llm.complete(body))


async def stream_answer(doc, req, body):
    # Both providers run synchronously in a worker. Keep the ASGI loop free to
    # flush deltas and handle other documents while inference is in progress.
    loop = asyncio.get_running_loop()
    events = asyncio.Queue()
    closed = threading.Event()

    def emit(kind, text):
        if closed.is_set():
            raise asyncio.CancelledError
        loop.call_soon_threadsafe(events.put_nowait, {"type": kind, "text": text})

    task = asyncio.create_task(asyncio.to_thread(llm.complete, body, emit))
    task.add_done_callback(lambda _: events.put_nowait(None))
    try:
        while (event := await events.get()) is not None:
            yield encode(event) + "\n"
        answer, model = await task
        target = await asyncio.to_thread(save_answer, doc, req, body, answer, model)
        yield encode({"type": "done", "target": target}) + "\n"
    except HTTPException as exc:
        yield encode({"type": "error", "text": exc.detail}) + "\n"
    except Exception:
        logging.exception("Answer stream failed for %s", doc)
        yield encode({"type": "error", "text": "回答の取得または保存に失敗しました。"}) + "\n"
    finally:
        closed.set()
        task.cancel()


def save_answer(doc, req, body, answer, model):
    trace = llm.trace({**body, "model": model}, answer)
    with db(True) as con:
        # Never overwrite an existing tip if another window sent during inference.
        resolve(con, doc, req)
        tab = req.tab or uid()
        if req.tab:
            thread = find_tab(con, doc, tab)["thread"]
        else:
            thread = uid()
            con.execute(
                "INSERT INTO threads VALUES(?,?,?,?,?,?)",
                (thread, doc, encode(body["origin"]), req.q, tab, time.time()),
            )
        user, reply = uid(), uid()
        con.executemany(
            """INSERT INTO messages(id,thread,parent,role,text,trace,tab)
                           VALUES(?,?,?,?,?,?,?)""",
            [
                (
                    user,
                    thread,
                    req.parent,
                    "user",
                    req.q,
                    encode(
                        {"refs": trace["refs"], "scope": body["scope"], "target": body["target"]}
                    ),
                    tab,
                ),
                (reply, thread, user, "answer", answer, encode(trace), tab),
            ],
        )
        con.executemany("INSERT INTO refs VALUES(?,?)", [(user, r) for r in trace["refs"]])
        if req.tab:
            con.execute(
                "UPDATE tabs SET tip=?,label=CASE WHEN label='' THEN ? ELSE label END WHERE id=?",
                (reply, req.q, tab),
            )
        else:
            con.execute(
                "INSERT INTO tabs VALUES(?,?,?,?,?,?,?)", (tab, thread, 0, reply, None, None, req.q)
            )
        # The user can select a different branch while the model is working.
        # Only explicit navigation changes the selection of an existing thread.
        con.execute("UPDATE threads SET updated=? WHERE id=?", (time.time(), thread))
    return dict(thread=thread, tab=tab, answer=reply)


app.mount("/", StaticFiles(directory=st.ROOT / "dist", html=True, check_dir=False), name="web")
