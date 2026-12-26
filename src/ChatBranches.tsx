import { useCallback, useRef, useState, type MouseEvent } from "react"
import { GitBranch, LoaderCircle } from "lucide-react"
import { tabLabel, type Tab } from "./api"
import { selectedMathText } from "./ChatMath"
import { moved, savedIds, TabStrip } from "./TabStrip"

// Limit the shortcut to a selection within the clicked message. Leave the
// native menu available for links, controls, empty selections and Shift + right-click.
export function branchSelection(event: MouseEvent<HTMLElement>) {
  if (event.shiftKey || !(event.target instanceof Element)) return
  if (event.target.closest("button, a, input, textarea, select")) return
  const selection = window.getSelection()
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  if (!event.currentTarget.contains(range.commonAncestorContainer)) return
  if (event.button === 2) {
    const { clientX: x, clientY: y } = event
    const inside = Array.from(range.getClientRects()).some(
      (r) => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom,
    )
    if (!inside) return
  }
  const text = (selectedMathText(range) ?? selection.toString()).replace(/[\r\n]+$/, "")
  if (!text.trim()) return
  event.preventDefault()
  selection.removeAllRanges()
  return text + "\n\n"
}

export function focusBranch(input: HTMLTextAreaElement) {
  input.focus({ preventScroll: true })
  input.setSelectionRange(input.value.length, input.value.length)
  input.scrollTop = input.scrollHeight
}

export function useBranchFeed(key: string) {
  const feed = useRef<HTMLDivElement>(null)
  const scroll = useRef<Record<string, number>>({})
  const attachFeed = useCallback(
    (el: HTMLDivElement | null) => {
      feed.current = el
      if (!el) return
      const remember = () => {
        if (!el.clientHeight) return
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 2) delete scroll.current[key]
        else scroll.current[key] = el.scrollTop
      }
      el.addEventListener("scroll", remember)
      return () => {
        // The last scroll event may still be queued when the tab is detached.
        remember()
        el.removeEventListener("scroll", remember)
        feed.current = null
      }
    },
    [key],
  )
  const restore = () => {
    const el = feed.current
    if (!el) return
    el.scrollTop = scroll.current[key] ?? el.scrollHeight
  }
  const follow = () => {
    if (feed.current && scroll.current[key] === undefined) restore()
  }
  return { attachFeed, scroll, restore, follow }
}

export function BranchTabs<T extends Pick<Tab, "id" | "label" | "number">>({
  thread,
  items,
  active,
  onSelect,
  status,
}: {
  thread: string
  items: T[]
  active: string
  onSelect: (tab: T) => void
  status?: (tab: T) => "sending" | "answered" | "error" | undefined
}) {
  // Branch numbers and parent links belong to the conversation. Only the
  // presentation order is local, and newly created branches go at the end.
  const key = "folio-branches-" + thread
  const [order, setOrder] = useState(() => savedIds(key) || [])
  const remaining = new Map(items.map((tab) => [tab.id, tab]))
  const tabs: T[] = []
  for (const id of order) {
    const tab = remaining.get(id)
    if (tab) tabs.push(tab)
    remaining.delete(id)
  }
  tabs.push(...remaining.values())
  return (
    <TabStrip
      id="branchTabs"
      items={tabs}
      active={active}
      select={onSelect}
      title={(tab) => tab.label || "未送信"}
      move={(from, to) => {
        const next = moved(tabs.map((t) => t.id), from, to)
        setOrder(next)
        localStorage.setItem(key, JSON.stringify(next))
      }}
    >
      {(tab) => {
        const state = status?.(tab)
        return (
          <>
            {state === "sending" ? (
              <LoaderCircle className="sending" aria-label="回答待ち" />
            ) : !!tab.number && <GitBranch />}
            {tabLabel(tab)}
            {state === "answered" ? (
              <span className="tab-status answered">新しい回答</span>
            ) : state === "error" ? (
              <span className="tab-status error">エラー</span>
            ) : !tab.label && <span className="unsent" />}
          </>
        )
      }}
    </TabStrip>
  )
}
