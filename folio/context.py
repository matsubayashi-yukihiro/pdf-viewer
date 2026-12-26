"""Build the same bounded, inspectable request for preview, mock and real inference."""

import json
import re
from collections import Counter
from typing import Literal

from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field

from . import sections
from . import storage as store
from .batches import MAX_IMAGES, cost, partition, ranges, supplement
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
    scope: Literal["all", "search", "page", "selection"] = "all"
    section: int | None = Field(None, ge=0)
    current: int | None = Field(None, ge=1)
    reset: bool = False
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


def prior_target(con, history):
    if not history:
        return None
    # The tip can be a question (fork before its answer) or an answer. Never
    # borrow the latest message in a thread, which could be on a different tab.
    row = one(con, "SELECT trace FROM messages WHERE id=?", history[-1]["id"])
    return json.loads(row["trace"]).get("target")


def resolve_target(con, d, o, req, history, *, lookup_tools=False):
    total = d["total"]
    if req.scope in ("page", "selection"):
        return {"kind": req.scope, "pages": [o.p]}
    previous = None if req.reset else prior_target(con, history)
    q = sections.normalize(req.q)
    position = d["view"].get("position")
    current = req.current or o.p or (position.get("page") if isinstance(position, dict) else 1)
    if not isinstance(current, int) or not 1 <= current <= total:
        current = 1
    selected = []
    if req.section is not None:
        items = store.outline(con, d)
        if req.section >= len(items):
            raise HTTPException(422, "目次から対象を選び直してください。")
        selected = [items[req.section]]
    elif sections.REFERENCE.search(q):
        selected = sections.referenced(store.outline(con, d), q, current)
    pages = [p for s in selected for p in range(s["start"], s["end"] + 1)]
    pages.extend(sections.page_numbers(q, total))
    whole = bool(re.search(r"全文|文書全体|全ページ|全章|通読|entire|whole", q, re.I))
    old = (
        previous
        and previous["pages"]
        and (
            previous["kind"] in ("sections", "pages")
            or (previous["kind"] == "search" and req.scope == "search")
        )
    )
    label = "、".join(s["title"] for s in selected)
    # A previous lookup is a hint, not an instruction to re-attach every page
    # touched by the agent. Explicit chapter and page ranges remain sticky.
    lookup = lookup_tools and old and previous["kind"] == "search" and not pages and not whole
    if old and not whole and (not pages or re.search(r"追加|含め|も参照|加え|併せ|あわせ", q)):
        pages = previous["pages"] + pages
        label = "、".join(filter(None, (previous.get("label"), label)))
    around = re.search(r"前後(?:の?(?:ページ|頁))", q) or (pages and "前後" in q)
    before = around or re.search(r"前の?ページ|前頁|previous page", q, re.I)
    after = around or re.search(r"次の?ページ|次頁|next page", q, re.I)
    if before or after:
        if not pages:
            pages = [o.p or current]
        first, last = min(pages), max(pages)
        if before and first > 1:
            pages.append(first - 1)
        if after and last < total:
            pages.append(last + 1)
    elif lookup:
        return previous
    if pages:
        return {
            "kind": "sections" if label else "pages",
            "label": label,
            "pages": list(dict.fromkeys(pages)),
        }
    return {"kind": req.scope, "pages": []}


def local_hits(con, d, o, req, excerpt, history):
    """Compatibility search for providers without Codex document tools."""
    focus = o.p
    ranked = []
    if focus:
        ranked.append(focus)
        _, links = store.page_data(con, d["id"], focus)
        ranked.extend(p for p in links if 1 <= p <= d["total"])
    terms = tokens(
        req.q
        + "\n"
        + excerpt[:1200]
        + "\n"
        + "\n".join(m["text"] for m in history[-4:] if m["role"] == "user")
    )
    scores = Counter()
    for row in store.read_pages(con, d, range(1, d["total"] + 1)):
        score = len(tokens(row["text"]) & terms)
        if re.search(r"用語解説|用語集|glossary", row["text"][:180], re.I):
            score += 6
        if score:
            scores[row["p"]] = score
    ranked.extend(p for p, _ in scores.most_common(6))
    if focus:
        ranked.extend(p for p in (focus - 1, focus + 1) if 1 <= p <= d["total"])
    return list(dict.fromkeys(ranked))[:8]


