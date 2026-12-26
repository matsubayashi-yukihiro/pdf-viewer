"""Read local directories into the library. Only the library is ever written."""

import json
import logging
import os
import stat
import threading
import time
import uuid
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from . import catalog
from . import storage as st

router = APIRouter(prefix="/api/library/directories")
logger = logging.getLogger(__name__)
INTERVAL = 300


class Import(BaseModel):
    path: str = Field(min_length=1, max_length=4096)
    destination: str | None = None
    mode: Literal["once", "manual", "auto"] = "once"


@dataclass
class Report:
    total: int = 0
    done: int = 0
    added: int = 0
    updated: int = 0
    unchanged: int = 0
    reused: int = 0
    removed: int = 0
    failed: int = 0
    errors: list[str] = field(default_factory=list)
    cancelled: bool = False

    def error(self, relative, message):
        self.failed += 1
        if len(self.errors) < 20:
            self.errors.append(f"{relative}　{message}".strip())


@dataclass
class Task:
    id: str
    path: str
    folder: str
    mode: str
    state: str = "queued"
    checked: float | None = None
    result: Report = field(default_factory=Report)


def resolve(value):
    try:
        path = Path(value.strip()).expanduser()
        if not path.is_absolute():
            raise HTTPException(422, "絶対パスを入力してください。")
        path = path.resolve(strict=True)
        if not path.is_dir():
            raise HTTPException(422, "ファイルではなくフォルダを指定してください。")
        if path.is_relative_to(st.HOME):
            raise HTTPException(422, "アプリの保存先は取り込めません。")
        with os.scandir(path):
            pass
        return path
    except (OSError, ValueError, RuntimeError) as exc:
        raise HTTPException(422, "フォルダが見つからないか、読み取り権限がありません。") from exc


