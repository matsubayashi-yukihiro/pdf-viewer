"""Local files, short SQLite transactions and a resumable page index."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
import subprocess
import tempfile
import threading
import time
import uuid
import weakref
from contextlib import contextmanager
from pathlib import Path

import pymupdf as pdf
from fastapi import HTTPException

from . import APP_NAME, markup, sections

ROOT = Path(__file__).resolve().parents[1]
HOME = Path(os.environ.get("FOLIO_HOME", ROOT / ".folio")).resolve()
HTML_CREATOR = f"{APP_NAME} HTML v2 (Chromium)"
MARKDOWN_CREATOR = f"{APP_NAME} Markdown v1 (KaTeX)"
STORY_CREATOR = f"{APP_NAME} Markdown v1 (MuPDF Story)"
# The app rename did not change pagination. Keep existing pages and anchors.
HTML_LAYOUTS = {HTML_CREATOR, "Folio HTML v2 (Chromium)"}
MARKDOWN_LAYOUTS = {MARKDOWN_CREATOR, STORY_CREATOR, "Folio Markdown v1 (KaTeX)"}
FORMATS = {
    ".pdf": "pdf",
    ".html": "html",
    ".htm": "html",
    ".md": "markdown",
    ".markdown": "markdown",
}
# MuPDF objects must not be used concurrently in the same process.
PDF_LOCK = threading.Lock()
SCHEMA = """
CREATE TABLE IF NOT EXISTS documents(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, total INTEGER NOT NULL, opened REAL NOT NULL,
 project TEXT NOT NULL DEFAULT '', view TEXT NOT NULL DEFAULT '{}');
CREATE TABLE IF NOT EXISTS pages(
 doc TEXT REFERENCES documents, p INTEGER, text TEXT, links TEXT, PRIMARY KEY(doc,p));
