import { useEffect, useLayoutEffect, useRef, useState, type DragEvent, type ReactNode } from "react"
import { ChevronLeft, ChevronRight } from "lucide-react"
import { Icon } from "./ui"

export function savedIds(key: string): string[] | undefined {
  try {
    const ids = JSON.parse(localStorage.getItem(key) || "null")
    if (Array.isArray(ids) && ids.every((id) => typeof id === "string"))
      return [...new Set<string>(ids)]
  } catch {
    // Ignore invalid preferences without losing other tab lists.
  }
}

// Move to the target's slot, preserving the order of everything in between.
export function moved(ids: string[], from: string, to: string) {
  const i = ids.indexOf(from),
    j = ids.indexOf(to)
  if (i < 0 || j < 0 || i === j) return ids
  const next = ids.slice()
  next.splice(i, 1)
  next.splice(j, 0, from)
  return next
}

type Item = { id: string; pinned?: boolean }
type Props<T extends Item> = {
  id: "documentTabs" | "branchTabs"
  items: T[]
  active: string
  select: (tab: T) => void
  move: (from: string, to: string) => void
  children: (tab: T, current: boolean) => ReactNode
  actions?: (tab: T, current: boolean) => ReactNode
  title: (tab: T) => string
  rename?: (tab: T) => void
  close?: (id: string) => void
  menu?: (tab: T, x: number, y: number) => void
  home?: () => void
}

