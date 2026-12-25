"""Build the same bounded, inspectable request for preview, mock and real inference."""

import re
from collections import Counter
from itertools import chain
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from . import storage as store
from .storage import one


class Box(BaseModel):
    model_config = ConfigDict(allow_inf_nan=False)
    p: int = Field(ge=1)
    box: tuple[float, float, float, float]


class Origin(BaseModel):
    type: Literal["doc", "page", "text", "rect"]
    p: int | None = Field(None, ge=1)
    text: str = ""
    boxes: list[Box] = Field(default_factory=list)


class Question(BaseModel):
    q: str = Field(min_length=1, max_length=50000)
    tab: str | None = None
    parent: str | None = None
    origin: Origin | None = None
    scope: Literal["all", "page", "selection"] = "all"
    mode: Literal["mock", "live"] = "mock"
    model: str | None = Field(None, min_length=1, max_length=128)
    effort: str | None = Field(None, min_length=1, max_length=32)
    refs: list[str] = Field(default_factory=list, max_length=20)
    omit: list[str] = Field(default_factory=list)
    confirm: str = ""


def check_origin(o, total):
    if o.type == "doc":
        valid = not o.p and not o.boxes and not o.text
    else:
        valid = o.p and o.p <= total
        if o.type == "page":
            valid = valid and not o.boxes and not o.text
        else:
            valid = valid and o.boxes and o.boxes[0].p == o.p
            valid = valid and all(
                b.p <= total and b.box[0] < b.box[2] and b.box[1] < b.box[3] for b in o.boxes
            )
            if o.type == "text":
                valid = valid and o.text.strip()
            else:
                valid = valid and len(o.boxes) == 1 and not o.text
    if not valid:
        raise HTTPException(422, "質問の起点が不正です。選び直してください。")


def lineage(con, thread, tip):
    chain = []
    while tip:
        row = one(
            con, "SELECT id,role,text,parent FROM messages WHERE thread=? AND id=?", thread, tip
        )
        tip = row.pop("parent")
        chain.append(row)
    return list(reversed(chain))


def resolve(con, doc, req):
    d = store.document(con, doc)
    if req.tab:
        row = one(
            con,
            """SELECT t.id,t.origin,b.tip FROM threads t JOIN tabs b ON t.id=b.thread
                       WHERE t.doc=? AND b.id=?""",
            doc,
            req.tab,
        )
        if req.parent != row["tip"]:
            raise HTTPException(409, "別の画面で会話が更新されました。読み込み直してください。")
        o = Origin.model_validate_json(row["origin"])
        history = lineage(con, row["id"], row["tip"])
    else:
        if not req.origin or req.parent:
            raise HTTPException(422, "質問の対象を指定してください。")
        o = req.origin
        history = []
    check_origin(o, d["total"])
    if (req.scope == "selection" and not o.boxes) or (req.scope == "page" and not o.p):
        raise HTTPException(422, "参照範囲を選び直してください。")
    if not req.q.strip():
        raise HTTPException(422, "質問を入力してください。")
    return d, o, history


def tokens(s):
    s = re.sub(r"\s+", " ", s.lower())
    western = re.findall(r"[a-z][a-z0-9_-]+", s)
    jp = re.findall(r"[\u3040-\u30ff\u3400-\u9fff]+", s)
    return set(western + [word[i : i + 2] for word in jp for i in range(len(word) - 1)])


def page_numbers(text):
    for match in re.finditer(
        r"(?:\bp(?:age)?\.?\s*(\d{1,6})|(\d{1,6})\s*(?:ページ|頁))", text, re.I
    ):
        yield int(match.group(1) or match.group(2))


def ranges(pages):
    runs = []
    for p in sorted(set(pages)):
        if runs and p == runs[-1][1] + 1:
            runs[-1][1] = p
        else:
            runs.append([p, p])
    return "、".join(str(a) if a == b else f"{a}–{b}" for a, b in runs)