CREATE TABLE IF NOT EXISTS plots(id TEXT PRIMARY KEY, png BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS layouts(
 doc TEXT REFERENCES documents, p INTEGER, visual INTEGER, blocks TEXT, extra TEXT,
 PRIMARY KEY(doc,p));
CREATE TABLE IF NOT EXISTS outlines(
 doc TEXT PRIMARY KEY REFERENCES documents, items TEXT, structured INTEGER);
CREATE TABLE IF NOT EXISTS threads(
 id TEXT PRIMARY KEY, doc TEXT REFERENCES documents, origin TEXT NOT NULL,
 title TEXT NOT NULL, active TEXT, updated REAL NOT NULL);
CREATE TABLE IF NOT EXISTS messages(
 id TEXT PRIMARY KEY, thread TEXT REFERENCES threads, parent TEXT REFERENCES messages,
 role TEXT NOT NULL, text TEXT NOT NULL, trace TEXT NOT NULL, tab TEXT NOT NULL,
 saved INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS tabs(
 id TEXT PRIMARY KEY, thread TEXT REFERENCES threads, number INTEGER, tip TEXT REFERENCES messages,
 fork TEXT REFERENCES messages, source TEXT, label TEXT NOT NULL, UNIQUE(thread,number));
CREATE TABLE IF NOT EXISTS refs(
 message TEXT REFERENCES messages, target TEXT REFERENCES messages, PRIMARY KEY(message,target));
CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY, project TEXT NOT NULL, text TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS by_document ON threads(doc);
CREATE INDEX IF NOT EXISTS by_thread ON messages(thread);
CREATE TABLE IF NOT EXISTS folders(
 id TEXT PRIMARY KEY, parent TEXT REFERENCES folders, name TEXT NOT NULL COLLATE NOCASE);
CREATE UNIQUE INDEX IF NOT EXISTS folder_names ON folders(ifnull(parent,''),name);
CREATE INDEX IF NOT EXISTS by_parent ON folders(parent);
CREATE TABLE IF NOT EXISTS sync_sources(
 id TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE, folder TEXT NOT NULL UNIQUE REFERENCES folders,
 automatic INTEGER NOT NULL, checked REAL, result TEXT);
CREATE TABLE IF NOT EXISTS sync_files(
 source TEXT REFERENCES sync_sources ON DELETE CASCADE, relative TEXT NOT NULL,
 stamp TEXT NOT NULL, doc TEXT NOT NULL REFERENCES documents, placed TEXT,
 PRIMARY KEY(source,relative));
CREATE INDEX IF NOT EXISTS by_sync_document ON sync_files(doc);
CREATE TABLE IF NOT EXISTS sync_archive(
 doc TEXT PRIMARY KEY REFERENCES documents, location TEXT NOT NULL, archived REAL NOT NULL);
CREATE TABLE IF NOT EXISTS library_threads(id TEXT PRIMARY KEY, title TEXT, updated REAL);
CREATE TABLE IF NOT EXISTS library_turns(
 id TEXT PRIMARY KEY, thread TEXT REFERENCES library_threads, question TEXT, answer TEXT,
 trace TEXT, files TEXT, applied INTEGER DEFAULT 0, created TEXT REFERENCES documents);
CREATE INDEX IF NOT EXISTS library_history ON library_turns(thread);
CREATE TABLE IF NOT EXISTS library_forks(
 thread TEXT PRIMARY KEY REFERENCES library_threads, root TEXT NOT NULL REFERENCES library_threads,
 parent TEXT NOT NULL REFERENCES library_turns, question_only INTEGER NOT NULL,
 number INTEGER NOT NULL, UNIQUE(root,number));
CREATE TABLE IF NOT EXISTS catalog_version(id INTEGER PRIMARY KEY, version INTEGER);
INSERT OR IGNORE INTO catalog_version VALUES(1,0);
"""
# Opening a tab or updating the index does not change the set of files
# displayed to the user. Only invalidate a group request on catalog changes.
CATALOG_SCHEMA = """
CREATE INDEX IF NOT EXISTS by_folder ON documents(folder);
CREATE INDEX IF NOT EXISTS by_opened ON documents(opened DESC,id);
CREATE INDEX IF NOT EXISTS by_name ON documents(name COLLATE NOCASE,id);
CREATE TRIGGER IF NOT EXISTS added_file AFTER INSERT ON documents BEGIN
 UPDATE catalog_version SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS changed_file AFTER UPDATE OF folder,name,total,project ON documents BEGIN
 UPDATE catalog_version SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS restore_file AFTER UPDATE OF folder ON documents BEGIN
 DELETE FROM sync_archive WHERE doc=NEW.id;
END;
CREATE TRIGGER IF NOT EXISTS added_folder AFTER INSERT ON folders BEGIN
 UPDATE catalog_version SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS changed_folder AFTER UPDATE ON folders BEGIN
 UPDATE catalog_version SET version=version+1;
END;
CREATE TRIGGER IF NOT EXISTS removed_folder AFTER DELETE ON folders BEGIN
 UPDATE catalog_version SET version=version+1;
END;
"""


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


@contextmanager
def db(write=False):
    con = sqlite3.connect(HOME / "library.sqlite", timeout=15)
    con.row_factory = sqlite3.Row
    try:
        con.execute("PRAGMA foreign_keys=ON")
        with con:
            con.execute("BEGIN IMMEDIATE" if write else "BEGIN")
            yield con
    finally:
        con.close()


def init():
    HOME.mkdir(mode=0o700, parents=True, exist_ok=True)
    with db() as con:
        con.commit()
        con.execute("PRAGMA journal_mode=WAL")
        con.executescript(SCHEMA)
        if "folder" not in {row[1] for row in con.execute("PRAGMA table_info(documents)")}:
            con.execute("ALTER TABLE documents ADD COLUMN folder TEXT REFERENCES folders")
        con.executescript(CATALOG_SCHEMA)
    # External-content FTS adds an inverted index without copying the page text.
    # Build once for existing libraries. Updating a rendered document deletes
    # its old pages before inserting new ones.
    with db(True) as con:
        if not has_page_search(con):
            try:
                con.execute("""CREATE VIRTUAL TABLE page_terms USING fts5(
                    text, content='pages', content_rowid='rowid', tokenize='trigram')""")
            except sqlite3.OperationalError as exc:
                if "no such module" not in str(exc) and "no such tokenizer" not in str(exc):
                    raise
                return  # Older SQLite builds still support literal substring search.
            con.execute("INSERT INTO page_terms(page_terms) VALUES('rebuild')")
            con.execute("""CREATE TRIGGER index_page AFTER INSERT ON pages BEGIN
                INSERT INTO page_terms(rowid,text) VALUES(new.rowid,new.text);
            END""")
            con.execute("""CREATE TRIGGER forget_page AFTER DELETE ON pages BEGIN
                INSERT INTO page_terms(page_terms,rowid,text) VALUES('delete',old.rowid,old.text);
            END""")
            con.execute("""CREATE TRIGGER change_page AFTER UPDATE OF text ON pages BEGIN
                INSERT INTO page_terms(page_terms,rowid,text) VALUES('delete',old.rowid,old.text);
                INSERT INTO page_terms(rowid,text) VALUES(new.rowid,new.text);
            END""")


def has_page_search(con):
    return con.execute("SELECT 1 FROM sqlite_master WHERE name='page_terms'").fetchone() is not None


def one(con, sql, *args):
    row = con.execute(sql, args).fetchone()
    if row is None:
        raise HTTPException(404, "指定したデータが見つかりません。")
    return dict(row)


def describe(row):
    # Older libraries contain only PDFs, including some without an extension.
    suffix = Path(row["name"]).suffix
    if suffix.lower() not in FORMATS:
        suffix = ".pdf"
    return {**row, "format": FORMATS[suffix.lower()], "extension": suffix}


def document(con, doc):
    row = describe(one(con, "SELECT * FROM documents WHERE id=?", doc))
    row["view"] = json.loads(row["view"])
    return row


def path(doc):
    return HOME / f"{doc}.pdf"


def original_path(doc, kind):
    return path(doc).with_suffix({"pdf": ".pdf", "markdown": ".md", "html": ".html"}[kind])


def prepare_pages(source, kind, folder, *, markdown=None):
    if kind == "pdf":
        try:
            with PDF_LOCK, pdf.open(source) as file:
                if not file.is_pdf or not file.page_count or file.needs_pass:
                    raise ValueError()
                return source, file.page_count
        except Exception as exc:
            raise HTTPException(
                422, "PDFを開けません。破損やパスワード保護をご確認ください。"
            ) from exc

    pages = Path(folder) / "pages.pdf"
    try:
        total = None
        if kind == "html":
            markup.render_html(source, pages)
        else:
            html, has_math = markdown or markup.markdown_html(source)
            if not has_math:
                try:
                    with PDF_LOCK:
                        total = markup.render_markdown(html, pages, STORY_CREATOR)
                except markup.PaginationError:
                    pass  # Story can repeat the same table rows at a page break.
            if total is None:
                markup.print_markdown(html, pages)
        if total is None:
            with PDF_LOCK, pdf.open(pages) as file:
                total = file.page_count
                if not 1 <= total <= 2000:
                    raise markup.PaginationError
                if not any(page.get_bboxlog() for page in file):
                    raise ValueError("No visible content")
                creator = HTML_CREATOR if kind == "html" else MARKDOWN_CREATOR
                file.set_metadata({**file.metadata, "creator": creator})
                file.saveIncr()
    except markup.BrowserUnavailable as exc:
        raise HTTPException(
            503,
            "印刷用のChromiumを起動できません。READMEの「開ける文書」で導入方法をご確認ください。",
        ) from exc
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(422, "ページ作成がタイムアウトしました。") from exc
    except UnicodeDecodeError as exc:
        raise HTTPException(422, "文字コードを読み取れません。UTF-8で保存してください。") from exc
    except markup.PaginationError as exc:
        raise HTTPException(
            422, "ページに収まらない要素があるか、文書が2,000ページを超えています。"
        ) from exc
    except Exception as exc:
        raise HTTPException(
            422, "文書を開けません。表示できる本文や画像があるか確認してください。"
        ) from exc
    pages.chmod(0o600)
    return pages, total


def upgrade_html():
    """Refresh outdated HTML layouts before starting the index worker."""
    with db() as con:
        docs = con.execute(
            """SELECT id FROM documents d WHERE (name LIKE '%.html' OR name LIKE '%.htm')
               AND NOT EXISTS (SELECT 1 FROM threads WHERE doc=d.id)"""
        ).fetchall()
    for row in docs:
        doc = row["id"]
        target = path(doc)
        source = target.with_suffix(".html")
        if not source.is_file():
            continue
        try:
            with PDF_LOCK, pdf.open(target) as old:
                creator = old.metadata["creator"]
                if creator in HTML_LAYOUTS:
                    continue
                old_toc = old.get_toc()
            # The previous Chromium layout only changed for documents with MathML.
            font_update = creator == "Chromium"
            if font_update and "<math" not in markup.decode(source.read_bytes(), "html").lower():
                continue
            _reflow(doc, "html", old_toc, font_update)
        except Exception:
            logging.exception("Could not refresh HTML pages for %s", doc)


# Legacy plain pages stay byte-for-byte intact. Source paths are content-addressed,
# so a negative TeX check is reusable for subsequent PDF range requests.
_plain_legacy_markdown: set[Path] = set()


def upgrade_markdown(doc):
    """Rebuild older TeX notes on first open, without blocking library startup."""
    with db() as con:
        if not con.execute(
            """SELECT 1 FROM documents WHERE id=? AND (name LIKE '%.md' OR name LIKE '%.markdown')
               AND NOT EXISTS (SELECT 1 FROM threads WHERE doc=documents.id)""",
            (doc,),
        ).fetchone():
            return False
    source = original_path(doc, "markdown")
    if source in _plain_legacy_markdown or not source.is_file():
        return False
    try:
        with PDF_LOCK, pdf.open(path(doc)) as old:
            if old.metadata["creator"] in MARKDOWN_LAYOUTS:
                return False
        html, has_math = markup.markdown_html(source)
        if not has_math:
            _plain_legacy_markdown.add(source)
            return False
        # Avoid replacing pages underneath the indexer or another open request.
        with _layout_lock(doc):
            with PDF_LOCK, pdf.open(path(doc)) as old:
                if old.metadata["creator"] in MARKDOWN_LAYOUTS:
                    return False
                old_toc = old.get_toc()
            return _reflow(doc, "markdown", old_toc, True, markdown=(html, has_math))
    except Exception:
        logging.exception("Could not refresh Markdown pages for %s", doc)
        return False


def _reflow(doc, kind, old_toc, preserve_offset, *, markdown=None):
    source = original_path(doc, kind)
    target = path(doc)
    with tempfile.TemporaryDirectory(dir=HOME) as folder:
        pages, total = prepare_pages(source, kind, folder, markdown=markdown)
        with PDF_LOCK, pdf.open(pages) as new:
            headings = {}
            for _, title, page, dest in new.get_toc(simple=False):
                if page > 0 and dest.get("to"):
                    bounds = new[page - 1].rect
                    headings[title] = (page, bounds.width / 2, bounds.height - dest["to"].y)
        with db(True) as con:
            # A thread's page numbers and boxes must stay attached to the
            # exact original layout. Never silently move those anchors.
            if con.execute("SELECT 1 FROM threads WHERE doc=?", (doc,)).fetchone():
                return False
            view = document(con, doc)["view"]
            # For a font change, retain the offset within the section.
            # Older Story layouts need to restart at the heading itself.
            position = view.pop("position", None)
            if isinstance(position, dict) and isinstance(position.get("page"), int):
                for _, title, page in reversed(old_toc):
                    if page <= position["page"] and title in headings:
                        number, x, y = headings[title]
                        if preserve_offset:
                            position["page"] += number - page
                        else:
                            position.update(page=number, x=x, y=y)
                            view["position"] = position
                        break
                if preserve_offset:
                    position["page"] = max(1, min(position["page"], total))
                    view["position"] = position
            con.execute(
                "UPDATE documents SET total=?,view=? WHERE id=?", (total, encode(view), doc)
            )
            con.execute("DELETE FROM pages WHERE doc=?", (doc,))
            con.execute("DELETE FROM layouts WHERE doc=?", (doc,))
            con.execute("DELETE FROM outlines WHERE doc=?", (doc,))
            pages.replace(target)
    return True


def ensure_path(con, parent, parts):
    """Resolve validated library folder names, never filesystem paths."""
    if parent:
        one(con, "SELECT id FROM folders WHERE id=?", parent)
    for part in parts:
        row = con.execute(
            "SELECT id FROM folders WHERE ifnull(parent,'')=? AND name=?", (parent or "", part)
        ).fetchone()
        if row:
            parent = row[0]
        else:
            child = uuid.uuid4().hex
            con.execute("INSERT INTO folders VALUES(?,?,?)", (child, parent, part))
            parent = child
    return parent


def import_document(
    stream, name, *, destination=None, subfolders=(), on_create=None, on_import=None
):
    name = Path(name).name
    suffix = Path(name).suffix.lower()
    kind = FORMATS.get(suffix)
    # Older versions also accepted valid PDFs dropped without a .pdf suffix.
    if not kind and stream.read(5) == b"%PDF-":
        stream.seek(0)
        kind, suffix = "pdf", ".pdf"
    if not kind:
        raise HTTPException(
            422, "PDF、HTML（.html、.htm）、Markdown（.md、.markdown）を選んでください。"
        )
    # Preserve existing PDF IDs. Text with identical bytes can be rendered
    # differently as Markdown and HTML, so namespace its hash by format.
    digest = hashlib.sha256()
    if kind != "pdf":
        digest.update(kind.encode() + b"\0")
    with tempfile.TemporaryDirectory(dir=HOME) as folder:
        source = Path(folder) / ("source" + suffix)
        with source.open("wb") as tmp:
            source.chmod(0o600)
            while chunk := stream.read(1024 * 1024):
                tmp.write(chunk)
                digest.update(chunk)
        doc = digest.hexdigest()
        target = path(doc)
        original = original_path(doc, kind)
        # Reuse the exact pages to which existing selections refer. Recheck
        # identity inside the write transaction in case another import won.
        prepared = None
        if target.is_file() and original.is_file():
            with db() as con:
                exists = con.execute("SELECT 1 FROM documents WHERE id=?", (doc,)).fetchone()
        else:
            exists = False
        if not exists:
            prepared = prepare_pages(source, kind, folder)
        with db(True) as con:
            exists = con.execute("SELECT 1 FROM documents WHERE id=?", (doc,)).fetchone()
            if on_create and exists:
                raise HTTPException(409, "同じ内容の文書が既にあります。新規作成を中止しました。")
            placed = not exists or bool(
                con.execute("SELECT 1 FROM sync_archive WHERE doc=?", (doc,)).fetchone()
            )
            if placed:
                folder_id = ensure_path(con, destination, subfolders)
                if exists:
                    con.execute(
                        "UPDATE documents SET name=?,folder=?,opened=? WHERE id=?",
                        (name, folder_id, time.time(), doc),
                    )
                else:
                    con.execute(
                        "INSERT INTO documents(id,name,total,opened,folder) VALUES(?,?,?,?,?)",
                        (doc, name, prepared[1], time.time(), folder_id),
                    )
            elif not on_import:
                con.execute("UPDATE documents SET opened=? WHERE id=?", (time.time(), doc))
            result = document(con, doc)
            if on_create:
                on_create(con, result)
            if on_import:
                on_import(con, result, placed)
            if prepared:
                if original != target and not original.exists():
                    source.replace(original)
                if not target.exists():
                    prepared[0].replace(target)
            return result


def extract(page):
    text = page.get_text("text", sort=True).strip()
    links = sorted(
        {
            link["page"] + 1
            for link in page.get_links()
            if link["kind"] in (pdf.LINK_GOTO, pdf.LINK_NAMED) and link.get("page", -1) >= 0
        }
    )
    return text, links


def page_data(con, doc, p):
    row = con.execute("SELECT text,links FROM pages WHERE doc=? AND p=?", (doc, p)).fetchone()
    if row:
        return row["text"], json.loads(row["links"])
    with PDF_LOCK, pdf.open(path(doc)) as file:
        return extract(file[p - 1])


def layout(page, text, kind):
    # MuPDF block order and unrotated top-left coordinates, in points.
    blocks = [
        [*[round(x, 2) for x in b[:4]], b[4].strip()]
        for b in page.get_text("blocks", sort=True, flags=0)
        if b[4].strip()
    ]
    visual = (
        not text
        or bool(
            re.search(
                r"[∫∂∇∑∏√≃≈≤≥∈∞\U0001d400-\U0001d7ff]|\w\s*=\s*\S|(?:図|表|figure|table)\s*\d",
                text,
                re.I,
            )
        )
        or bool(page.get_images())
    )
    extra = []
    drawings = page.get_cdrawings()
    if kind != "html" and drawings:
        visual = True
        # Limit expensive table detection to possible ruled grids.
        if sum(len(d["items"]) for d in drawings) >= 4:
            try:
                for table in page.find_tables(strategy="lines_strict").tables:
                    if table.row_count >= 2 and table.col_count >= 2:
                        extra.append({"table": table.extract()})
            except Exception:
                logging.debug("Table geometry unavailable", exc_info=True)
    elif kind == "html" and len(drawings) > 6:
        visual = True
    return visual, blocks, extra


def read_pages(con, d, numbers, *, coordinates=False, original=False):
    """Search the index, or open the imported PDF itself for an original-file read."""
    doc = d["id"]
    if original and d["format"] != "pdf":
        raise ValueError("Original PDF required")
    file = None
    try:
        for p in numbers:
            row = None
            if not original:
                row = con.execute(
                    """SELECT text,links,visual,extra,CASE WHEN ? THEN blocks END
                       FROM pages LEFT JOIN layouts USING(doc,p) WHERE doc=? AND p=?""",
                    (coordinates, doc, p),
                ).fetchone()
            geometry = {}
            if row and row[2] is not None:
                text, links = row[0], json.loads(row[1])
                visual, extra = bool(row[2]), json.loads(row[3])
                blocks = json.loads(row[4]) if coordinates else []
            else:
                with PDF_LOCK:
                    if file is None:
                        file = pdf.open(path(doc))
                    page = file[p - 1]
                    text, links = extract(page)
                    visual, blocks, extra = layout(page, text, d["format"])
                    if original:
                        geometry = {
                            "size": [page.cropbox.width, page.cropbox.height],
                            "rotation": page.rotation,
                        }
            yield dict(
                p=p,
                text=text,
                links=links,
                visual=visual,
                extra=extra,
                blocks=blocks if coordinates else [],
                **geometry,
            )
    finally:
        if file is not None:
            with PDF_LOCK:
                file.close()


def outline(con, d):
    doc, total = d["id"], d["total"]
    cached = con.execute("SELECT items FROM outlines WHERE doc=?", (doc,)).fetchone()
    if cached:
        return json.loads(cached[0])
    with PDF_LOCK, pdf.open(path(doc)) as file:
        toc = file.get_toc(simple=False)
    entries, bottoms = [], {}
    for level, title, p, dest in toc:
        if dest.get("kind") != pdf.LINK_GOTO or not 1 <= p <= total:
            continue
        pos = dest.get("to")
        shared = False
        # PyMuPDF uses a one-inch offset when there is no explicit position.
        if isinstance(pos, pdf.Point) and pos.y > 0 and pos.y != 72:
            # A bookmark midway through a page can follow the previous
            # section's last paragraph. Use its actual text block boundaries.
            if p not in bottoms:
                blocks = next(read_pages(con, d, [p], coordinates=True))["blocks"]
                bottoms[p] = min((b[3] for b in blocks if b[4]), default=float("inf"))
            shared = bottoms[p] < pos.y
        entries.append((level, title, p, shared))
    items = sections.build(entries, total)
    if items:
        return items
    pages = ((row["p"], row["text"]) for row in read_pages(con, d, range(1, total + 1)))
    return sections.build(sections.headings(pages), total, inferred=True)


def html_structure(doc, stop):
    """Resolve print destinations on a disposable copy. Never move an existing anchor."""
    source = path(doc).with_suffix(".html")
    if not source.exists():
        return {}
    if not re.search(r"<(?:math|table)\b", markup.decode(source.read_bytes(), "html"), re.I):
        return {}
    with tempfile.TemporaryDirectory(dir=HOME) as folder:
        probe = Path(folder) / "destinations.pdf"
        entries = markup.render_html(source, probe, structure=True)
        with PDF_LOCK:
            original = pdf.open(path(doc))
            copy = pdf.open(probe)
        try:
            with PDF_LOCK:
                if len(copy) != len(original):
                    return {}
                names, count = copy.resolve_names(), len(copy)
            result = {}
            table_page = None
            for entry in entries:
                target = names.get(entry.pop("id"))
                if not target or not 0 <= target["page"] < count:
                    continue
                p = target["page"] + 1
                extra = result.setdefault(p, [])
                if "latex" in entry:
                    extra.append(entry)
                else:
                    if entry["table"] or p != table_page:
                        table_page, rows = p, []
                        extra.append({"table": rows})
                    rows.append(entry["cells"])
            for p in result:
                if stop and stop.is_set():
                    return {}
                with PDF_LOCK:
                    if copy[p - 1].get_text() != original[p - 1].get_text():
                        return {}
            return result
        finally:
            with PDF_LOCK:
                original.close()
                copy.close()


_layout_locks = weakref.WeakValueDictionary()
_layout_guard = threading.Lock()


def _layout_lock(doc):
    with _layout_guard:
        return _layout_locks.setdefault(doc, threading.Lock())


def index(doc, stop=None):
    with _layout_lock(doc):
        _index(doc, stop)


def _index(doc, stop):
    """Commit between pages, also backfilling the layouts of existing libraries."""
    with db() as con:
        d = document(con, doc)
        done = {
            r[0]
            for r in con.execute(
                "SELECT p FROM pages JOIN layouts USING(doc,p) WHERE doc=?", (doc,)
            )
        }
        if (
            len(done) == d["total"]
            and con.execute("SELECT 1 FROM outlines WHERE doc=?", (doc,)).fetchone()
        ):
            return
    with PDF_LOCK:
        file = pdf.open(path(doc))
    try:
        for p in range(1, d["total"] + 1):
            if stop and stop.is_set():
                return
            if p in done:
                continue
            with PDF_LOCK:
                try:
                    text, links = extract(file[p - 1])
                except Exception:
                    text, links = "", []
                try:
                    visual, blocks, extra = layout(file[p - 1], text, d["format"])
                except Exception:
                    visual, blocks, extra = True, [], []
            with db(True) as con:
                con.execute(
                    "INSERT OR IGNORE INTO pages VALUES(?,?,?,?)", (doc, p, text, encode(links))
                )
                con.execute(
                    "INSERT OR IGNORE INTO layouts VALUES(?,?,?,?,?)",
                    (doc, p, visual, encode(blocks), encode(extra)),
                )
            if stop:
                stop.wait(0.008)
    finally:
        with PDF_LOCK:
            file.close()
    with db() as con:
        items = outline(con, d)
    enriched = {}
    if d["format"] == "html":
        try:
            enriched = html_structure(doc, stop)
        except Exception:
            logging.warning("Structured HTML unavailable for %s", doc, exc_info=True)
    if stop and stop.is_set():
        return
    with db(True) as con:
        for p, extra in enriched.items():
            con.execute(
                "UPDATE layouts SET visual=1,extra=? WHERE doc=? AND p=?", (encode(extra), doc, p)
            )
        con.execute(
            "INSERT OR REPLACE INTO outlines VALUES(?,?,?)", (doc, encode(items), bool(enriched))
        )


def clip(page, box):
    # Raw bottom-left PDF coordinates -> unrotated top-left crop space.
    # page.transformation_matrix uses a simplified origin on rotated pages.
    rotation = page.rotation
    try:
        if rotation:
            page.set_rotation(0)
        result = pdf.Rect(box) * page.transformation_matrix
        result &= page.rect
    finally:
        if rotation:
            page.set_rotation(rotation)
    if result.is_empty or result.is_infinite:
        raise HTTPException(422, "選択範囲がページの外にあります。")
    return result


def render(doc, p, box=None, size=1600):
    with PDF_LOCK, pdf.open(path(doc)) as file:
        page = file[p - 1]
        area = clip(page, box) * page.rotation_matrix if box else page.rect
        scale = min(5, size / max(1, area.width, area.height))
        return page.get_pixmap(matrix=pdf.Matrix(scale, scale), clip=area, alpha=False).tobytes(
            "png"
        )


def region_text(doc, p, box):
    with PDF_LOCK, pdf.open(path(doc)) as file:
        page = file[p - 1]
        return page.get_text("text", clip=clip(page, box), sort=True).strip()


def progress(con, doc):
    row = con.execute("SELECT count(*), sum(text='') FROM pages WHERE doc=?", (doc,)).fetchone()
    empty = (
        [r[0] for r in con.execute("SELECT p FROM pages WHERE doc=? AND text=''", (doc,))]
        if row[1]
        else []
    )
    ready = con.execute("SELECT structured FROM outlines WHERE doc=?", (doc,)).fetchone()
    return {"indexed": row[0], "noText": empty, "ready": bool(ready)}


def threads(con, doc):
    rows = [
        dict(r)
        for r in con.execute("SELECT * FROM threads WHERE doc=? ORDER BY updated DESC", (doc,))
    ]
    for t in rows:
        t["origin"] = json.loads(t["origin"])
        t["tabs"] = [
            dict(x)
            for x in con.execute("SELECT * FROM tabs WHERE thread=? ORDER BY number", (t["id"],))
        ]
        messages = {}
        for row in con.execute("SELECT * FROM messages WHERE thread=? ORDER BY rowid", (t["id"],)):
            m = dict(row)
            m["trace"] = json.loads(m["trace"])
            messages[m["id"]] = m
        t["messages"] = list(messages.values())
    return rows