@contextmanager
def directory(path, parent=None):
    # Pin every component. A directory replaced with a symlink after registration
    # or between enumeration and opening a file must not redirect a sync.
    fd = os.dup(parent) if parent is not None else os.open("/", os.O_PATH | os.O_DIRECTORY)
    try:
        for part in path.parts:
            child = os.open(part, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def scan(task, root):
    path, report = Path(task.path), task.result
    files = []

    def failed(exc):
        report.error(
            os.fsencode(exc.filename or "").decode(errors="replace"), "フォルダを読み取れません。"
        )

    for base, dirs, names, fd in os.fwalk(".", dir_fd=root, onerror=failed):
        if report.cancelled:
            break
        dirs[:] = sorted(d for d in dirs if not d.startswith(".") and path / base / d != st.HOME)
        for name in sorted(names):
            if name.startswith(".") or Path(name).suffix.lower() not in st.FORMATS:
                continue
            relative = str(Path(base) / name)
            try:
                relative.encode()
                if stat.S_ISREG(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
                    files.append(relative)
            except (OSError, UnicodeError):
                report.error(
                    os.fsencode(relative).decode(errors="replace"), "ファイルを確認できません。"
                )
    return files


def stamp(stream):
    info = os.fstat(stream.fileno())
    if not stat.S_ISREG(info.st_mode):
        raise OSError("Not a regular file")
    return f"{info.st_dev}:{info.st_ino}:{info.st_size}:{info.st_mtime_ns}:{info.st_ctime_ns}"


def subfolders(relative):
    parent = Path(relative).parent
    return catalog.parts(str(parent)) if parent.parts else ()


def release(con, task, old):
    # Only the link that originally placed a document may retire it. Existing
    # imports, manually organized copies and other paths with the same bytes win.
    if not old["placed"]:
        return
    doc = old["doc"]
    current = st.one(con, "SELECT name,folder FROM documents WHERE id=?", doc)
    if current["name"] != Path(old["relative"]).name or current["folder"] != old["placed"]:
        return
    other = con.execute(
        """SELECT source,relative,folder FROM sync_files JOIN sync_sources ON id=source
           WHERE doc=? ORDER BY source,relative LIMIT 1""",
        (doc,),
    ).fetchone()
    if other:
        relative = other["relative"]
        folder = st.ensure_path(con, other["folder"], subfolders(relative))
        con.execute(
            "UPDATE documents SET name=?,folder=? WHERE id=?",
            (Path(relative).name, folder, doc),
        )
        con.execute(
            "UPDATE sync_files SET placed=? WHERE source=? AND relative=?",
            (folder, other["source"], relative),
        )
    else:
        location = f"{Path(task.path).name}/{old['relative']}"
        con.execute("UPDATE documents SET folder=NULL WHERE id=?", (doc,))
        con.execute("INSERT INTO sync_archive VALUES(?,?,?)", (doc, location, time.time()))


def import_file(task, root, relative, old, jobs):
    path = Path(relative)
    report = task.result
    added = False
    with (
        directory(path.parent, root) as fd,
        os.fdopen(
            os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd), "rb"
        ) as stream,
    ):
        signature = stamp(stream)
        if old and old["stamp"] == signature:
            kind = st.FORMATS[path.suffix.lower()]
            if st.path(old["doc"]).is_file() and st.original_path(old["doc"], kind).is_file():
                report.unchanged += 1
                return

        def record(con, doc, placed):
            nonlocal added
            added = placed
            if signature != stamp(stream):
                raise HTTPException(409, "読み取り中に内容が変わりました。再度同期してください。")
            if task.mode == "once":
                return
            if old and old["doc"] == doc["id"]:
                con.execute(
                    "UPDATE sync_files SET stamp=? WHERE source=? AND relative=?",
                    (signature, task.id, relative),
                )
                return
            # A one-time folder import may already occupy exactly this location.
            # Leave a copy with a different name, folder or owner alone.
            if not placed and doc["name"] == path.name and doc["folder"]:
                owner = con.execute(
                    "SELECT 1 FROM sync_files WHERE doc=? AND placed IS NOT NULL", (doc["id"],)
                ).fetchone()
                if not owner:
                    placed = doc["folder"] == st.ensure_path(con, task.folder, subfolders(relative))
            # Another update earlier in this scan may have transferred ownership.
            if old:
                previous = st.one(
                    con, "SELECT * FROM sync_files WHERE source=? AND relative=?", task.id, relative
                )
            con.execute(
                "INSERT OR REPLACE INTO sync_files VALUES(?,?,?,?,?)",
                (task.id, relative, signature, doc["id"], doc["folder"] if placed else None),
            )
            if old:
                release(con, task, previous)

        doc = st.import_document(
            stream,
            path.name,
            destination=task.folder,
            subfolders=subfolders(relative),
            on_import=record,
        )
    if old and old["doc"] == doc["id"]:
        report.unchanged += 1
    elif old:
        report.updated += 1
    elif added:
        report.added += 1
    else:
        report.reused += 1
    jobs.put(doc["id"])


def synchronize(task, jobs):
    report = task.result
    if Path(task.path).is_relative_to(st.HOME):
        raise OSError("Library directory")
    with directory(Path(task.path)) as root:
        files = scan(task, root)
        report.total = len(files)
        complete = not report.failed
        with st.db() as con:
            before = {
                row["relative"]: row
                for row in con.execute("SELECT * FROM sync_files WHERE source=?", (task.id,))
            }
        for relative in files:
            if report.cancelled:
                return
            try:
                import_file(task, root, relative, before.pop(relative, None), jobs)
            except HTTPException as exc:
                report.error(relative, exc.detail)
            except OSError:
                report.error(relative, "ファイルの読み取りまたは保存に失敗しました。")
            report.done += 1

        # A failed scan, unreadable subtree or interruption is not a deletion.
        if before and complete and not report.cancelled:
            with st.db(True) as con:
                removed = con.execute(
                    """DELETE FROM sync_files WHERE source=?
                       AND relative IN (SELECT value FROM json_each(?)) RETURNING *""",
                    (task.id, st.encode(list(before))),
                ).fetchall()
                for old in removed:
                    release(con, task, old)
            report.removed = len(before)


class Worker(threading.Thread):
    """Serialize imports while the separate page indexer and reader stay available."""

    def __init__(self, jobs):
        super().__init__(daemon=True, name="folio-directories")
        self.jobs = jobs
        self.changed = threading.Condition()
        self.stopping = False
        self.tasks = {}
        with st.db() as con:
            for row in con.execute("SELECT * FROM sync_sources ORDER BY rowid"):
                task = Task(
                    row["id"],
                    row["path"],
                    row["folder"],
                    "auto" if row["automatic"] else "manual",
                    "queued" if row["automatic"] else "idle",
                    row["checked"],
                    Report(**json.loads(row["result"] or "{}")),
                )
                self.tasks[task.id] = task

    def close(self):
        with self.changed:
            self.stopping = True
            for task in self.tasks.values():
                if task.state == "running":
                    task.result.cancelled = True
            self.changed.notify()
        self.join()

    def next_task(self):
        with self.changed:
            while not self.stopping:
                now = time.time()
                timeout = None
                for task in self.tasks.values():
                    if task.mode == "auto" and task.state == "idle":
                        delay = (task.checked or 0) + INTERVAL - now
                        if delay <= 0:
                            task.state = "queued"
                        else:
                            timeout = min(timeout or delay, delay)
                    if task.state == "queued":
                        task.state = "running"
                        task.result = Report()
                        return task
                self.changed.wait(timeout)

    def run(self):
        while task := self.next_task():
            try:
                synchronize(task, self.jobs)
            except OSError:
                task.result.error(
                    "", "同期元のフォルダを開けません。パスと読み取り権限を確認してください。"
                )
            except Exception:
                logger.exception("Directory import failed")
                task.result.error("", "取り込みを中断しました。")
            checked = time.time()
            if task.mode != "once":
                try:
                    with st.db(True) as con:
                        con.execute(
                            "UPDATE sync_sources SET checked=?,result=? WHERE id=?",
                            (checked, st.encode(asdict(task.result)), task.id),
                        )
                except Exception:
                    logger.exception("Could not save directory status")
                    task.result.error("", "同期結果を保存できませんでした。")
            with self.changed:
                task.checked = checked
                task.state = "idle"

    def get(self, key):
        if key not in self.tasks:
            raise HTTPException(404, "同期元が見つかりません。")
        return self.tasks[key]

    def add(self, body):
        path = resolve(body.path)
        name = catalog.folder_name(path.name or "root")
        with self.changed:
            for item in self.tasks.values():
                if item.path == str(path) and (item.mode != "once" or item.state != "idle"):
                    raise HTTPException(409, "登録済みのパスです。下の一覧から同期してください。")
                if item.mode == "once" and body.mode == "once" and item.state != "idle":
                    raise HTTPException(409, "取り込みの完了を待ってください。")
            with st.db(True) as con:
                folder = st.ensure_path(con, body.destination or None, [name])
                task = Task(uuid.uuid4().hex, str(path), folder, body.mode)
                if body.mode != "once":
                    if con.execute(
                        "SELECT 1 FROM sync_sources WHERE folder=?", (folder,)
                    ).fetchone():
                        raise HTTPException(
                            409, "同名の同期先があります。別の取り込み先を選んでください。"
                        )
                    con.execute(
                        "INSERT INTO sync_sources(id,path,folder,automatic) VALUES(?,?,?,?)",
                        (task.id, task.path, task.folder, task.mode == "auto"),
                    )
            for item in list(self.tasks.values()):
                if item.mode == "once" and (body.mode == "once" or item.path == task.path):
                    del self.tasks[item.id]
            self.tasks[task.id] = task
            self.changed.notify()
            return asdict(task)


@router.get("")
def status(request: Request):
    worker = request.app.state.directories
    with worker.changed:
        tasks = [asdict(task) for task in reversed(worker.tasks.values())]
    with st.db() as con:
        return {"tasks": tasks, "version": catalog.version(con)}


@router.post("", status_code=202)
def add(request: Request, body: Import):
    return request.app.state.directories.add(body)


@router.post("/{key}/sync", status_code=202)
def sync(request: Request, key: str):
    worker = request.app.state.directories
    with worker.changed:
        task = worker.get(key)
        if task.state != "idle" or task.mode == "once":
            raise HTTPException(409, "現在は同期を開始できません。")
        task.state = "queued"
        worker.changed.notify()
    return True


@router.post("/{key}/cancel")
def cancel(request: Request, key: str):
    worker = request.app.state.directories
    with worker.changed:
        task = worker.get(key)
        if task.state == "running":
            task.result.cancelled = True
        elif task.state == "queued":
            task.state = "idle"
            task.result = Report(cancelled=True)
            task.checked = time.time()
    return True


class Settings(BaseModel):
    automatic: bool


@router.put("/{key}")
def configure(request: Request, key: str, body: Settings):
    worker = request.app.state.directories
    with worker.changed:
        task = worker.get(key)
        if task.mode == "once":
            raise HTTPException(409, "同期元を登録してください。")
        with st.db(True) as con:
            con.execute("UPDATE sync_sources SET automatic=? WHERE id=?", (body.automatic, key))
        task.mode = "auto" if body.automatic else "manual"
        worker.changed.notify()
    return True


@router.delete("/{key}")
def unlink(request: Request, key: str):
    worker = request.app.state.directories
    with worker.changed:
        if worker.get(key).state != "idle":
            raise HTTPException(409, "同期を中止してから解除してください。")
        with st.db(True) as con:
            con.execute("DELETE FROM sync_sources WHERE id=?", (key,))
        del worker.tasks[key]
    return True
