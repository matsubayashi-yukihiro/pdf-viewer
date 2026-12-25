"""Build independent PDF fixtures. No original or user-provided file is modified."""

import sys
from pathlib import Path

import pymupdf as pdf


def make(folder):
    folder = Path(folder)
    folder.mkdir(parents=True, exist_ok=True)
    with pdf.open() as book:
        for p in range(1, 321):
            page = book.new_page(width=468, height=648)
            page.insert_text(
                (45, 50),
                f"Field guide    /    Chapter {(p - 1) // 40 + 1}                         {p}",
                fontsize=12,
            )
            page.insert_text((45, 116), f"Section {p}", fontsize=24)
            page.insert_text(
                (45, 164), "The instrument records one measurement per second.", fontsize=13
            )
            if p == 1:
                page.insert_text(
                    (45, 207), "See page 241 for the calibration procedure.", fontsize=13
                )
            elif p == 241:
                page.insert_text(
                    (45, 207), "Calibration: align the dial with the zero mark.", fontsize=13
                )
            for k in range(13):
                page.insert_text(
                    (45, 250 + 22 * k),
                    f"Reading {k + 1} was recorded at station {p}. Units are in meters.",
                )
        book.set_toc([[1, "Chapter " + str(i + 1), 40 * i + 1] for i in range(8)])
        book[0].insert_link(
            {
                "kind": pdf.LINK_GOTO,
                "from": pdf.Rect(40, 188, 380, 216),
                "page": 240,
                "to": pdf.Point(0, 0),
            }
        )
        book.save(folder / "book.pdf", garbage=3, deflate=True)
    with pdf.open() as slides:
        for label in ["Diagram A", "Diagram B"]:
            s = slides.new_page(width=800, height=450)
            s.insert_text((45, 74), label, fontsize=40)
            s.draw_rect((150, 160, 415, 370), fill=(0.88, 0.12, 0.08))
            s.draw_circle((588, 267), 89, fill=(0.06, 0.4, 0.95))
        slides.save(folder / "slides.pdf")
    with pdf.open() as scanned, pdf.open() as source:
        s = source.new_page(width=510, height=660)
        s.insert_text((40, 76), "Operation record", fontsize=28)
        for y in (140, 200, 260, 320):
            s.draw_line((45, y), (465, y))
        for x in (45, 255, 465):
            s.draw_line((x, 140), (x, 320))
        for i, (mode, value) in enumerate([("Mode", "Power (W)"), ("A", "10"), ("B", "24")]):
            s.insert_text((64, 180 + i * 60), mode, fontsize=18)
            s.insert_text((274, 180 + i * 60), value, fontsize=18)
        s.draw_rect((65, 390, 305, 566), fill=(0.95, 0.08, 0.02))
        out = scanned.new_page(width=510, height=660)
        out.insert_image(out.rect, stream=s.get_pixmap(matrix=pdf.Matrix(2, 2)).tobytes())
        scanned.save(folder / "scan.pdf", deflate=True)
    with pdf.open() as paper:
        a = paper.new_page(width=580, height=740)
        a.insert_text((55, 92), "The dynamics of a free particle", fontsize=24)
        a.insert_text(
            (55, 160), "For constant acceleration, velocity is a linear function of time."
        )
        a.insert_text((88, 230), "v(t) = v(0) + a t                    (1)", fontsize=20)
        b = paper.new_page(width=580, height=740)
        b.insert_text((55, 92), "Results", fontsize=24)
        b.insert_text((55, 130), "Using equation (1) on the previous page, integrate velocity.")
        b.insert_text((65, 182), "x(t) = x(0) + v(0)t + a t^2 / 2        (2)", fontsize=18)
        b.draw_line((90, 260), (90, 510))
        b.draw_line((90, 510), (480, 510))
        b.draw_bezier(
            (90, 510), (220, 510), (345, 454), (460, 270), color=(0.04, 0.45, 0.78), width=3
        )
        b.insert_text((90, 550), "Figure 1. Position versus time.", fontsize=15)
        paper.save(folder / "paper.pdf")
    with pdf.open() as doc:
        p = doc.new_page(width=500, height=710)
        p.insert_text((70, 106), "Cropped and rotated", fontsize=14)
        p.draw_rect((120, 175, 260, 347), fill=(1, 0, 0))
        p.set_cropbox(pdf.Rect(35, 52, 480, 656))
        p.set_rotation(90)
        doc.save(folder / "rotated.pdf")


if __name__ == "__main__":
    make(sys.argv[1])
