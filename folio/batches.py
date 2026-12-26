"""Partition confirmed evidence without discarding the tail of pages or documents."""

from fastapi import HTTPException

from .storage import encode

IMAGE_COST = 1800
MAX_IMAGES = 20


def ranges(pages):
    runs = []
    for p in sorted(set(pages)):
        if runs and p == runs[-1][1] + 1:
            runs[-1][1] = p
        else:
            runs.append([p, p])
    return "、".join(str(a) if a == b else f"{a}–{b}" for a, b in runs)


def supplement(extra):
    parts = []
    for obj in extra:
        if "latex" in obj:
            fence = "$$" if obj["display"] else "$"
            parts.append(fence + obj["latex"] + fence)
        elif "table" in obj:
            parts.append("表 " + encode(obj["table"]))
    return "\n".join(parts)


def cost(source):
    return len(encode(source)) + (IMAGE_COST if source["image"] else 0) + 48


def split(source, budget):
    if cost(source) <= budget:
        yield source
        return
    if source["kind"] != "page":
        raise HTTPException(422, "選択内容が入力上限を超えています。範囲を狭めてください。")
    # Even a single PDF page may exceed the model's entire input allowance.
    item = {**source, "text": "", "supplement": ""}
    for field in ("text", "supplement"):
        rest = source.get(field, "")
        while rest:
            room = budget - cost(item)
            if room < 16:
                if not item["image"] and not item["text"] and not item["supplement"]:
                    raise HTTPException(422, "資料に使える入力枠が不足しています。")
                if cost(item) > budget:
                    raise HTTPException(422, "ページ画像が入力上限を超えています。")
                yield item
                item = {**item, "text": "", "supplement": "", "image": False}
                continue
            n = min(len(rest), room)
            while len(encode(rest[:n])) - 2 > room:
                n //= 2
            item[field] += rest[:n]
            rest = rest[n:]
    if cost(item) > budget:
        raise HTTPException(422, "ページ画像が入力上限を超えています。")
    yield item


def partition(sources, budget, notes):
    if budget < 512:
        raise HTTPException(
            422, "質問・会話履歴などで資料の入力枠が不足しています。新しい会話でお試しください。"
        )
    # First reserve every character and all image-only pages. When they fit
    # together, keep the text in one request and distribute optional previews.
    preferred, other = [], []
    for s in sources:
        if s.pop("optional", False):
            group = preferred if s.pop("priority", False) else other
            group.append(s)
    optional = preferred + other
    base = sum(cost(s) for s in sources)
    slots = min(MAX_IMAGES - sum(s["image"] for s in sources), (budget - base) // IMAGE_COST)
    if slots < 0:
        # Multiple batches are unavoidable. An optional image still has to
        # fit by itself, otherwise it would prevent even the text being read.
        chosen = [
            s
            for s in optional
            if cost({**s, "text": "", "supplement": "", "image": True}) <= budget
        ]
    elif slots < len(optional):
        chosen = preferred[:slots]
        left = slots - len(chosen)
        chosen += [other[(2 * i + 1) * len(other) // (2 * left)] for i in range(left)]
    else:
        chosen = optional
    for s in chosen:
        s["image"] = True
    skipped = [s["p"] for s in optional if not s["image"]]
    if skipped:
        notes.append(f"画像枠のため p.{ranges(skipped)} は文字資料のみです。")
    parts, weights, ends = [], [], []
    size = images = 0
    for source in sources:
        for item in split(source, budget):
            weight = cost(item)
            if size + weight > budget or (item["image"] and images == MAX_IMAGES):
                ends.append(len(parts))
                size = images = 0
            size += weight
            images += int(item["image"])
            parts.append(item)
            weights.append(weight)
    ends.append(len(parts))
    # A greedy cut can leave the final model call summarizing one page and
    # the preceding one summarizing dozens. Shift the boundary without adding
    # requests, reordering pages or exceeding either input limit.
    for i in range(len(ends) - 2, -1, -1):
        start = ends[i - 1] if i else 0
        cut, end = ends[i], ends[i + 1]
        left, right = sum(weights[start:cut]), sum(weights[cut:end])
        images = sum(s["image"] for s in parts[cut:end])
        while cut > start + 1 and left - right > weights[cut - 1]:
            if images + parts[cut - 1]["image"] > MAX_IMAGES:
                break
            cut -= 1
            images += int(parts[cut]["image"])
            left -= weights[cut]
            right += weights[cut]
        ends[i] = cut
    return parts, ends
