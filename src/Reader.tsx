import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
  type PointerEvent,
} from "react"
import {
  ArrowLeft,
  BookMarked,
  ChevronLeft,
  ChevronRight,
  Eye,
  EyeOff,
  Languages,
  Lightbulb,
  List,
  MessageSquare,
  Minus,
  MousePointer2,
  PanelLeft,
  Plus,
  RotateCw,
  Scan,
  Search,
  X,
} from "lucide-react"
import {
  type Doc,
  type Origin,
  type Position,
  type Thread,
  type View,
  type Progress,
  imageUrl,
} from "./api"
import { Engine, type Outline } from "./engine"
import { Icon } from "./ui"
import { Sidebar } from "./Sidebar"

export interface ReaderProps {
  visible: boolean
  doc: Doc
  view: View
  history: Position[]
  progress: Progress
  threads: Thread[]
  active: string
  draft?: Origin
  engine: MutableRefObject<Engine | null>
  update: (state: View) => void
  onPage: (p: number) => void
  start: (o: Origin, prompt?: string) => void
  open: (t: Thread) => void
  report: (text: string) => void
}

export function Reader(props: ReaderProps) {
  const { doc, view, engine, progress, threads, active, draft, update, start, visible } = props
  const callbacks = useRef(props)
  callbacks.current = props
  const panel = useRef<HTMLDivElement>(null)
  const rail = useRef<HTMLDivElement>(null)
  const currentThumb = useRef<HTMLButtonElement>(null)
  const railScroll = useRef(0)
  const [page, setPage] = useState(view.position?.page || 1)
  const [field, setField] = useState(String(page))
  const [scale, setScale] = useState(100)
  const [outline, setOutline] = useState<Outline[]>([])
  const [toc, setToc] = useState(false)
  const [mode, setMode] = useState(false)
  const [search, setSearch] = useState(false)
  const [query, setQuery] = useState("")
  const [results, setResults] = useState("0 / 0")
  const [back, setBack] = useState(props.history.at(-1)?.page || 0)
  const [ready, setReady] = useState(false)
  const [selection, setSelection] = useState<{ o: Origin; x: number; y: number }>()
  const drag = useRef<
    { p: number; start: number[]; x: number; y: number; frame?: number } | undefined
  >(undefined)
  const nav = (p: number) => engine.current?.goPage(Math.max(1, Math.min(doc.total, p)))
  function clear() {
    setSelection(undefined)
    engine.current?.select()
    if (panel.current?.contains(getSelection()?.anchorNode || null))
      getSelection()?.removeAllRanges()
  }
  useLayoutEffect(() => {
    if (!visible) return
    const pdf = (engine.current ??= new Engine(
      panel.current!,
      doc.id,
      view.position,
      {
        page: (p) => {
          setPage(p)
          callbacks.current.onPage(p)
          setField(String(p))
        },
        zoom: (s) => setScale(Math.round(s * 100)),
        save: (position) => callbacks.current.update({ position }),
        results: (n, total) => setResults(n + " / " + total),
        outline: setOutline,
        back: setBack,
        ready: () => setReady(true),
        error: (msg) => {
          // A failed load shouldn't be kept for the next visit, or show
          // its error over a different document that is now in front.
          if (callbacks.current.visible) callbacks.current.report(msg)
          engine.current?.destroy()
          engine.current = null
        },
        open: (t) => callbacks.current.open(t),
      },
      props.history,
    ))
    pdf.resume()
    if (rail.current) rail.current.scrollTop = railScroll.current
    const key = (e: KeyboardEvent) => {
      if (document.querySelector("dialog[open]")) return
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
        e.preventDefault()
        setSearch(true)
      }
      if (e.altKey && e.key === "ArrowLeft") {
        e.preventDefault()
        pdf.back()
      }
      if (e.key === "Escape") {
        setSearch(false)
        pdf.search("")
        setMode(false)
        clear()
      }
    }
    window.addEventListener("keydown", key)
    const dismiss = (e: globalThis.PointerEvent) => {
      if (!(e.target as Element).closest("#selectBar,.pin")) {
        setSelection(undefined)
        pdf.select()
      }
    }
    document.addEventListener("pointerdown", dismiss, true)
    return () => {
      document.removeEventListener("pointerdown", dismiss, true)
      window.removeEventListener("keydown", key)
      cancelAnimationFrame(drag.current?.frame || 0)
      drag.current = undefined
      setSelection(undefined)
      railScroll.current = rail.current?.scrollTop || 0
      pdf.suspend()
    }
  }, [doc.id, visible])
  useLayoutEffect(() => {
    return () => {
      engine.current?.destroy()
      engine.current = null
    }
  }, [doc.id])
  useEffect(() => {
    if (!visible) return
    engine.current?.setMarks(view.marks === false ? [] : threads, draft ? "" : active, draft)
  }, [visible, ready, threads, active, draft, view.marks])
  useEffect(() => {
    if (!visible) return
    const parent = rail.current,
      button = currentThumb.current
    if (!button || !parent) return
    const b = button.getBoundingClientRect(),
      a = parent.getBoundingClientRect()
    if (b.top < a.top + 6 || b.bottom > a.bottom - 6)
      parent.scrollTop += b.top - a.top - (a.height - b.height) / 2
  }, [visible, page, toc, view.rail])
  const showSelection = (o: Origin, x: number, y: number) => {
    const r = panel.current!.getBoundingClientRect()
    engine.current?.select(o)
    setSelection({
      o,
      x: Math.max(6, Math.min(innerWidth - 304, Math.max(r.left + 6, Math.min(r.right - 301, x - 145)))),
      y: Math.max(r.top + 5, Math.min(r.bottom - 55, y + 58 < r.bottom ? y + 10 : y - 57)),
    })
  }
  function down(e: PointerEvent<HTMLDivElement>) {
    const sheet = (e.target as HTMLElement).closest<HTMLElement>(".page")
    if (!mode || !sheet || e.button !== 0) return
    e.preventDefault()
    e.currentTarget.setPointerCapture(e.pointerId)
    const r = sheet.getBoundingClientRect()
    drag.current = {
      p: Number(sheet.dataset.pageNumber),
      start: [e.clientX - r.left, e.clientY - r.top],
      x: e.clientX,
      y: e.clientY,
    }
  }
  function move(e: PointerEvent<HTMLDivElement>) {
    if (!drag.current) return
    const { clientX: x, clientY: y } = e
    cancelAnimationFrame(drag.current.frame || 0)
    const draw = () => {
      const d = drag.current,
        el = panel.current
      if (!d || !el) return
      const r = el.getBoundingClientRect()
      const dy = y < r.top + 15 ? -9 : y > r.bottom - 15 ? 9 : 0
      const dx = x < r.left + 15 ? -9 : x > r.right - 15 ? 9 : 0
      if (dx || dy) {
        el.scrollBy(dx, dy)
        d.frame = requestAnimationFrame(draw)
      }
      engine.current?.select(engine.current.region(d.p, d.start, x, y))
    }
    draw()
  }
  function up(e: PointerEvent<HTMLDivElement>) {
    const { clientX: x, clientY: y } = e
    const d = drag.current
    if (d) {
      cancelAnimationFrame(d.frame || 0)
      drag.current = undefined
      const o = engine.current!.region(d.p, d.start, x, y)
      const b = o.boxes[0].box
      if (b[2] - b[0] > 1 && b[3] - b[1] > 1) showSelection(o, x, y)
      else clear()
    } else if (!mode && !(e.target as Element).closest(".pin")) {
      requestAnimationFrame(() => {
        const o = engine.current?.textSelection()
        if (o) showSelection(o, x, y)
      })
    }
  }
  function toggleSearch() {
    if (search) engine.current?.search("")
    else {
      engine.current?.push()
      if (query) engine.current?.search(query)
    }
    setSearch(!search)
  }
  const zoom = (factor: number) =>
    engine.current?.zoom(String(Math.max(0.2, Math.min(6, (scale / 100) * factor))))
  const showThumbnails = () => {
    setToc(false)
    update({ rail: true })
  }
  // Switching tabs and index progress updates don't change the page list.
  const thumbnails = useMemo(() => {
    if (!view.rail || toc) return null
    const marked = new Set(view.marks === false ? [] : threads.map((t) => t.origin.p))
    return Array.from({ length: doc.total }, (_, i) => {
      const p = i + 1
      return (
        <button
          key={p}
          ref={p === page ? currentThumb : null}
          className="mini"
          aria-current={p === page ? "page" : undefined}
          aria-label={p + "ページ"}
          onClick={() => {
            engine.current?.goPage(p)
            if (innerWidth <= 1080) update({ rail: false })
          }}
        >
          <span className="thumb">
            <img loading="lazy" alt="" src={imageUrl(doc.id, p, undefined, 400)} />
          </span>
          {p}
          {marked.has(p) && <span className="mini-dot" />}
        </button>
      )
    })
  }, [view.rail, toc, view.marks, threads, doc.id, doc.total, page, engine, update])
  return (
    <>
      {view.rail && (
        <Sidebar
          as="nav"
          key={toc ? "toc" : "pages"}
          className={"rail" + (toc ? " toc" : "")}
          label={toc ? "しおりの幅" : "ページ一覧の幅"}
          storageKey={toc ? "folio-toc-width" : "folio-pages-width"}
        >
          <div className="railhead">
            {toc ? "しおり" : "ページ"}
            <Icon name={PanelLeft} title="ページ一覧を閉じる" action={() => update({ rail: false })} />
          </div>
          {outline.length > 0 && (
            <button className="outline-toggle" onClick={() => setToc(!toc)}>
              {toc ? <PanelLeft /> : <BookMarked />}
              {toc ? "ページ一覧" : "しおり"}
            </button>
          )}
          <div id="minis" ref={rail}>
            {toc
              ? outline.map((item, i) => (
                  <button
                    key={i}
                    className="bookmark"
                    style={{ paddingLeft: 12 + item.level * 11 }}
                    onClick={item.go}
                  >
                    {item.title}
                  </button>
                ))
              : thumbnails}
          </div>
        </Sidebar>
      )}
      <section className="reader">
        <div className="tools">
          <div className="group">
            {!view.rail && <Icon name={PanelLeft} title="ページ一覧" action={showThumbnails} />}
            <Icon
              id="prev"
              name={ChevronLeft}
              title="前のページ"
              action={() => nav(page - 1)}
              disabled={page <= 1}
            />
            <input
              id="page"
              value={field}
              aria-label="ページ番号"
              inputMode="numeric"
              onChange={(e) => setField(e.target.value)}
              onFocus={(e) => e.target.select()}
              onBlur={() => {
                setField(String(page))
                if (+field !== page && Number.isInteger(+field)) nav(+field)
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") e.currentTarget.blur()
              }}
            />
            <span className="page-total">/ {doc.total}</span>
            <Icon
              id="next"
              name={ChevronRight}
              title="次のページ"
              action={() => nav(page + 1)}
              disabled={page >= doc.total}
            />
          </div>
          <div className="group">
            <Icon id="smaller" name={Minus} title="縮小" action={() => zoom(1 / 1.2)} />
            <select
              id="zoom"
              aria-label="表示倍率"
              value=""
              onChange={(e) => engine.current?.zoom(e.target.value)}
            >
              <option value="" disabled>
                {scale}%
              </option>
              <option value="auto">自動</option>
              <option value="page-width">幅に合わせる</option>
              <option value="page-fit">ページ全体</option>
              {[50, 75, 100, 125, 150, 200, 300].map((v) => (
                <option key={v} value={v / 100}>
                  {v}%
                </option>
              ))}
            </select>
            <Icon id="bigger" name={Plus} title="拡大" action={() => zoom(1.2)} />
            <Icon
              id="rotate"
              name={RotateCw}
              title="右に90度回転"
              action={() => engine.current?.zoom(engine.current.viewer.currentScaleValue, true)}
            />
          </div>
          <div className="group">
            <button
              className="mode"
              title="テキスト選択"
              aria-pressed={!mode}
              id="text"
              onClick={() => {
                clear()
                setMode(false)
              }}
            >
              <MousePointer2 />
              <span>テキスト</span>
            </button>
            <button
              className="mode"
              title="範囲選択"
              aria-pressed={mode}
              id="rect"
              onClick={() => {
                clear()
                setMode(!mode)
              }}
            >
              <Scan />
              <span>範囲選択</span>
            </button>
          </div>
          <div className="group">
            <Icon name={Search} id="search" title="文書内を検索" action={toggleSearch} />
            <Icon
              name={view.marks === false ? EyeOff : Eye}
              title={view.marks === false ? "会話マークを表示" : "会話マークを隠す"}
              action={() => update({ marks: view.marks === false })}
            />
            {!view.pane && (
              <Icon
                name={MessageSquare}
                id="reopen"
                title="会話を開く"
                action={() => update({ pane: true })}
              />
            )}
          </div>
        </div>
        <div className="book">
          <div
            id="viewer"
            className={mode ? "region" : ""}
            ref={panel}
            tabIndex={0}
            onPointerDown={down}
            onPointerMove={move}
            onPointerUp={up}
            onPointerCancel={() => {
              drag.current = undefined
              clear()
            }}
            onScroll={() => {
              if (selection) {
                setSelection(undefined)
                engine.current?.select()
              }
            }}
          >
            <div className="pdfViewer" />
          </div>
          {!!back && (
            <button id="back" onClick={() => engine.current?.back()}>
              <ArrowLeft />
              元の位置に戻る（p.{back}）
            </button>
          )}
          {(!ready || !progress.ready || progress.noText.includes(page)) && (
            <div className="index-status">
              {!ready
                ? "文書を準備中"
                : progress.noText.includes(page)
                  ? "文字層なし · OCR未実施 · 文字検索対象外"
                  : progress.indexed === doc.total
                    ? "見出し・数式・表を確認中"
                    : "索引作成中 " + progress.indexed + " / " + doc.total}
            </div>
          )}
          {search && (
            <div id="searchBox">
              <input
                autoFocus
                type="search"
                placeholder="文書内を検索"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value)
                  engine.current?.search(e.target.value)
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") engine.current?.search(query, true, e.shiftKey)
                }}
              />
              <span>{results}</span>
              <Icon
                name={ChevronLeft}
                title="前の一致"
                action={() => engine.current?.search(query, true, true)}
              />
              <Icon
                name={ChevronRight}
                title="次の一致"
                action={() => engine.current?.search(query, true)}
              />
              <Icon name={X} title="検索を閉じる" action={toggleSearch} />
            </div>
          )}
        </div>
      </section>
      {selection && (
        <div
          id="selectBar"
          style={{ left: selection.x, top: selection.y }}
          onPointerDown={(e) => e.preventDefault()}
        >
          {(
            [
              ["質問", MessageSquare, ""],
              ["訳す", Languages, "選択箇所を日本語に訳してください。"],
              ["要約", List, "選択箇所を要約してください。"],
              ["解説", Lightbulb, "選択箇所を、図や原文の画像を使ってわかりやすく解説してください。"],
            ] as const
          ).map(([name, Symbol, prompt]) => (
            <button
              key={name}
              className={prompt ? "" : "primary"}
              onClick={() => {
                start(selection.o, prompt)
                clear()
                setMode(false)
              }}
            >
              <Symbol />
              {name}
            </button>
          ))}
        </div>
      )}
    </>
  )
}
