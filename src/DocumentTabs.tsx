import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react"
import {
  ChevronDown,
  FileText,
  LibraryBig,
  LoaderCircle,
  Pencil,
  Pin,
  PinOff,
  RotateCcw,
  Search,
  X,
} from "lucide-react"
import { formatNames, type FileInfo, type Library } from "./api"
import { moved, savedIds, TabStrip } from "./TabStrip"
import { appName, Icon, Modal } from "./ui"

const labels = {
  sending: "回答待ち",
  answered: "新しい回答",
  review: "確認待ち",
  error: "エラー",
}
export type Activity = keyof typeof labels
export type OpenDocument = (file: FileInfo, focus?: boolean) => void

export function fileClicks(open: (focus: boolean) => void) {
  return {
    onClick: () => open(true),
    onMouseDown: (e: MouseEvent) => {
      // Windows starts autoscrolling on mouse-down, before auxclick fires.
      if (e.button === 1) e.preventDefault()
    },
    onAuxClick: (e: MouseEvent) => {
      if (e.button !== 1) return
      e.preventDefault()
      open(false)
    },
  }
}

type DocumentTab = FileInfo & { activity?: Activity }
type Session = {
  // Keep mounted panels in creation order, even when their labels move.
  tabs: DocumentTab[]
  order: string[]
  active: string
  readers: string[]
  pinned: number
  recent: { id: string; index: number }[]
}
type CloseMode = "one" | "others" | "right"

function restore(docs: Library["docs"]): Session {
  const last = localStorage.getItem("folio-last")
  const byId = new Map(docs.map((doc) => [doc.id, doc]))
  const ids = savedIds("folio-tabs")
  const open = ids?.filter((id) => byId.has(id)) || []
  if (!ids && last && byId.has(last)) open.push(last)
  const pins = new Set(savedIds("folio-pinned"))
  const pinned = open.filter((id) => pins.has(id))
  const order = [...pinned, ...open.filter((id) => !pins.has(id))]
  const active = last === "library" ? "" : last && order.includes(last) ? last : order[0] || ""
  return {
    tabs: order.map((id) => byId.get(id)!),
    order,
    active,
    readers: active ? [active] : [],
    pinned: pinned.length,
    recent: [],
  }
}

// Only visited, still-open tabs may keep a PDF document and rendered pages.
// Closing a tab can retain its draft without keeping the reader alive.
function activate(session: Session, active: string) {
  const readers = session.readers.filter((id) => id !== active && session.order.includes(id))
  if (active) readers.unshift(active)
  return { ...session, active, readers: readers.slice(0, 3) }
}

// Keep a bounded undo history in memory. Pending answers retain their own
// workspace even if the user closes more tabs before the request settles.
function prune(session: Session) {
  const keep = new Set([...session.order, ...session.recent.map((t) => t.id)])
  const tabs = session.tabs.filter((t) => keep.has(t.id) || t.activity === "sending")
  return { ...session, tabs }
}