export function TabStrip<T extends Item>({
  id,
  items,
  active,
  select,
  move,
  children,
  actions,
  title,
  rename,
  close,
  menu,
  home,
}: Props<T>) {
  const documents = id === "documentTabs"
  const list = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  const [dragging, setDragging] = useState("")
  const [target, setTarget] = useState("")
  const pointerX = useRef<number | null>(null)
  const from = items.findIndex((t) => t.id === dragging)
  const order = JSON.stringify(items.map((t) => t.id))
  const focusAfterMove = useRef("")
  const tabs = () => list.current!.querySelectorAll<HTMLButtonElement>('[role="tab"]')
  useLayoutEffect(() => {
    const el = list.current!
    const fit = () => {
      // Keep subpixel precision. Adding rounded offsetLeft and offsetWidth
      // can otherwise switch the arrows on and off every time tabs flex.
      const first = el.firstElementChild!.getBoundingClientRect()
      const last = el.lastElementChild!.getBoundingClientRect()
      const arrow = el.previousElementSibling?.getBoundingClientRect().width || 0
      setOverflow(last.right - first.left > el.getBoundingClientRect().width + 2 * arrow + 0.5)
      const tab = el.querySelector<HTMLElement>('[aria-selected="true"]')?.parentElement
      if (!tab) return
      const right = tab.offsetLeft + tab.offsetWidth
      if (tab.offsetLeft < el.scrollLeft) el.scrollLeft = tab.offsetLeft
      else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth
    }
    if (focusAfterMove.current) {
      tabs()[items.findIndex((t) => t.id === focusAfterMove.current)]?.focus({
        preventScroll: true,
      })
      focusAfterMove.current = ""
    }
    const observer = new ResizeObserver(fit)
    observer.observe(el)
    fit()
    return () => observer.disconnect()
  }, [active, order, overflow])

  function destination(x: number) {
    const el = list.current!
    let to = from
    for (let i = 0; i < items.length; i++) {
      if (!!items[i].pinned !== !!items[from].pinned) continue
      const box = el.children[i].getBoundingClientRect()
      // A drop in the middle of either neighbour should swap the two.
      if (x < box.left + box.width * (i < from ? 0.65 : 0.35)) {
        if (i < from) to = i
        break
      }
      if (i > from) to = i
    }
    return to === from ? "" : items[to].id
  }
  // Keep scrolling under a stationary pointer, including over the arrows.
  useEffect(() => {
    if (!overflow || from < 0) return
    const el = list.current!
    const timer = window.setInterval(() => {
      const x = pointerX.current
      if (x === null) return
      const rect = el.getBoundingClientRect()
      if (x < rect.left + 24) el.scrollLeft -= 14
      else if (x > rect.right - 24) el.scrollLeft += 14
      else return
      setTarget(destination(x))
    }, 32)
    return () => clearInterval(timer)
  }, [overflow, from, items])
  // A file dropped on either strip still belongs to the application importer.
  function dragOver(e: DragEvent<HTMLDivElement>) {
    if (from < 0 || e.dataTransfer.types.includes("Files")) return
    e.preventDefault()
    e.dataTransfer.dropEffect = "move"
    pointerX.current = e.clientX
    setTarget(destination(e.clientX))
  }
  function leave() {
    pointerX.current = null
    setTarget("")
  }
  function endDrag() {
    setDragging("")
    leave()
  }
  const kind = documents ? "文書" : "タブ"
  const scroll = (direction: number) => {
    const el = list.current!
    el.scrollBy(direction * Math.min(200, el.clientWidth * 0.85), 0)
  }
  return (
    <div
      className={documents ? "document-strip" : "tab-strip"}
      onDragEnter={dragOver}
      onDragOver={dragOver}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) leave()
      }}
      onDrop={(e) => {
        if (from < 0 || e.dataTransfer.types.includes("Files")) return
        e.preventDefault()
        const to = destination(e.clientX)
        if (to) move(dragging, to)
        endDrag()
      }}
      onDragEnd={endDrag}
    >
      {overflow && (
        <Icon name={ChevronLeft} title={"左の" + kind + "を表示"} action={() => scroll(-1)} />
      )}
      <div
        id={id}
        ref={list}
        role={home ? "presentation" : "tablist"}
        aria-label={home ? undefined : "会話の分岐"}
      >
        {items.map((item, i) => {
          const current = item.id === active
          const direction = i < from ? "before" : "after"
          return (
            <div
              key={item.id}
              role="presentation"
              className={documents ? "document-tab" : "branch-tab"}
              data-dragging={item.id === dragging || undefined}
              data-drop={item.id === target ? direction : undefined}
              onAuxClick={(e) => {
                if (e.button === 1) close?.(item.id)
              }}
              onContextMenu={(e) => {
                if (!menu) return
                e.preventDefault()
                menu(item, e.clientX, e.clientY)
              }}
            >
              <button
                role="tab"
                id={documents ? "doc-" + item.id : undefined}
                className={documents ? "document-label" + (current ? " docname" : "") : undefined}
                title={title(item)}
                aria-selected={current}
                aria-controls={documents ? "panel-" + item.id : "feed"}
                tabIndex={current ? 0 : -1}
                draggable={items.length > 1}
                onDragStart={(e) => {
                  e.dataTransfer.effectAllowed = "move"
                  e.dataTransfer.setData("application/x-folio-tab", item.id)
                  setDragging(item.id)
                }}
                onClick={() => select(item)}
                onKeyDown={(e) => {
                  if (e.altKey || e.metaKey || e.ctrlKey || e.nativeEvent.isComposing) return
                  const n = items.length
                  const step = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0
                  if (e.shiftKey && step) {
                    e.preventDefault()
                    const next = items[i + step]
                    if (next && !!next.pinned === !!item.pinned) {
                      focusAfterMove.current = item.id
                      move(item.id, next.id)
                    }
                  } else if (e.key === "F2" && rename) {
                    e.preventDefault()
                    rename(item)
                  } else if (e.key === "Delete" && close && !item.pinned) {
                    e.preventDefault()
                    const next = tabs()[i + 1 < n ? i + 1 : i - 1]
                    if (next) next.focus()
                    else if (home) document.getElementById("libraryTab")?.focus()
                    close(item.id)
                  } else if (step || e.key === "Home" || e.key === "End") {
                    e.preventDefault()
                    if (home && (e.key === "Home" || i + step < 0 || i + step >= n)) {
                      document.getElementById("libraryTab")?.focus()
                      home()
                      return
                    }
                    const j = step ? (i + n + step) % n : e.key === "Home" ? 0 : n - 1
                    tabs()[j].focus()
                    select(items[j])
                  }
                }}
              >
                {children(item, current)}
              </button>
              {actions?.(item, current)}
            </div>
          )
        })}
      </div>
      {overflow && (
        <Icon name={ChevronRight} title={"右の" + kind + "を表示"} action={() => scroll(1)} />
      )}
    </div>
  )
}
