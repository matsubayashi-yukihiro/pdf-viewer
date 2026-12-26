"""Numbered headings and inclusive ranges in viewer page numbers."""

import re
import unicodedata

from fastapi import HTTPException

NUMBER = r"\d{1,4}(?:\.\d{1,4}){0,5}"
JAPANESE = rf"(?:{NUMBER}|[〇零一二三四五六七八九十百]{{1,6}})"
BETWEEN = r"(?:[-–—~〜]|から)"
HEADING = re.compile(
    rf"^(?:(chapter|chap\.?|section|sec\.?|§)\s*({NUMBER})|"
    rf"第?\s*({JAPANESE})\s*([章節項])|({NUMBER})(?!\.\d)(?=\D|$))",
    re.I,
)
REFERENCE = re.compile(
    rf"(?:(chapter|chap\.|section|sec\.|§)\s*({NUMBER})|"
    rf"(?:第\s*|(?=\d))({JAPANESE})\s*(章|節|項(?!目))|"
    rf"(?<![\d.])(\d{{1,4}}(?:\.\d{{1,4}}){{1,5}})(?=について|を|の|以降|から|まで|$))",
    re.I,
)
PAGE = re.compile(
    rf"(?:(?<![a-z])(?:pp?|pages?)\.?\s*(\d{{1,6}})(?:\s*{BETWEEN}\s*(?:p\.?\s*)?(\d{{1,6}}))?"
    rf"|(\d{{1,6}})\s*(?:(?:ページ|頁)?\s*{BETWEEN}\s*(\d{{1,6}})\s*)?(?:ページ|頁))",
    re.I,
)


def normalize(s):
    return unicodedata.normalize("NFKC", s).strip()


def number(match):
    raw = match[2] or match[3] or match[5]
    if raw[0].isdigit():
        return ".".join(str(int(x)) for x in raw.split("."))
    value = part = 0
    for c in raw.replace("零", "〇"):
        if c in "十百":
            value += (part or 1) * (10 if c == "十" else 100)
            part = 0
        else:
            part = part * 10 + "〇一二三四五六七八九".index(c)
    return str(value + part)


def headings(pages):
    """Fallback for PDFs without bookmarks. Ignore TOC leaders and running heads."""
    seen = set()
    for p, text in pages:
        for i, line in enumerate(text.splitlines()):
            line = normalize(line)
            if len(line) > 110 or re.search(r"(?:\.{2,}|…|⋯|··)|[。!?]$", line):
                continue
            m = HEADING.match(line)
            if not m:
                continue
            num = number(m)
            if m[5] and (
                line == m[5]
                or re.match(r"^\s*[=+%/×−]", line[m.end() :])
                or not re.match(r"[.、:「\s\u3040-\u9fff]", line[m.end() :])
            ):
                continue
            level = num.count(".") + 1
            if m[4] in ("節", "項") and level == 1:
                level = 2 if m[4] == "節" else 3
            key = (level, line)
            if key not in seen:
                yield level, line, p, i > 0
                seen.add(key)


def build(entries, total, inferred=False):
    """A heading ends at the next sibling/ancestor, including a shared page."""
    result, stack = [], []
    for level, title, start, shared in entries:
        if not 1 <= start <= total or not title.strip():
            continue
        match = HEADING.match(normalize(title))
        num = number(match) if match else ""
        # Some PDFs export all bookmarks at level 1 despite dotted numbering.
        if "." in num:
            prefix = num.rsplit(".", 1)[0]
            parent = next((item for item in reversed(stack) if item["number"] == prefix), None)
            if parent:
                level = parent["level"] + 1
        while stack and stack[-1]["level"] >= level:
            prev = stack.pop()
            last = start if shared else start - 1
            prev["end"] = max(prev["start"], last)
        parent = stack[-1] if stack else None
        if parent and parent["number"] and num and "." not in num and match[4] in ("節", "項"):
            num = parent["number"] + "." + num
        item = dict(
            id=len(result),
            title=title.strip(),
            number=num,
            level=level,
            parent=parent["id"] if parent else None,
            start=start,
            end=total,
            inferred=inferred,
        )
        stack.append(item)
        result.append(item)
    return result


def page_numbers(text, total):
    for m in PAGE.finditer(normalize(text)):
        start = int(m[1] or m[3])
        end = int(m[2] or m[4] or start)
        if not 1 <= start <= end <= total:
            raise HTTPException(422, f"ページ範囲は p.1–{total} の間で指定してください。")
        yield from range(start, end + 1)


def choose(items, token, current, previous):
    n = number(token)
    candidates = items
    if token[4] == "項" and not previous:
        # A standalone 第1項 can mean the first term of an equation. Require
        # a corresponding 項 heading unless a parent section was specified.
        candidates = [
            s
            for s in items
            if (heading := HEADING.match(normalize(s["title"])))
            and heading[4] == "項"
            and number(heading) == n
        ]
        if not candidates:
            return None
    matches = [s for s in candidates if s["number"] == n]
    if token[4] in ("節", "項") and "." not in n:
        local = [s for s in candidates if s["number"].endswith("." + n)]
        if previous:
            local = [s for s in local if s["number"] == previous["number"] + "." + n]
            matches = local
            n = previous["number"] + "." + n
        else:
            near = [
                s
                for s in local
                if s["parent"] is not None
                and items[s["parent"]]["start"] <= current <= items[s["parent"]]["end"]
            ]
            matches += near or ([] if matches else local)
    if not matches:
        # A paper may have bookmarks for §6.1 ... §6.10 but none for §6 itself.
        children = [s for s in items if s["number"].startswith(n + ".")]
        if children:
            return {**children[0], "title": "§" + n, "number": n, "end": children[-1]["end"]}
    if len(matches) != 1:
        message = (
            f"「{token[0]}」の候補を選んでください。"
            if matches
            else f"「{token[0]}」の範囲を特定できません。目次かページ番号で指定してください。"
        )
        if matches or items:
            raise HTTPException(422, {"message": message, "sections": matches or items})
        raise HTTPException(422, message)
    return matches[0]


def referenced(items, text, current):
    """Resolve explicit section references before any relevance search."""
    text = normalize(text)
    text = re.sub(rf"(§\s*{NUMBER}\s*{BETWEEN}\s*)(?=\d)", r"\1§", text)
    result = []
    last = None
    for token in REFERENCE.finditer(text):
        if token[5] and not any(item["number"] == number(token) for item in items):
            # A bare decimal in a measurement is not an explicit section request.
            continue
        between = text[last.end() : token.start()].strip() if last else ""
        nested = (
            last and (last[4], token[4]) in (("章", "節"), ("節", "項")) and between in ("", "の")
        )
        section = choose(items, token, current, result[-1] if nested else None)
        if section is None:
            continue
        if nested:
            result.pop()
        elif last and re.fullmatch(BETWEEN, between):
            first = result.pop()
            if first["start"] > section["start"]:
                raise HTTPException(422, "章・節の範囲を昇順で指定してください。")
            section = {
                **first,
                "title": first["title"] + " ～ " + section["title"],
                "end": section["end"],
            }
        if text[token.end() :].startswith("以降") and section["parent"] is not None:
            section = {
                **section,
                "end": items[section["parent"]]["end"],
                "title": section["title"] + "以降",
            }
        result.append(section)
        last = token
    return result