export function useDocumentTabs(docs: Library["docs"]) {
  const [session, setSession] = useState(() => restore(docs))
  const { tabs, order, active, pinned, recent, readers } = session
  // New tabs can precede the library refresh during a multi-file import.
  const names = useMemo(() => new Map(docs.map((d) => [d.id, d.name])), [docs])
  const byId = new Map(tabs.map((t) => [t.id, { ...t, name: names.get(t.id) ?? t.name }]))
  const visible = order.map((id, i) => ({ ...byId.get(id)!, pinned: i < pinned }))
  const closed = recent.map(({ id }) => byId.get(id)!)
  const selected = byId.get(active)
  useEffect(() => {
    localStorage.setItem("folio-tabs", JSON.stringify(order))
    localStorage.setItem("folio-pinned", JSON.stringify(order.slice(0, pinned)))
  }, [order, pinned])
  useEffect(() => {
    localStorage.setItem("folio-last", active || "library")
    document.title = `${selected?.name ?? "文書管理"} — ${appName}`
  }, [active, selected?.name])

  function open({ id, name, format, extension, total }: FileInfo, focus = true) {
    setSession((s) => {
      // The empty ID is the library tab, also when no documents are open yet.
      const active = focus ? id : s.active
      if (s.order.includes(id)) return active === s.active ? s : activate(s, active)
      const order = s.order.slice()
      const index = s.recent.find((t) => t.id === id)?.index ?? order.length
      order.splice(Math.max(s.pinned, index), 0, id)
      return activate(
        {
          ...s,
          order,
          recent: s.recent.filter((t) => t.id !== id),
          tabs: s.tabs.some((t) => t.id === id)
            ? s.tabs
            : [...s.tabs, { id, name, format, extension, total }],
        },
        active,
      )
    })
  }
  function close(id: string, mode: CloseMode = "one") {
    setSession((s) => {
      const index = s.order.indexOf(id)
      if (index < 0) return s
      const removed: Session["recent"] = []
      const order = s.order.filter((key, i) => {
        if (i < s.pinned) return true
        const remove = mode === "one" ? i === index : mode === "others" ? i !== index : i > index
        if (remove) removed.push({ id: key, index: i })
        return !remove
      })
      if (!removed.length) return s
      const next = mode === "one" ? order[index] || order[index - 1] : id
      const active = !s.active || order.includes(s.active) ? s.active : next || ""
      const recent = [...removed, ...s.recent].slice(0, 10)
      return activate(prune({ ...s, order, recent }), active)
    })
  }
  function pin(id: string) {
    setSession((s) => {
      const i = s.order.indexOf(id)
      if (i < 0) return s
      const unpin = i < s.pinned
      const to = unpin ? s.pinned - 1 : s.pinned
      return { ...s, pinned: s.pinned + (unpin ? -1 : 1), order: moved(s.order, id, s.order[to]) }
    })
  }
  function move(from: string, to: string) {
    setSession((s) => ({ ...s, order: moved(s.order, from, to) }))
  }
  const activity = useCallback((id: string, value?: Activity) => {
    setSession((s) => {
      if (s.tabs.find((t) => t.id === id)?.activity === value) return s
      const tabs = s.tabs.map((t) => (t.id === id ? { ...t, activity: value } : t))
      return prune({ ...s, tabs })
    })
  }, [])
  const manage = () => setSession((s) => ({ ...s, active: "" }))
  return { tabs, visible, closed, active, readers, open, close, activity, pin, move, manage }
}

type Documents = ReturnType<typeof useDocumentTabs>
type VisibleTab = Documents["visible"][number]

function Status({ tab }: { tab: DocumentTab }) {
  return (
    tab.activity && <span className={"tab-status " + tab.activity}>{labels[tab.activity]}</span>
  )
}

