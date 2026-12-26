"""Library folders, bounded file listings and common filters for library actions."""

from typing import Literal

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, Field

from . import naming
from . import storage as st

router = APIRouter(prefix="/api/library")
COLUMNS = "id,name,folder,total,project"
ACTIVE = "id NOT IN (SELECT doc FROM sync_archive)"
FORMATS = {
    "markdown": "(name LIKE '%.md' OR name LIKE '%.markdown')",
    "html": "(name LIKE '%.htm' OR name LIKE '%.html')",
}
# Extensionless imports in older libraries are PDFs.
FORMATS["pdf"] = "NOT (" + " OR ".join(FORMATS.values()) + ")"


def version(con):
    return con.execute("SELECT version FROM catalog_version WHERE id=1").fetchone()[0]


def check_version(con, expected):
    if version(con) != expected:
        raise HTTPException(409, "文書一覧が変わりました。更新して対象を確認してください。")


def folder_name(name):
    return naming.filename(name, "")


def parts(path):
    if path.count("/") >= 32:
        raise HTTPException(422, "一度に作成できるフォルダは32階層までです。")
    return [folder_name(part) for part in path.split("/")]


def folders(con):
    rows = con.execute("""
        WITH RECURSIVE tree(id,parent,name,path) AS (
          SELECT id,parent,name,name FROM folders WHERE parent IS NULL
          UNION ALL
          SELECT f.id,f.parent,f.name,t.path||'/'||f.name FROM folders f JOIN tree t ON f.parent=t.id
        )
        SELECT *, (SELECT count(*) FROM documents WHERE folder=tree.id) AS count
        FROM tree ORDER BY path COLLATE NOCASE
    """)
    return [dict(r) for r in rows]


class Scope(BaseModel):
    # Old copies stay addressable by ID, outside normal listings and group requests.
    folder: str = Field(default="all", max_length=32)
    q: str = Field(default="", max_length=256)
    format: Literal["", "pdf", "markdown", "html"] = ""

    def where(self):
        clauses, args = [ACTIVE], []
        if self.folder == "":
            clauses.append("folder IS NULL")
        elif self.folder == "archive":
            clauses = ["id IN (SELECT doc FROM sync_archive)"]
        elif self.folder != "all":
            clauses.append("""folder IN (WITH RECURSIVE subtree(id) AS (
              SELECT id FROM folders WHERE id=?
              UNION ALL SELECT f.id FROM folders f JOIN subtree s ON f.parent=s.id
            ) SELECT id FROM subtree)""")
            args.append(self.folder)
        if self.format:
            clauses.append(FORMATS[self.format])
        for term in self.q.split():
            clauses.append("(instr(lower(name),lower(?)) OR instr(lower(project),lower(?)))")
            args.extend([term, term])
        return " WHERE " + " AND ".join(clauses), args


class Selection(Scope):
    version: int
    ids: list[str] | None = Field(default=None, min_length=1)
    exclude: list[str] | None = None

    def documents(self, con):
        check_version(con, self.version)
        where, args = self.where()
        if self.ids is not None:
            where += " AND id IN (SELECT value FROM json_each(?))"
            args.append(st.encode(self.ids))
        if self.exclude:
            where += " AND id NOT IN (SELECT value FROM json_each(?))"
            args.append(st.encode(self.exclude))
        rows = [
            st.describe(row)
            for row in con.execute(f"SELECT {COLUMNS} FROM documents{where} ORDER BY id", args)
        ]
        if not rows or (self.ids is not None and len(rows) != len(self.ids)):
            raise HTTPException(409, "対象の文書を選び直してください。")
        return rows


@router.get("/files")
def listing(
    folder: str = Query("all", max_length=32),
    q: str = Query("", max_length=256),
    format: Literal["", "pdf", "markdown", "html"] = "",
    sort: Literal["recent", "name", "pages"] = "recent",
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=100),
):
    where, args = Scope(folder=folder, q=q, format=format).where()
    order = {"recent": "opened DESC", "name": "name COLLATE NOCASE", "pages": "total DESC"}[sort]
    columns = COLUMNS
    if folder == "archive":
        columns += """, (SELECT location FROM sync_archive WHERE doc=id) AS location,
                        (SELECT archived FROM sync_archive WHERE doc=id) AS archived"""
        if sort == "recent":
            order = "archived DESC"
    with st.db() as con:
        count, pages = con.execute(
            "SELECT count(*),coalesce(sum(total),0) FROM documents" + where, args
        ).fetchone()
        rows = con.execute(
            f"SELECT {columns} FROM documents{where} ORDER BY {order},id LIMIT ? OFFSET ?",
            (*args, limit, offset),
        )
        return dict(
            docs=[st.describe(r) for r in rows], count=count, pages=pages, version=version(con)
        )


@router.post("/lookup")
def lookup(ids: list[str]):
    with st.db() as con:
        return [
            st.describe(row)
            for row in con.execute(
                f"SELECT {COLUMNS} FROM documents WHERE id IN (SELECT value FROM json_each(?))",
                (st.encode(ids),),
            )
        ]


class Folder(BaseModel):
    name: str
    parent: str | None = None


def check_name(con, name, parent, current=None):
    name = folder_name(name)
    row = con.execute(
        "SELECT id FROM folders WHERE ifnull(parent,'')=? AND name=?", (parent or "", name)
    ).fetchone()
    if row and row[0] != current:
        raise HTTPException(409, "同じ場所に同名のフォルダがあります。")
    return name


@router.post("/folders")
def create(body: Folder):
    with st.db(True) as con:
        name = check_name(con, body.name, body.parent)
        return {"id": st.ensure_path(con, body.parent or None, [name])}


@router.put("/folders/{folder}")
def rename(folder: str, body: Folder):
    with st.db(True) as con:
        row = st.one(con, "SELECT parent FROM folders WHERE id=?", folder)
        name = check_name(con, body.name, row["parent"], folder)
        con.execute("UPDATE folders SET name=? WHERE id=?", (name, folder))
    return True


@router.delete("/folders/{folder}")
def remove(folder: str):
    with st.db(True) as con:
        if con.execute("SELECT 1 FROM sync_sources WHERE folder=?", (folder,)).fetchone():
            raise HTTPException(409, "「パスで取り込み・同期」で同期を解除してください。")
        if con.execute(
            "SELECT 1 FROM folders WHERE parent=? UNION ALL SELECT 1 FROM documents WHERE folder=?",
            (folder, folder),
        ).fetchone():
            raise HTTPException(409, "空のフォルダだけ削除できます。")
        con.execute("DELETE FROM folders WHERE id=?", (folder,))
    return True


class Move(BaseModel):
    selection: Selection
    destination: str | None


@router.post("/move")
def move(body: Move):
    with st.db(True) as con:
        rows = body.selection.documents(con)
        target = st.ensure_path(con, body.destination or None, ())
        con.executemany(
            "UPDATE documents SET folder=? WHERE id=?",
            [
                (target, d["id"])
                for d in rows
                if d["folder"] != target or body.selection.folder == "archive"
            ],
        )
        return {"count": len(rows)}
