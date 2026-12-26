import { useState } from "react"
import type { Section, Source } from "./api"
import { Modal } from "./ui"

export function pageRanges(numbers: number[]) {
  const runs: number[][] = []
  for (const p of [...new Set(numbers)].sort((a, b) => a - b)) {
    const last = runs.at(-1)
    if (last && p === last[1] + 1) last[1] = p
    else runs.push([p, p])
  }
  return runs.map(([a, b]) => (a === b ? a : a + "–" + b)).join("、")
}

export function Coverage({ sources, label }: { sources: Source[]; label: string }) {
  const pages = [...new Set(sources.flatMap((s) => [s.p, ...s.boxes.map((b) => b.p)]))]
  const images = sources.filter((s) => s.image)
  const originals = sources.filter((s) => s.original)
  const inspected = sources.filter((s) => s.spans)
  const crops = sources.filter((s) => s.kind === "rect" && s.layout && s.image)
  const snippets = sources.filter((s) => s.snippet && !originals.some((r) => r.p === s.p))
  const full = new Set(sources.filter((s) => s.kind === "page" && !s.snippet).map((s) => s.p))
  const selected = pages.filter((p) => !full.has(p) && !snippets.some((s) => s.p === p))
  if (!pages.length) return <small className="coverage">{label}　ページ指定なし</small>
  return (
    <div className="reading-summary">
      <span>
        {label}　{pages.length}ページ
      </span>
      <div>p.{pageRanges(pages)}</div>
      {!!originals.length && <small>元PDFを参照　p.{pageRanges(originals.map((s) => s.p))}</small>}
      {!!inspected.length && <small>文字位置・サイズ　p.{pageRanges(inspected.map((s) => s.p))}</small>}
      {!!crops.length && <small>部分拡大　p.{pageRanges(crops.map((s) => s.p))}</small>}
      {!!selected.length && <small>選択箇所のみ　p.{pageRanges(selected)}</small>}
      {!!images.length && <small>画像付き　p.{pageRanges(images.map((s) => s.p))}</small>}
      {!!snippets.length && <small>検索抜粋のみ　p.{pageRanges(snippets.map((s) => s.p))}</small>}
    </div>
  )
}

export function SectionPicker({
  choices,
  choose,
  close,
}: {
  choices: { message: string; sections: Section[] }
  choose: (s: Section) => void
  close: () => void
}) {
  const [filter, setFilter] = useState("")
  const query = filter.normalize("NFKC").toLowerCase().trim()
  const options = choices.sections.filter(
    (s) => s.title.normalize("NFKC").toLowerCase().includes(query) || s.number.includes(query),
  )
  return (
    <Modal title="読解する章・節を選択" close={close}>
      <p>{choices.message}</p>
      {choices.sections.length > 8 && (
        <input
          className="line"
          placeholder="見出し・番号で絞り込み"
          aria-label="目次を検索"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
      )}
      <div className="choice-list section-list">
        {options.map((s) => (
          <button
            key={s.id}
            onClick={() => choose(s)}
            style={{ paddingLeft: 10 + Math.min(4, s.level - 1) * 12 }}
          >
            <small>
              p.{s.start}
              {s.start !== s.end && "–" + s.end}
              {s.inferred && "　本文から推定"}
            </small>
            {s.title}
          </button>
        ))}
      </div>
      {!options.length && (
        <p>該当する見出しがありません。質問に「p.5–12」のように入力して範囲を指定できます。</p>
      )}
    </Modal>
  )
}