function TabPicker({ documents, dismiss }: { documents: Documents; dismiss: () => void }) {
  const { visible, active, closed, pin, close, open } = documents
  const [query, setQuery] = useState("")
  const input = useRef<HTMLInputElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const normalize = (s: string) => s.normalize("NFKC").toLowerCase()
  const match = (t: FileInfo) => normalize(t.name).includes(normalize(query.trim()))
  const current = visible.filter(match)
  const recent = closed.filter(match)
  function choose(tab: DocumentTab) {
    dismiss()
    open(tab)
  }
  useEffect(() => input.current?.focus(), [])
  return (
    <Modal title="文書タブ" close={dismiss}>
      <div
        className="tab-picker"
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          const rows = list.current!.querySelectorAll<HTMLButtonElement>(".pick-tab")
          if (!rows.length) return
          const index = [...rows].indexOf(e.target as HTMLButtonElement)
          if (e.key === "Enter" && e.target === input.current) {
            e.preventDefault()
            rows[0].click()
            return
          }
          if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
          e.preventDefault()
          const next = index + (e.key === "ArrowDown" ? 1 : -1)
          if (next === -1 || next === rows.length) input.current?.focus()
          else (rows[next] || rows[rows.length - 1]).focus()
        }}
      >
        <label className="tab-filter">
          <Search />
          <input
            ref={input}
            type="search"
            aria-label="タブを検索"
            placeholder="ファイル名で検索"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <kbd>{navigator.platform.startsWith("Mac") ? "⌘ K" : "Ctrl K"}</kbd>
        </label>
        <div className="tab-results" ref={list}>
          {current.length > 0 && <h4>開いているタブ　{current.length}</h4>}
          {current.map((t) => (
            <div className="tab-result" key={t.id}>
              <button className="pick-tab" aria-current={active === t.id} onClick={() => choose(t)}>
                <FileText />
                <span>{t.name}</span>
                <Status tab={t} />
              </button>
              <Icon
                name={t.pinned ? PinOff : Pin}
                title={t.name + (t.pinned ? " の固定を解除" : " を固定")}
                action={() => pin(t.id)}
              />
              {!t.pinned && (
                <Icon name={X} title={t.name + " を閉じる"} action={() => close(t.id)} />
              )}
            </div>
          ))}
          {recent.length > 0 && <h4>最近閉じたタブ</h4>}
          {recent.map((t) => (
            <button
              className="pick-tab"
              key={t.id}
              {...fileClicks((focus) => (focus ? choose(t) : open(t, false)))}
            >
              <RotateCcw />
              <span>{t.name}</span>
              <Status tab={t} />
            </button>
          ))}
          {!current.length && !recent.length && <p>一致するタブはありません。</p>}
        </div>
      </div>
    </Modal>
  )
}

type MenuPosition = { id: string; x: number; y: number }

function TabMenu({
  position,
  documents,
  rename,
  dismiss,
}: {
  position: MenuPosition
  documents: Documents
  rename: (tab: FileInfo) => void
  dismiss: () => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const { visible, closed, pin, close, open } = documents
  const { id, x, y } = position
  const tab = visible.find((t) => t.id === id)!
  useLayoutEffect(() => {
    const el = ref.current!
    el.showPopover()
    el.style.left = Math.max(6, Math.min(x, innerWidth - el.offsetWidth - 6)) + "px"
    el.style.top = Math.max(6, Math.min(y, innerHeight - el.offsetHeight - 6)) + "px"
    el.querySelector("button")?.focus({ preventScroll: true })
  }, [position])
  useEffect(() => {
    // Chromium can dispatch contextmenu before pointerup. Auto-dismiss
    // would then close the new popover on that same right click.
    const outside = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) dismiss()
    }
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("focusin", outside, true)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("focusin", outside, true)
    }
  }, [dismiss])
  return (
    <div
      popover="manual"
      ref={ref}
      className="tab-menu"
      aria-label={tab.name}
      onClick={(e) => {
        if ((e.target as Element).closest("button")) dismiss()
      }}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === "Escape") {
          dismiss()
          document.getElementById("doc-" + id)?.focus()
        }
        if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
        e.preventDefault()
        const buttons = [...ref.current!.querySelectorAll<HTMLButtonElement>("button:enabled")]
        const index = buttons.indexOf(e.target as HTMLButtonElement)
        const delta = e.key === "ArrowDown" ? 1 : -1
        buttons[(index + delta + buttons.length) % buttons.length].focus()
      }}
    >
      <button onClick={() => pin(id)}>
        {tab.pinned ? <PinOff /> : <Pin />}
        {tab.pinned ? "固定を解除" : "タブを固定"}
      </button>
      <button onClick={() => rename(tab)}>
        <Pencil />
        ファイル名を変更
      </button>
      <hr />
      <button disabled={tab.pinned} onClick={() => close(id)}>
        <X />
        タブを閉じる
      </button>
      <button
        disabled={!visible.some((t) => !t.pinned && t.id !== id)}
        onClick={() => close(id, "others")}
      >
        ほかのタブを閉じる
      </button>
      <button
        disabled={!visible.slice(visible.indexOf(tab) + 1).some((t) => !t.pinned)}
        onClick={() => close(id, "right")}
      >
        右側のタブを閉じる
      </button>
      <hr />
      <button disabled={!closed.length} onClick={() => open(closed[0])}>
        <RotateCcw />
        閉じたタブを開き直す
      </button>
    </div>
  )
}