def retrieve(con, d, o, req, history, vision, codex):
    doc, total = d["id"], d["total"]
    agent = codex and req.scope == "search"
    original = codex and d["format"] == "pdf" and req.scope != "selection"
    target = resolve_target(con, d, o, req, history, lookup_tools=agent)
    sources, notes = [], []
    excerpt = o.text
    if o.type == "rect":
        excerpt = store.region_text(doc, o.p, o.boxes[0].box)
    if o.boxes and (req.scope != "page" or all(b.p == o.p for b in o.boxes)):
        sources.append(
            dict(
                p=o.p,
                text=excerpt,
                kind=o.type,
                boxes=[b.model_dump(mode="json") for b in o.boxes],
                image=o.type == "rect" and vision,
            )
        )
        if o.type == "rect" and not vision:
            notes.append("文字入力専用の接続です。領域内の抽出文字だけを送信します。")
            if not excerpt and req.scope == "selection":
                raise HTTPException(
                    422, "この領域には文字層がありません。画像対応の接続を設定してください。"
                )
    pages = target["pages"]
    if target["kind"] == "all":
        pages = list(range(1, total + 1))
        if o.p:
            pages.remove(o.p)
            pages.insert(0, o.p)
    elif target["kind"] == "search":
        if agent:
            pages = []
        else:
            pages = local_hits(con, d, o, req, excerpt, history)
            notes.append("全文検索の語句・リンクによる抜粋です。")
            target["pages"] = pages
    elif target["kind"] == "selection":
        pages = []
    elif target.get("label"):
        notes.append("対象の見出し　" + target["label"])
    catalog = None
    access = None
    if agent:
        catalog = {"total": total, "sections": store.outline(con, d), "vision": vision}
    if codex and req.scope != "selection":
        access = {"format": d["format"], "vision": vision, "pages": None if agent else pages}
        area = "この文書の全ページ" if agent else f"p.{ranges(pages)}"
        detail = "本文・文字の位置や大きさ・拡大画像" if vision else "本文・文字の位置や大きさ"
        if original:
            notes.append(f"Codex が元PDFを直接調べます。{area}から必要な{detail}を取得できます。")
        else:
            kind = "HTMLの本文と構造" if d["format"] == "html" else "Markdownの原文"
            if agent:
                notes.append(f"Codex が元の{kind}も取得できます。")
            notes.append(f"閲覧用PDFの{area}から必要な{detail}を取得できます。")
        if agent and target["kind"] == "search":
            if o.type == "page":
                notes.append(f"起点は p.{o.p} です。回答前にこのページを開きます。")
            if target["pages"]:
                notes.append(f"前回の参照先は p.{ranges(target['pages'])} です。")
    want_visual = re.search(r"図|式|導出|グラフ|表|figure|equation", req.q, re.I)
    missing = []
    for row in store.read_pages(con, d, pages, original=original):
        p, text = row["p"], row["text"]
        extra = supplement(row["extra"])
        if not text and not extra and not vision:
            missing.append(p)
            continue
        required = not text or (o.type == "page" and p == o.p)
        optional = vision and not required and (row["visual"] or bool(want_visual))
        source = dict(p=p, text=text, kind="page", boxes=[], image=vision and required)
        if optional:
            source.update(optional=True, priority=p in (o.p, req.current))
        if extra:
            source["supplement"] = extra
        sources.append(source)
    if missing:
        raise HTTPException(
            422, f"p.{ranges(missing)} に文字層がありません。画像対応の接続を設定してください。"
        )
    if not sources and not agent:
        raise HTTPException(
            422, "一致する本文がありません。語句を変えるか、全文読解を選択してください。"
        )
    if req.scope in ("all", "search"):
        progress = store.progress(con, doc)
        notes.append(f"全{total}ページ、索引済み {progress['indexed']} ページ。")
        if d["format"] == "html" and not progress["ready"]:
            notes.append("数式・表の索引を作成中です。現在の表示ページから取得した資料を使います。")
    return {
        "sources": sources,
        "notes": notes,
        "target": target,
        "catalog": catalog,
        "fileAccess": access,
    }


