import { useEffect, useMemo, useRef, useState, type DragEvent } from "react"
import {
  Archive,
  ArrowUpDown,
  BookOpen,
  Check,
  ChevronDown,
  ChevronRight,
  FilePlus2,
  FileText,
  Folder,
  FolderInput,
  FolderOpen,
  FolderPlus,
  FolderSync,
  FolderUp,
  Inbox,
  LibraryBig,
  ListTree,
  MessageSquare,
  PanelLeft,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react"
import {
  api,
  formatNames,
  type FileInfo,
  type FileSelection,
  type Folder as Directory,
  type Library,
  type LibraryScope,
  type Listing,
} from "./api"
import { fileClicks, type Activity, type OpenDocument } from "./DocumentTabs"
import { Icon, Modal } from "./ui"
import { Sidebar } from "./Sidebar"
import { LibraryChat } from "./LibraryChat"
import type { ModelControls } from "./CodexSettings"
import { DirectoryDialog, progress, syncNow, useDirectories } from "./DirectoryImport"

const pageSize = 50
const dragType = "application/x-folio-document"
type Entry = Library["docs"][number]
type Common = {
  library: Library
  open: OpenDocument
  rename: (doc: FileInfo) => void
  sample: () => void
}

function useListing(library: Library, folder: string, active: boolean) {
  const [query, setQuery] = useState("")
  const [format, setFormat] = useState("")
  const [sort, setSort] = useState("recent")
  const [page, setPage] = useState(0)
  const [response, setResponse] = useState<{
    key: string
    library: Library
    result?: Listing
    error?: string
  }>()
  const scope: LibraryScope = { folder, q: query, format }
  const key = new URLSearchParams({ ...scope, sort, offset: String(page * pageSize) }).toString()
  const current = response?.key === key && response.library === library ? response : undefined
  useEffect(() => {
    if (!active) return
    let ignore = false
    const timer = window.setTimeout(
      () => {
        api<Listing>("library/files?" + key).then(
          (result) => {
            if (ignore) return
            if (!result.docs.length && page)
              setPage(Math.max(0, Math.ceil(result.count / pageSize) - 1))
            else setResponse({ key, library, result })
          },
          (error) => {
            if (!ignore) setResponse({ key, library, error: error.message })
          },
        )
      },
      query ? 160 : 0,
    )
    return () => {
      ignore = true
      clearTimeout(timer)
    }
  }, [active, key, library])
  const result = current?.result
  function reset() {
    setQuery("")
    setFormat("")
    setPage(0)
  }
  const filters = (clear?: () => void) => (
    <div className="catalog-filters">
      <label className="catalog-search">
        <Search />
        <input
          type="search"
          aria-label="文書を検索"
          placeholder="ファイル名・プロジェクトで検索"
          autoFocus={!clear}
          maxLength={256}
          value={query}
          onChange={(e) => {
            setQuery(e.target.value)
            setPage(0)
            clear?.()
          }}
        />
      </label>
      <select
        value={format}
        aria-label="ファイル形式"
        onChange={(e) => {
          setFormat(e.target.value)
          setPage(0)
          clear?.()
        }}
      >
        <option value="">すべての形式</option>
        {Object.entries(formatNames).map(([key, label]) => (
          <option key={key} value={key}>
            {label}
          </option>
        ))}
      </select>
      {clear && (
        <label className="catalog-sort">
          <ArrowUpDown />
          <select
            value={sort}
            aria-label="並び順"
            onChange={(e) => {
              setSort(e.target.value)
              setPage(0)
            }}
          >
            <option value="recent">
              {folder === "archive" ? "履歴の新しい順" : "最近開いた順"}
            </option>
            <option value="name">名前順</option>
            <option value="pages">ページ数順</option>
          </select>
        </label>
      )}
    </div>
  )
  const pager = result && result.count > pageSize && (
    <div className="catalog-pages">
      <button disabled={!page} onClick={() => setPage(page - 1)}>
        前へ
      </button>
      <span>
        {page * pageSize + 1}–{page * pageSize + result.docs.length} /{" "}
        {result.count.toLocaleString()} 件
      </span>
      <button disabled={(page + 1) * pageSize >= result.count} onClick={() => setPage(page + 1)}>
        次へ
      </button>
    </div>
  )
  return { scope, result, error: current?.error, filters, pager, reset, page }
}

export function QuickOpen({
  library,
  visible,
  active,
  open,
  manage,
  rename,
  pick,
  sample,
  close,
}: Common & {
  visible: FileInfo[]
  active: string
  manage: () => void
  pick: () => void
  close: () => void
}) {
  const { result, filters, pager, error, page } = useListing(library, "all", true)
  const paths = new Map(library.folders.map((f) => [f.id, f.path]))
  const tabs = new Set(visible.map((d) => d.id))
  return (
    <Modal title="文書を開く・切り替える" close={close}>
      <small>PDF（.pdf）、HTML（.html、.htm）、Markdown（.md、.markdown）</small>
      <div className="dialog-buttons library-actions">
        <button className="primary" onClick={pick}>
          <FolderOpen />
          ファイルを選ぶ
        </button>
        <button
          className="action"
          onClick={() => {
            close()
            manage()
          }}
        >
          <LibraryBig />
          文書管理
        </button>
        <button onClick={sample}>
          <BookOpen />
          サンプルを開く
        </button>
      </div>
      {filters()}
      <div className="choice-list quick-files" key={page}>
        {!result ? (
          <small>{error || "読み込み中…"}</small>
        ) : !result.count ? (
          <small>一致する文書がありません。</small>
        ) : (
          result.docs.map((d) => (
            <div className="library-file" key={d.id}>
              <button
                aria-pressed={active === d.id}
                {...fileClicks((focus) => {
                  if (focus) close()
                  open(d, focus)
                })}
              >
                <small>
                  {formatNames[d.format]}　{d.total} ページ　{d.folder && paths.get(d.folder)}　
                  {d.project}
                  {tabs.has(d.id) && "　開いています"}
                </small>
                {d.name}
              </button>
              <Icon name={Pencil} title={d.name + " のファイル名を変更"} action={() => rename(d)} />
            </div>
          ))
        )}
      </div>
      {pager}
    </Modal>
  )
}

type Props = Common & ModelControls & {
  active: boolean
  folder: string
  setFolder: (folder: string) => void
  reload: () => Promise<Library>
  recent?: FileInfo
  loading: boolean
  add: (folder: string) => void
  directory: (folder: string) => void
  dialog?: string
  close: () => void
  settings: () => void
  report: (text: string) => void
  activity: (next?: Activity) => void
}

function FolderDialog({
  current,
  editing,
  close,
  saved,
}: {
  current?: Directory
  editing: boolean
  close: () => void
  saved: (folder: string) => Promise<void>
}) {
  const [name, setName] = useState(editing ? current!.name : "")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  return (
    <Modal title={editing ? "フォルダ名を変更" : "新しいフォルダ"} close={close}>
      <form
        onSubmit={async (e) => {
          e.preventDefault()
          if (busy || !name.trim()) return
          setBusy(true)
          try {
            if (editing) {
              await api("library/folders/" + current!.id, { name }, "PUT")
              await saved(current!.id)
            } else {
              const created = await api<{ id: string }>("library/folders", {
                name,
                parent: current?.id,
              })
              await saved(created.id)
            }
          } catch (err) {
            setError((err as Error).message)
            setBusy(false)
          }
        }}
      >
        {!editing && <p className="folder-parent">作成先　{current?.path || "最上位"}</p>}
        <input
          autoFocus
          className="line"
          aria-label="フォルダ名"
          placeholder="フォルダ名"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        {error && (
          <p className="chat-error" role="alert">
            {error}
          </p>
        )}
        <div className="dialog-buttons">
          <button type="button" onClick={close}>
            キャンセル
          </button>
          <button type="submit" disabled={!name.trim() || busy} className="primary">
            {editing ? "変更する" : "作成"}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function MoveDialog({
  folders,
  count,
  move,
  close,
}: {
  folders: Directory[]
  count: number
  move: (id: string) => void
  close: () => void
}) {
  const [query, setQuery] = useState("")
  const [target, setTarget] = useState<string>()
  return (
    <Modal title={count + " 件の文書を移動"} close={close}>
      <input
        autoFocus
        type="search"
        className="line"
        aria-label="移動先を検索"
        placeholder="移動先を検索"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="choice-list folder-targets">
        {[{ id: "", path: "未整理" }, ...folders]
          .filter((f) => f.path.toLowerCase().includes(query.toLowerCase()))
          .map((f) => (
            <button key={f.id} aria-pressed={f.id === target} onClick={() => setTarget(f.id)}>
              <Folder />
              {f.path}
              {f.id === target && <Check />}
            </button>
          ))}
      </div>
      <div className="dialog-buttons">
        <button onClick={close}>キャンセル</button>
        <button className="primary" disabled={target === undefined} onClick={() => move(target!)}>
          ここに移動
        </button>
      </div>
    </Modal>
  )
}

function folderIndex(library: Library) {
  const tree = new Map<string | null, Directory[]>()
  const byId = new Map<string, Directory>()
  let unfiled = library.count
  for (const f of library.folders) {
    const folder = { ...f }
    const siblings = tree.get(f.parent) ?? []
    siblings.push(folder)
    tree.set(f.parent, siblings)
    byId.set(f.id, folder)
    unfiled -= f.count
  }
  // Parents precede descendants in path order. Folder listings include descendants.
  for (const f of Array.from(byId.values()).reverse()) {
    if (f.parent) byId.get(f.parent)!.count += f.count
  }
  return { tree, byId, unfiled }
}

export function LibraryManager(props: Props) {
  const {
    active,
    library,
    folder,
    setFolder,
    open,
    rename,
    loading,
    add,
    directory,
    sample,
    recent,
    report,
    reload,
  } = props
  const { scope, result, error, filters, pager, reset, page } = useListing(library, folder, active)
  const { tree, byId, unfiled } = useMemo(() => folderIndex(library), [library])
  const current = byId.get(folder)
  const archived = folder === "archive"
  const title =
    current?.name ?? (folder === "all" ? "すべての文書" : archived ? "同期履歴" : "未整理")
  const [selected, setSelected] = useState<Map<string, Entry>>(new Map())
  // "All" is a query, so it must stay bound to the snapshot the user selected.
  // Explicit IDs are checked individually by the server.
  const [allVersion, setAllVersion] = useState<number>()
  const all = allVersion !== undefined
  const stale = all && !!result && result.version !== allVersion
  const [modal, setModal] = useState<"create" | "rename" | "move" | "directory">()
  const directories = useDirectories(
    active,
    modal === "directory",
    library.version,
    all || !!selected.size,
    reload,
  )
  const running = directories.tasks.find((t) => t.state === "running")
  const synced = new Map(
    directories.tasks.filter((t) => t.mode !== "once").map((t) => [t.folder, t]),
  )
  const source = synced.get(folder)
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const [drawer, setDrawer] = useState(false)
  const [chat, setChat] = useState(false)
  const [drag, setDrag] = useState<string>()
  const [over, setOver] = useState<string>()
  const head = useRef<HTMLInputElement>(null)
  // In "select all" mode only keep exceptions, including those on other pages.
  const included = (id: string) => !stale && all !== selected.has(id)
  const selectedCount = all ? Math.max(0, (result?.count || 0) - selected.size) : selected.size
  const checked = !!result?.docs.length && result.docs.every((d) => included(d.id))
  const filtered = !!(scope.q || scope.format)
  const ids = selected.size && !all ? [...selected.keys()] : undefined
  const exclude = selected.size && all ? [...selected.keys()] : undefined
  const selection: FileSelection | undefined =
    result && result.count && !stale
      ? { ...scope, version: allVersion ?? result.version, ids, exclude }
      : undefined
  const count = selectedCount || result?.count || 0
  const markedPages = [...selected.values()].reduce((n, d) => n + d.total, 0)
  const pages = ids ? markedPages : (result?.pages || 0) - markedPages
  const label = selectedCount
    ? selectedCount === 1 && ids
      ? [...selected.values()][0].name
      : "選択した文書"
    : filtered
      ? "検索結果"
      : title
  const clear = () => {
    setAllVersion(undefined)
    setSelected(new Map())
  }
  const toggle = (docs: Entry[], on: boolean) => {
    const next = new Map(selected)
    for (const d of docs) {
      if (on !== all) next.set(d.id, d)
      else next.delete(d.id)
    }
    if (all && next.size === result?.count) clear()
    else setSelected(next)
  }
  useEffect(() => {
    if (head.current)
      head.current.indeterminate = !checked && !!result?.docs.some((d) => included(d.id))
  }, [selected, result, checked, active, all, stale])
  function choose(id: string) {
    setFolder(id)
    clear()
    reset()
    setDrawer(false)
  }
  useEffect(() => {
    if (folder && folder !== "all" && !current && !(archived && library.archive)) choose("all")
  }, [library, folder])
  async function changed(id: string) {
    await reload()
    setModal(undefined)
    choose(id)
    setCollapsed(new Set())
  }
  async function removeFolder() {
    if (!current || !confirm("空のフォルダ「" + current.name + "」を削除しますか？")) return
    try {
      await api("library/folders/" + current.id, undefined, "DELETE")
      await changed(current.parent || "all")
    } catch (e) {
      report((e as Error).message)
    }
  }
  async function move(destination: string, single?: string) {
    if (!selection) return
    setModal(undefined)
    try {
      const moved = await api<{ count: number }>("library/move", {
        selection: single ? { ...selection, ids: [single], exclude: undefined } : selection,
        destination,
      })
      clear()
      await reload()
      report(
        moved.count + " 件を「" + (byId.get(destination)?.path || "未整理") + "」に移動しました。",
      )
    } catch (e) {
      report((e as Error).message)
    }
  }
  function target(id: string) {
    return {
      "data-drop-target": over === id || undefined,
      onDragOver: (e: DragEvent) => {
        if (!drag || !e.dataTransfer.types.includes(dragType)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = "move"
        setOver(id)
      },
      onDragLeave: () => setOver(undefined),
      onDrop: (e: DragEvent) => {
        if (!drag || !e.dataTransfer.types.includes(dragType)) return
        e.preventDefault()
        setOver(undefined)
        void move(id, included(drag) ? undefined : drag)
        setDrag(undefined)
      },
    }
  }
  function branch(parent: string | null, depth = 0): React.ReactNode {
    return tree.get(parent)?.map((f) => {
      const expandable = tree.has(f.id)
      const expanded = !collapsed.has(f.id)
      return (
        <li key={f.id}>
          <div
            className="folder-row"
            style={{ paddingLeft: Math.min(depth, 5) * 13 }}
            data-active={folder === f.id}
            {...target(f.id)}
          >
            {expandable && (
              <button
                className="tree-arrow"
                aria-expanded={expanded}
                title={expanded ? "折りたたむ" : "展開する"}
                onClick={() => {
                  const next = new Set(collapsed)
                  if (expanded) next.add(f.id)
                  else next.delete(f.id)
                  setCollapsed(next)
                }}
              >
                {expanded ? <ChevronDown /> : <ChevronRight />}
              </button>
            )}
            <button
              className="folder-name"
              title={f.path}
              aria-current={folder === f.id ? "location" : undefined}
              onClick={() => choose(f.id)}
            >
              {synced.has(f.id) ? <FolderSync /> : folder === f.id ? <FolderOpen /> : <Folder />}
              <span className="ellipsis">{f.name}</span>
              <small>{f.count}</small>
            </button>
          </div>
          {expandable && expanded && <ul>{branch(f.id, depth + 1)}</ul>}
        </li>
      )
    })
  }
  const folderButton = (
    <button className="new-folder" onClick={() => setModal("create")}>
      <FolderPlus />
      新規フォルダ
    </button>
  )
  const destination = current?.id || ""
  const chatButton = (
    <button className="chat-opener" onClick={() => setChat(true)}>
      <MessageSquare />
      チャット
    </button>
  )
  return (
    <main
      role="tabpanel"
      id="libraryPanel"
      aria-labelledby="libraryTab"
      hidden={!active}
      className="manager"
    >
      {active && (
        <>
          {drawer && (
            <button
              aria-label="フォルダ一覧を閉じる"
              className="manager-shade"
              onClick={() => setDrawer(false)}
            />
          )}
          <Sidebar
            as="nav"
            className="folders"
            data-open={drawer}
            aria-label="フォルダ一覧"
            label="フォルダ一覧の幅"
            storageKey="folio-folder-width"
          >
            <div className="folder-heading">
              <h1>文書管理</h1>
              <Icon name={X} title="一覧を閉じる" action={() => setDrawer(false)} />
            </div>
            <button
              className="folder-name"
              aria-current={folder === "all" ? "location" : undefined}
              onClick={() => choose("all")}
            >
              <LibraryBig />
              すべての文書<small>{library.count}</small>
            </button>
            <button
              className="folder-name"
              aria-current={folder === "" ? "location" : undefined}
              onClick={() => choose("")}
              {...target("")}
            >
              <Inbox />
              未整理<small>{unfiled}</small>
            </button>
            {library.archive > 0 && (
              <button
                className="folder-name"
                aria-current={archived ? "location" : undefined}
                onClick={() => choose("archive")}
              >
                <Archive />
                同期履歴<small>{library.archive}</small>
              </button>
            )}
            <div className="folder-heading sub">
              フォルダ
              <Icon name={Plus} title="フォルダを作成" action={() => setModal("create")} />
            </div>
            <div className="folder-tree">
              <ul>{branch(null)}</ul>
              {!library.folders.length && <p>フォルダを作成して、文書をまとめられます。</p>}
            </div>
            {folderButton}
          </Sidebar>
          <section className="catalog" aria-label="文書一覧">
            <div className="catalog-header">
              <div className="catalog-heading">
                <Icon name={PanelLeft} title="フォルダ一覧" action={() => setDrawer(true)} />
                <h2 className="ellipsis" title={current?.path || title}>
                  {title}
                </h2>
                {current && (
                  <>
                    <Icon
                      name={Pencil}
                      title="フォルダ名を変更"
                      action={() => setModal("rename")}
                    />
                    <Icon
                      name={Trash2}
                      title="空のフォルダを削除"
                      action={removeFolder}
                      disabled={!!current.count || tree.has(current.id) || synced.has(current.id)}
                    />
                  </>
                )}
                {chatButton}
              </div>
              <div className="catalog-actions">
                {folderButton}
                <button
                  className="action directory-button"
                  aria-label="パスで取り込み・同期"
                  aria-haspopup="dialog"
                  onClick={() => setModal("directory")}
                >
                  <FolderSync />
                  {running ? progress(running) : "パスで取り込み・同期"}
                </button>
                <button
                  className="action"
                  disabled={loading}
                  onClick={() => directory(destination)}
                >
                  <FolderUp />
                  フォルダを取り込む
                </button>
                <button className="primary" disabled={loading} onClick={() => add(destination)}>
                  <FilePlus2 />
                  ファイルを追加
                </button>
              </div>
            </div>
            {archived && (
              <div className="folder-path">
                更新前の版と同期元で削除された文書です。「移動」で通常の一覧に戻せます。
              </div>
            )}
            {current && (
              <div className="folder-path">
                <button onClick={() => choose(current.parent || "all")}>
                  <ListTree />
                  上の階層
                </button>
                <span className="ellipsis" title={current.path}>
                  {current.path}
                </span>
                {tree.has(current.id) && <small>下位を含む</small>}
                {source && (
                  <button
                    className="folder-sync"
                    title={source.path}
                    disabled={source.state !== "idle"}
                    onClick={() => {
                      void syncNow(source.id).then(
                        () => {
                          directories.refresh()
                          report(
                            "同期を開始しました。「パスで取り込み・同期」で結果を確認できます。",
                          )
                        },
                        (err) => report(err.message),
                      )
                    }}
                  >
                    <FolderSync />
                    今すぐ同期
                  </button>
                )}
              </div>
            )}
            {filters(clear)}
            {recent && (
              <button className="reopen-tab" {...fileClicks((focus) => open(recent, focus))}>
                <RotateCcw />
                閉じたタブを開き直す<span className="ellipsis">{recent.name}</span>
              </button>
            )}
            <div className="catalog-selection">
              <input
                type="checkbox"
                aria-label="このページの文書をすべて選択"
                ref={head}
                checked={checked}
                disabled={!result?.count || stale}
                onChange={(e) => toggle(result!.docs, e.target.checked)}
              />
              {stale ? (
                <>
                  <span role="alert">一覧が変わりました。</span>
                  <button onClick={clear}>選び直す</button>
                </>
              ) : selectedCount ? (
                <>
                  <span>{selectedCount} 件選択</span>
                  {checked && result && result.count > selectedCount && (
                    <button
                      onClick={() => {
                        setSelected(new Map())
                        setAllVersion(result.version)
                      }}
                    >
                      全{result.count}件を選択
                    </button>
                  )}
                  <button
                    className="move-files"
                    disabled={!result}
                    onClick={() => setModal("move")}
                  >
                    <FolderInput />
                    移動
                  </button>
                  <button onClick={clear}>解除</button>
                </>
              ) : (
                <>
                  <span>{result ? result.count.toLocaleString() + " 件の文書" : "文書"}</span>
                  <Icon
                    name={RefreshCw}
                    title="一覧を更新"
                    action={() => void reload().catch((e) => report(e.message))}
                  />
                </>
              )}
            </div>
            <div
              className="catalog-list"
              key={folder + ":" + page + ":" + scope.q + ":" + scope.format}
            >
              {!result ? (
                <p className="catalog-status" role="status">
                  {error || "読み込み中…"}
                </p>
              ) : (
                result.docs.map((d) => {
                  const on = included(d.id)
                  const path = d.archived
                    ? new Date(d.archived * 1000).toLocaleString("ja-JP") + "　" + d.location
                    : d.folder
                      ? byId.get(d.folder)?.path
                      : "未整理"
                  return (
                    <div
                      className="catalog-file"
                      key={d.id}
                      data-selected={on}
                      draggable={!stale}
                      onDragStart={(e) => {
                        e.dataTransfer.setData(dragType, d.id)
                        e.dataTransfer.effectAllowed = "move"
                        setDrag(d.id)
                      }}
                      onDragEnd={() => {
                        setDrag(undefined)
                        setOver(undefined)
                      }}
                    >
                      <input
                        type="checkbox"
                        disabled={stale}
                        checked={on}
                        aria-label={d.name + " を選択"}
                        onChange={(e) => toggle([d], e.target.checked)}
                      />
                      <button
                        className="catalog-open"
                        {...fileClicks((focus) => open(d, focus))}
                        title={d.name + "　" + path + "\nホイールクリックで背面のタブに開く"}
                      >
                        <span className={"file-symbol " + d.format}>
                          <FileText />
                          {d.format === "markdown" ? "MD" : formatNames[d.format]}
                        </span>
                        <span className="file-data">
                          <span className="ellipsis">{d.name}</span>
                          <small className="ellipsis">
                            {path}
                            {d.project && "　·　" + d.project}
                          </small>
                        </span>
                        <small>{d.total} ページ</small>
                      </button>
                      <Icon
                        name={Pencil}
                        title={d.name + " のファイル名を変更"}
                        action={() => rename(d)}
                      />
                    </div>
                  )
                })
              )}
              {result?.count === 0 && (
                <div className="catalog-empty">
                  {filtered ? <Search /> : <Upload />}
                  <h3>{filtered ? "一致する文書がありません" : "ここに文書をドロップ"}</h3>
                  {filtered ? (
                    <button className="action" onClick={reset}>
                      絞り込みを解除
                    </button>
                  ) : (
                    <>
                      <p>
                        PDF、HTML、Markdown を追加できます。
                        <br />
                        原本は変更せず、このPCにコピーします。
                      </p>
                      {!library.count && (
                        <button className="action" onClick={sample}>
                          <BookOpen />
                          サンプルを開く
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
            {pager}
          </section>
          {modal === "directory" && (
            <DirectoryDialog
              library={library}
              destination={current}
              status={directories}
              close={() => setModal(undefined)}
              open={changed}
            />
          )}
          {modal === "move" && (
            <MoveDialog
              folders={library.folders}
              count={selectedCount}
              move={move}
              close={() => setModal(undefined)}
            />
          )}
          {(modal === "create" || modal === "rename") && (
            <FolderDialog
              current={current}
              editing={modal === "rename"}
              close={() => setModal(undefined)}
              saved={changed}
            />
          )}
        </>
      )}
      <LibraryChat
        {...props}
        selection={selection}
        label={
          stale
            ? "一覧が変わりました。文書を選び直してください。"
            : selection ? label : "対象の文書がありません"
        }
        count={count}
        pages={pages}
        destination={current?.path || "最上位"}
        shown={chat}
        show={setChat}
        clear={clear}
      />
    </main>
  )
}