export function DocumentTabs({
  rename,
  managing,
  ...documents
}: Documents & { rename: (doc: FileInfo) => void; managing?: Activity }) {
  const { visible, active, open, close, move } = documents
  const [picker, setPicker] = useState(false)
  const [menu, setMenu] = useState<MenuPosition>()
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (
        !(e.ctrlKey || e.metaKey) ||
        e.altKey ||
        e.shiftKey ||
        e.key.toLowerCase() !== "k" ||
        e.isComposing ||
        document.querySelector("dialog[open]")
      )
        return
      e.preventDefault()
      setMenu(undefined)
      setPicker(true)
    }
    window.addEventListener("keydown", key)
    return () => window.removeEventListener("keydown", key)
  }, [])
  function title(tab: VisibleTab) {
    const status = tab.activity && labels[tab.activity]
    return tab.name + (tab.pinned ? "　固定済み" : "") + (status ? "　" + status : "")
  }
  return (
    <div className="document-tabs">
      <div className="document-navigation" role="tablist" aria-label="文書">
        <button
          id="libraryTab"
          role="tab"
          title="文書管理"
          aria-controls="libraryPanel"
          aria-selected={!active}
          tabIndex={active ? -1 : 0}
          onClick={documents.manage}
          onKeyDown={(e) => {
            if (e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return
            const tab =
              e.key === "ArrowRight"
                ? visible[0]
                : e.key === "ArrowLeft" || e.key === "End"
                  ? visible.at(-1)
                  : undefined
            if (tab) {
              e.preventDefault()
              document.getElementById("doc-" + tab.id)?.focus()
              open(tab)
            }
          }}
        >
          {managing === "sending" ? <LoaderCircle className="sending" /> : <LibraryBig />}
          文書管理
          {managing && managing !== "sending" && (
            <span className={"tab-status " + managing}>{labels[managing]}</span>
          )}
        </button>
        {visible.length > 0 && (
          <TabStrip
            id="documentTabs"
            items={visible}
            active={active}
            select={open}
            home={documents.manage}
            close={close}
            rename={rename}
            title={title}
            move={move}
            menu={(tab, x, y) => setMenu({ id: tab.id, x, y })}
            actions={(tab, current) => (
              <>
                {current && (
                  <Icon name={Pencil} title="ファイル名を変更" action={() => rename(tab)} />
                )}
                {!tab.pinned && (
                  <button
                    className="close-document"
                    aria-label={tab.name + " を閉じる"}
                    title="文書タブを閉じる"
                    tabIndex={-1}
                    onClick={() => close(tab.id)}
                  >
                    <X />
                  </button>
                )}
              </>
            )}
          >
            {(tab, current) => (
              <>
                {tab.activity === "sending" ? (
                  <LoaderCircle className="sending" aria-label={labels.sending} />
                ) : tab.pinned ? (
                  <Pin className="pinned-tab" aria-label="固定済み" />
                ) : (
                  <FileText />
                )}
                <span className="ellipsis">{tab.name}</span>
                {tab.activity && tab.activity !== "sending" ? (
                  <Status tab={tab} />
                ) : (
                  current && <span className="badge">{formatNames[tab.format]}</span>
                )}
              </>
            )}
          </TabStrip>
        )}
      </div>
      <button
        className="tab-count"
        title="文書タブの一覧・検索（Ctrl / ⌘ + K）"
        aria-label={"文書タブの一覧　" + visible.length + "件"}
        aria-haspopup="dialog"
        aria-keyshortcuts="Control+k Meta+k"
        onClick={() => setPicker(true)}
      >
        {visible.length}
        <ChevronDown />
      </button>
      {picker && <TabPicker documents={documents} dismiss={() => setPicker(false)} />}
      {menu && visible.some((t) => t.id === menu.id) && (
        <TabMenu
          position={menu}
          documents={documents}
          rename={rename}
          dismiss={() => setMenu(undefined)}
        />
      )}
    </div>
  )
}
