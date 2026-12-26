"""On-demand inspection of an imported PDF, in unrotated page coordinates."""

import math

import pymupdf as pdf

from . import storage as store


def valid_box(box):
    return isinstance(box, list) and (
        not box
        or (
            len(box) == 4
            and all(type(v) in (int, float) and 0 <= v < 1e7 and math.isfinite(v) for v in box)
            and box[0] < box[2]
            and box[1] < box[3]
        )
    )


def runs(page, area):
    # Let MuPDF provide the actual baselines and dimensions. Never infer a
    # mathematical exponent just from a smaller font or a shifted baseline.
    data = page.get_text(
        "dict", clip=area, sort=True, flags=pdf.TEXTFLAGS_DICT & ~pdf.TEXT_PRESERVE_IMAGES
    )
    for block in data["blocks"]:
        for line in block.get("lines", []):
            for span in line["spans"]:
                geometry = [*span["bbox"], *span["origin"], span["size"]]
                coords = [round(v, 2) for v in geometry]
                for i in range(0, len(span["text"]), 1000):
                    yield [*coords, span["font"], span["text"][i : i + 1000]]


def inspect_page(doc, p, box, offset, selection):
    """Return one part of the layout and the viewer box for the exact same crop."""
    with store.PDF_LOCK, pdf.open(store.path(doc)) as file:
        page = file[p - 1]
        rotation = page.rotation
        # This change is local to the disposable handle. The file is never saved.
        if rotation:
            page.set_rotation(0)
        bounds = page.rect
        area = pdf.Rect(box) if box else bounds
        if area.is_empty or not bounds.contains(area):
            raise ValueError("範囲をページ内で指定してください。")
        # The viewer stores anchors in native PDF space (bottom-left, including CropBox
        # offset). Both the image renderer and the viewer expect that convention.
        anchor = list(area * ~page.transformation_matrix) if box else None
        rows = []
        result = {
            "p": p,
            "ページ幅・高さ (pt)": [bounds.width, bounds.height],
            "表示回転 (度)": rotation,
            "読取範囲": list(area),
            "文字列 [左,上,右,下,基準線の始点x,y,文字サイズ,フォント,内容] (pt)": rows,
        }
        if selection:
            result["選択位置"] = [list(store.clip(page, b)) for b in selection]
        size = 0
        for index, row in enumerate(runs(page, area)):
            if index < offset:
                continue
            size += len(store.encode(row))
            if rows and size > 20000:
                result["next"] = index
                break
            rows.append(row)
        if offset and not rows:
            raise ValueError("指定の続きはありません。")
        return result, anchor, bool(rows)