def viewer_context(con, d, o, req, evidence, vision):
    """Attach the opening location once, without causing an extra inference batch."""
    if req.tab or req.scope in ("page", "selection"):
        return None
    position = d["view"].get("position")
    current = req.current or o.p or (position.get("page") if isinstance(position, dict) else None)
    if type(current) is not int or not 1 <= current <= d["total"]:
        return None
    nearby = [p for p in (current, current - 1, current + 1) if 1 <= p <= d["total"]]
    sources, ends = evidence["sources"], evidence["batches"]
    included = {s["p"] for s in sources if s["kind"] == "page"}
    # "search" can also resolve to a concrete range or a bounded list of
    # local hits. Only an open-ended Codex lookup needs extra viewer pages.
    lookup = evidence["catalog"] is not None and evidence["target"]["kind"] == "search"
    if lookup:
        room = evidence["budget"] - sum(cost(s) for s in sources[: ends[0]])
        images = sum(s["image"] for s in sources[: ends[0]])
        missing = [p for p in nearby if p not in included]
        original = bool(evidence["fileAccess"] and d["format"] == "pdf")
        added = []
        for row in store.read_pages(con, d, missing, original=original):
            p, text = row["p"], row["text"]
            extra = supplement(row["extra"])
            image = not (text or extra) and vision and images < MAX_IMAGES
            if not text and not extra and not image:
                continue
            s = {"kind": "page", "p": p, "boxes": [], "image": image, "context": True, "text": text}
            if extra:
                s["supplement"] = extra
            # Prefer the end of the preceding page and the beginning of the following one.
            limit = min(room, 8400 if p == current else 4200)
            if cost(s) > limit and not image:
                value = "\n".join(filter(None, (text, s.pop("supplement", ""))))
                s["partial"] = True
                n = min(len(value), max(0, limit - 160))
                while n:
                    s["text"] = value[-n:] if p < current else value[:n]
                    if cost(s) <= limit:
                        break
                    n //= 2
                if not n:
                    continue
            if cost(s) > room:
                continue
            room -= cost(s)
            images += image
            added.append(s)
            included.add(p)
        sources[ends[0] : ends[0]] = added
        evidence["batches"] = [end + len(added) for end in ends]
    pages = sorted(included.intersection(nearby))
    # A scan on a text-only connection may have no extractable material at
    # all. The opening page number still tells the reader where to look.
    if current not in pages and not lookup:
        return None
    return {"current": current, "pages": pages}


def plan(con, doc, req, config, previewed=None):
    use_codex = req.mode == "live" and config["provider"] == "codex"
    if not use_codex and (req.model or req.effort):
        raise HTTPException(422, "モデルとエフォートの指定は Codex 接続でのみ利用できます。")
    d, o, history = resolve(con, doc, req)
    if use_codex and "scope" not in req.model_fields_set:
        scope = "search"
        if history:
            last = one(con, "SELECT trace FROM messages WHERE id=?", history[-1]["id"])
            scope = json.loads(last["trace"]).get("scope") or scope
        req = req.model_copy(update={"scope": scope})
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
    provider = config["provider"] if req.mode == "live" else "mock"
    limit = config.get("context_chars", 42000) if req.mode == "live" else 240000
    body = dict(
        doc=doc,
        # Two sibling tabs may have the exact same message history.
        # Bind the preview to the branch that will receive the answer.
        tab=req.tab,
        origin=o.model_dump(mode="json"),
        scope=req.scope,
        section=req.section,
        current=req.current,
        reset=req.reset,
        q=req.q,
        mode=req.mode,
        provider=provider,
        vision=bool(use_codex and config["vision"]),
        limit=limit,
        model=(req.model or config["model"]) if req.mode == "live" else "模擬回答",
        effort=(req.effort or config["effort"]) if use_codex else None,
        destination=config["url"] if req.mode == "live" else "端末内のみ",
        history=history,
        refs=refs,
        memory=memory,
    )
    # Freeze only evidence, not conversation membership, settings or memory.
    if previewed is not None:
        return {**body, **previewed}
    evidence = retrieve(
        con,
        d,
        o,
        req,
        history,
        config["vision"] if req.mode == "live" else True,
        use_codex,
    )
    reserved = sum(
        len(store.encode(x)) for x in (history, refs, memory, req.q, evidence["catalog"])
    )
    budget = limit - reserved - 1000
    notes = evidence["notes"]
    sources, ends = partition(evidence["sources"], budget, notes)
    if len(ends) > 1:
        if provider == "mock":
            notes.append(
                f"実モデルなら{len(ends)}分割に相当します。模擬回答では統合要約を行いません。"
            )
        else:
            notes.append(
                f"資料を{len(ends)}回に分けて読み、出典付きの要約を統合します。モデル呼び出しは計{len(ends) + 1}回以上です。"
            )
    evidence.update(sources=sources, batches=ends, budget=budget)
    evidence["viewer"] = viewer_context(
        con, d, o, req, evidence, config["vision"] if req.mode == "live" else True
    )
    return {**body, **evidence}


def freeze(body):
    # Preserve the serialization order used by the preview fingerprint.
    keys = {"sources", "notes", "target", "catalog", "fileAccess", "viewer", "batches", "budget"}
    return {k: v for k, v in body.items() if k in keys}