def retrieve(con, d, o, req, history, vision):
    doc, total = d["id"], d["total"]
    sources = []
    notes = []
    excerpt = o.text
    if o.type == "rect":
        excerpt = store.region_text(doc, o.p, o.boxes[0].box)
    if o.type in ("text", "rect") and (req.scope != "page" or all(b.p == o.p for b in o.boxes)):
        sources.append(
            {
                "p": o.p,
                "text": excerpt,
                "kind": o.type,
                "boxes": [b.model_dump(mode="json") for b in o.boxes],
                "image": o.type == "rect" and vision,
            }
        )
        if o.type == "rect" and not vision:
            notes.append("文字入力専用の接続です。領域内の抽出文字だけを送信します。")
            if not excerpt and req.scope == "selection":
                raise HTTPException(
                    422, "この領域には文字層がありません。画像対応の接続を設定してください。"
                )
    if req.scope == "selection":
        return sources, notes
    focus = o.p or 1
    main, links = store.page_data(con, doc, focus)
    ranked = [focus]
    used = {focus}

    def include(page):
        if 1 <= page <= total and page not in used:
            used.add(page)
            ranked.append(page)

    if req.scope == "all":
        for p in page_numbers(req.q):
            include(p)
        if re.search(r"前の?ページ|前頁|直前|previous", req.q, re.I):
            include(focus - 1)
        if re.search(r"次の?ページ|次頁|next", req.q, re.I):
            include(focus + 1)
        for p in links + list(page_numbers(excerpt + "\n" + main)):
            include(p)
        terms = tokens(
            req.q
            + "\n"
            + excerpt[:1200]
            + "\n"
            + main[:320]
            + "\n"
            + "\n".join(m["text"] for m in history[-4:] if m["role"] == "user")
        )
        scores = Counter()
        indexed = con.execute("SELECT p,text FROM pages WHERE doc=? ORDER BY p", (doc,))
        # Short manuals may receive their first question before the glossary
        # reaches the index. Read the missing pages on demand only for these.
        pages = indexed
        if total <= 12:
            missing = set(range(1, total + 1)) - {
                r[0] for r in con.execute("SELECT p FROM pages WHERE doc=?", (doc,))
            }
            pages = chain(indexed, ((p, store.page_data(con, doc, p)[0]) for p in sorted(missing)))
        for p, text in pages:
            overlap = tokens(text[:16000]) & terms
            score = len(overlap)
            if re.search(r"用語解説|用語集|glossary", text[:180], re.I):
                score += 6
            if score:
                scores[p] = score
        for p, _ in scores.most_common(6):
            include(p)
        include(focus - 1)
        include(focus + 1)
    whole = o.type == "doc" or re.search("全(文|体|ページ|章)|通読|entire|whole", req.q, re.I)
    if req.scope == "all" and whole:
        for row in con.execute("SELECT p FROM pages WHERE doc=? ORDER BY p", (doc,)):
            include(row[0])
    maxpages = 24 if whole else 5
    budget = 42000
    images = sum(s["image"] for s in sources)
    partial = []
    included = []
    for p in ranked[:maxpages]:
        text = main if p == focus else store.page_data(con, doc, p)[0]
        need_image = (
            not text
            or (p == focus and (o.type == "page" or req.scope == "page"))
            or bool(re.search(r"図|式|導出|グラフ|表|figure|equation", req.q, re.I))
        )
        image = vision and need_image and images < 4
        if not text and not image:
            if p == focus and not vision and not excerpt:
                raise HTTPException(422, "文字層がありません。画像対応の接続を設定してください。")
            continue
        if budget <= 0:
            break
        part = text[: min(budget, 9000)]
        if len(part) < len(text):
            partial.append(p)
        budget -= len(part)
        images += int(image)
        sources.append({"p": p, "kind": "page", "text": part, "image": image, "boxes": []})
        included.append(p)
    if req.scope == "all" and (whole or d["total"] > len(included)):
        indexed = store.progress(con, doc)["indexed"]
        notes.append(f"対象 p.{ranges(included)}（全{total}ページ、索引済み {indexed} ページ）。")
    if partial:
        notes.append(f"p.{ranges(partial)} の抽出文字は一部のみです。")
    return sources, notes


def plan(con, doc, req, config, previewed=None):
    use_codex = req.mode == "live" and config["provider"] == "codex"
    if not use_codex and (req.model or req.effort):
        raise HTTPException(422, "モデルとエフォートの指定は Codex 接続でのみ利用できます。")
    d, o, history = resolve(con, doc, req)
    refs = [
        one(
            con,
            """SELECT m.id,m.role,m.text,m.thread FROM messages m JOIN threads t ON t.id=m.thread
                     WHERE t.doc=? AND m.id=?""",
            doc,
            mid,
        )
        for mid in dict.fromkeys(req.refs)
    ]
    memory = []
    if d["project"]:
        memory = [
            dict(m)
            for m in con.execute(
                "SELECT id,text FROM memories WHERE project=? ORDER BY rowid", (d["project"],)
            )
            if m["id"] not in req.omit
        ]
    # Only freeze the excerpts from the immutable original. Membership, the
    # current branch, references, and model settings are rechecked at send time.
    sources, notes = previewed or retrieve(
        con, d, o, req, history, config["vision"] if req.mode == "live" else True
    )
    return dict(
        doc=doc,
        origin=o.model_dump(mode="json"),
        scope=req.scope,
        q=req.q,
        mode=req.mode,
        provider=config["provider"] if req.mode == "live" else "mock",
        model=(req.model or config["model"]) if req.mode == "live" else "模擬回答",
        effort=(req.effort or config["effort"]) if use_codex else None,
        destination=config["url"] if req.mode == "live" else "端末内のみ",
        history=history,
        refs=refs,
        memory=memory,
        sources=sources,
        notes=notes,
    )
