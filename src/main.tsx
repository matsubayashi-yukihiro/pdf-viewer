import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react"
import { createRoot } from "react-dom/client"
import {
  BookOpen,
  CircleHelp,
  FileText,
  FolderOpen,
  History,
  Pencil,
  Plus,
  RotateCcw,
  Scan,
  Settings2,
  Trash2,
  Upload,
} from "lucide-react"
import {
  api,
  formatNames,
  pageLabel,
  type Data,
  type Doc,
  type FileInfo,
  type Library,
  type Origin,
  type Position,
  type Target,
  type Thread,
  type View,
} from "./api"
import { Brand, Icon, Modal } from "./ui"
import type { Engine } from "./engine"
import { Reader } from "./Reader"
import { Chat, type Draft } from "./Chat"
import { CodexSettings, useCodexChoice } from "./CodexSettings"
import { DocumentTabs, useDocumentTabs, type Activity } from "./DocumentTabs"
import { Rename } from "./Rename"
import "pdfjs-dist/web/pdf_viewer.css"
import "katex/dist/katex.min.css"
import "./style.css"

interface Controls {
  library: Library
  report: (text: string) => void
  reload: () => Promise<Library>
  live: boolean
  setLive: (b: boolean) => void
  codex: ReturnType<typeof useCodexChoice>
}

function selectedModel({ config }: Library, { choice }: Controls["codex"]) {
  return config.provider === "codex" && choice ? { ...config, ...choice } : config
}

function Settings({
  data,
  library,
  live,
  setLive,
  codex,
  refresh,
  close,
  report,
}: Controls & {
  data: Data
  refresh: () => Promise<void>
  close: () => void
}) {
  const d = data.document,
    config = library.config
  const [project, setProject] = useState(d.project)
  const [note, setNote] = useState({ id: "", text: "" })
  const save = async (path: string, body?: unknown) => {
    try {
      await api("docs/" + d.id + "/" + path, body, body ? "PUT" : "DELETE")
      await refresh()
      setNote({ id: "", text: "" })
    } catch (e) {
      report((e as Error).message)
    }
  }
  return (
    <Modal title="モデルとプロジェクト" close={close}>
      <h4>回答モード</h4>
      <label className="memory">
        <input type="radio" checked={!live} onChange={() => setLive(false)} />
        模擬回答（外部送信なし）
      </label>
      <label className="memory">
        <input type="radio" disabled={!config.ready} checked={live} onChange={() => setLive(true)} />
        {config.provider === "codex" ? "Codex" : config.model}　{config.vision ? "画像対応" : "文字入力のみ"}
      </label>
      {live && config.provider === "codex" && config.effort && (
        <CodexSettings defaults={{ model: config.model, effort: config.effort }} {...codex} />
      )}
      <div className="endpoint">{config.url || "無効な接続先"}</div>
      {config.provider === "codex" ? (
        <p>
          {config.ready
            ? "送信すると、Codex CLI のログインを使って質問と資料を OpenAI に送ります。内容は質問欄の「送信内容」で確認できます。"
            : "Codex CLI が見つかりません。PATH または FOLIO_CODEX_BIN を確認して再起動してください。"}
        </p>
      ) : (
        <p>
          {config.ready
            ? "送信すると、質問と資料をこの接続先に送ります。"
            : "接続設定とサーバー側のAPIキーを確認してください。"}{" "}
          接続先とモデルは .folio.toml で設定できます。
        </p>
      )}
      <h4>この文書のプロジェクト</h4>
      <div className="formrow">
        <input
          className="line"
          placeholder="未所属"
          list="projects"
          value={project}
          onChange={(e) => setProject(e.target.value)}
        />
        <datalist id="projects">
          {library.projects.map((name) => (
            <option key={name}>{name}</option>
          ))}
        </datalist>
        <button className="action" onClick={() => save("project", { project })}>
          適用
        </button>
        {d.project && (
          <button
            className="action"
            onClick={() => {
              setProject("")
              save("project", { project: "" })
            }}
          >
            解除
          </button>
        )}
      </div>
      {d.project ? (
        <>
          <h4>「{d.project}」の記憶</h4>
          {data.memory.map((m) => (
            <div key={m.id} className="formrow">
              <button className="note-text" onClick={() => setNote(m)}>
                {m.text}
              </button>
              <Icon
                name={Trash2}
                title="記憶を削除"
                action={() => {
                  if (confirm("このプロジェクトから記憶を削除しますか？")) save("memory/" + m.id)
                }}
              />
            </div>
          ))}
          <textarea
            className="line"
            rows={3}
            value={note.text}
            placeholder="共有する用語、目的、前提など"
            onChange={(e) => setNote({ ...note, text: e.target.value })}
          />
          <div className="dialog-buttons">
            {note.id && <button onClick={() => setNote({ id: "", text: "" })}>キャンセル</button>}
            <button
              className="primary"
              disabled={!note.text.trim()}
              onClick={() => save("memory", { id: note.id, text: note.text })}
            >
              {note.id ? "記憶を更新" : "記憶を追加"}
            </button>
          </div>
          <small>記憶の本文を押すと編集できます。変更は同じプロジェクトの文書に反映されます。</small>
        </>
      ) : (
        <p>
          未所属の文書では記憶を使用しません。名前を入力して適用すると同じプロジェクトの文書間で記憶を共有できます。
        </p>
      )}
      <div className="dialog-buttons">
        <button className="action" onClick={close}>
          完了
        </button>
      </div>
    </Modal>
  )
}

type Dialog = "settings" | "threads" | "help" | "new" | undefined
interface PanelProps extends Controls {
  id: string
  active: boolean
  modal: Dialog
  setModal: (modal: Dialog) => void
  onActivity: (id: string, value?: Activity) => void
}

function DocumentPanel(props: PanelProps) {
  const { id, active, library } = props
  const [data, setData] = useState<Data>()
  const [error, setError] = useState("")
  const [retry, setRetry] = useState(0)
  const loaded = useRef<Library | null>(null)
  const project = data?.document.project
  useEffect(() => {
    // Load each document on first use. A library change can update shared
    // project memory, but must never replace an in-flight chat or selection.
    if (!active || loaded.current === library || project === "") return
    let ignore = false
    setError("")
    api<Data>("docs/" + id).then(
      (next) => {
        if (ignore) return
        loaded.current = next.document.project ? library : null
        setData((prev) => (prev ? { ...prev, memory: next.memory } : next))
      },
      (e) => {
        if (!ignore) setError(e.message)
      },
    )
    return () => {
      ignore = true
    }
  }, [active, id, library, project, retry])
  return (
    <div
      id={"panel-" + id}
      className="document-panel"
      role="tabpanel"
      aria-labelledby={"doc-" + id}
      hidden={!active}
    >
      {data ? (
        <Workspace {...props} data={data} change={(fn) => setData((prev) => prev && fn(prev))} />
      ) : (
        active && (
          <div className="loading-document" role="status">
            {error || "文書を読み込んでいます…"}
            {error && (
              <button className="action" onClick={() => setRetry(retry + 1)}>
                再試行
              </button>
            )}
          </div>
        )
      )}
    </div>
  )
}

function Workspace({
  data,
  change,
  ...controls
}: PanelProps & {
  data: Data
  change: (fn: (prev: Data) => Data) => void
}) {
  const { library, reload, report, live, codex, modal, setModal, active, onActivity } = controls
  const doc = data.document,
    id = doc.id,
    base = "docs/" + id
  const engine = useRef<Engine | null>(null)
  const history = useRef<Position[]>([])
  const [view, setView] = useState<View>(() => ({
    rail: innerWidth > 1080,
    pane: innerWidth > 860,
    marks: true,
    ...doc.view,
  }))
  const state = useRef(view)
  const [page, setPage] = useState(doc.view.position?.page || 1)
  const config = selectedModel(library, codex)
  const [draft, setDraft] = useState<Draft | undefined>(
    data.threads.length ? undefined : { id: 0, origin: { type: "doc", boxes: [] }, prompt: "" },
  )
  const selection = useRef(0)
  const revision = selection.current
  function chooseDraft(next?: Omit<Draft, "id">) {
    selection.current++
    setDraft(next && { ...next, id: selection.current })
  }
  const [focus, setFocus] = useState<{ id: string }>()
  const thread = data.threads.find((t) => t.id === view.thread) || data.threads[0]
  const saveTimer = useRef<number>(0)
  const dirty = useRef(false)
  const flush = useCallback(() => {
    clearTimeout(saveTimer.current)
    if (!dirty.current) return
    dirty.current = false
    void api(base + "/view", state.current, "PUT").catch(() => {
      dirty.current = true
      report("読書位置を保存できませんでした。")
    })
  }, [id])
  const update = useCallback(
    (change: View) => {
      const next = { ...state.current, ...change }
      state.current = next
      if (Object.keys(change).some((k) => k !== "position")) setView(next)
      dirty.current = true
      clearTimeout(saveTimer.current)
      saveTimer.current = window.setTimeout(flush, 180)
    },
    [flush],
  )
  useEffect(() => {
    const leave = () => {
      const position = engine.current?.position()
      if (position) update({ position })
      flush()
    }
    window.addEventListener("pagehide", leave)
    return () => {
      window.removeEventListener("pagehide", leave)
      flush()
    }
  }, [id])
  useEffect(() => {
    if (!active || data.progress.ready) return
    const timer = setInterval(async () => {
      try {
        const progress = await api<Data["progress"]>(base + "/progress")
        change((prev) => ({ ...prev, progress }))
        if (progress.ready) clearInterval(timer)
      } catch {
        clearInterval(timer)
      }
    }, 600)
    return () => clearInterval(timer)
  }, [id, active, data.progress.ready])
  useEffect(() => {
    if (!active) flush()
  }, [active, flush])
  const narrow = () => innerWidth <= 860
  function setPageNumber(n: number) {
    setPage(n)
    setDraft((d) =>
      d?.origin.type === "page" && d.origin.p !== n ? { ...d, origin: { ...d.origin, p: n } } : d,
    )
  }
  const start = (origin: Origin, prompt = "") => {
    setModal(undefined)
    update({ pane: true })
    chooseDraft({ origin, prompt })
  }
  function locate(o: Origin) {
    if (narrow()) update({ pane: false })
    engine.current?.go(o)
  }
  const select = (t: Thread, tab = t.active, jump = false, mid?: string) => {
    setModal(undefined)
    chooseDraft()
    update({ thread: t.id, pane: true })
    setFocus(mid ? { id: mid } : undefined)
    if (tab !== t.active) {
      change((prev) => ({
        ...prev,
        threads: prev.threads.map((row) => (row.id === t.id ? { ...row, active: tab } : row)),
      }))
      void api(base + "/tabs/" + tab + "/select", {}).catch((err) => report(err.message))
    }
    if (jump && t.origin.p) engine.current?.go(t.origin)
  }
  async function refresh(target?: Target) {
    const fresh = await api<Data>(base)
    // Switching documents leaves the originating conversation selected.
    // An explicit choice within this document takes precedence over a late reply.
    if (target?.answer && selection.current !== revision) {
      change((prev) => {
        const branch = prev.threads.find((t) => t.id === target.thread)?.active
        if (!branch) return fresh
        return {
          ...fresh,
          threads: fresh.threads.map((t) =>
            t.id === target.thread ? { ...t, active: branch } : t,
          ),
        }
      })
      return
    }
    change(() => fresh)
    if (target) {
      update({ thread: target.thread })
      setDraft(undefined)
    }
  }
  const width = view.width
    ? Math.max(
        315,
        Math.min(760, innerWidth - (view.rail && innerWidth > 1080 ? 136 : 0) - 415, view.width),
      )
    : undefined
  return (
    <>
      <main
        className="workspace"
        style={width ? ({ "--chat": width + "px" } as CSSProperties) : undefined}
      >
        {active && (
          <Reader
            doc={doc}
            view={state.current}
            history={history.current}
            active={thread?.id || ""}
            progress={data.progress}
            threads={data.threads}
            draft={draft?.origin}
            engine={engine}
            start={start}
            update={update}
            onPage={setPageNumber}
            open={(t) => select(t)}
            report={report}
          />
        )}
        <Chat
          data={data}
          page={page}
          config={config}
          live={live}
          draft={draft}
          thread={thread}
          active={active}
          onActivity={onActivity}
          hidden={!view.pane}
          focus={focus}
          update={(w) => update({ width: Math.max(315, Math.min(innerWidth - 415, w)) })}
          close={() => update({ pane: false })}
          cancel={() => chooseDraft()}
          locate={locate}
          select={select}
          refresh={refresh}
          report={report}
          settings={() => setModal("settings")}
        />
      </main>
      {modal === "new" && (
        <Modal title="新しい会話" close={() => setModal(undefined)}>
          <div className="options">
            <button onClick={() => start({ type: "page", p: page, boxes: [] })}>
              <FileText />
              このページ（p.{page}）
            </button>
            <button onClick={() => start({ type: "doc", boxes: [] })}>
              <BookOpen />
              文書全体
            </button>
            <button
              onClick={() => {
                setModal(undefined)
                if (narrow()) update({ pane: false })
                document.querySelector<HTMLButtonElement>('#rect[aria-pressed="false"]')?.click()
              }}
            >
              <Scan />
              範囲を囲んで質問
            </button>
            {thread && thread.origin.boxes.length > 0 && (
              <button onClick={() => start(thread.origin)}>
                <Plus />
                同じ箇所から新しい会話
              </button>
            )}
          </div>
        </Modal>
      )}
      {modal === "threads" && (
        <Modal title="会話一覧" close={() => setModal(undefined)}>
          {!data.threads.length && (
            <p>本文を選ぶか、表や図を囲んで「質問」を押すと、会話を開始できます。</p>
          )}
          <div className="choice-list">
            {[...data.threads]
              .sort((a, b) => (a.origin.p || 0) - (b.origin.p || 0))
              .map((t) => (
                <button
                  key={t.id}
                  aria-pressed={thread === t && !draft}
                  onClick={() => select(t, t.active, true)}
                >
                  <small>
                    {pageLabel(t.origin)}　{t.tabs.length} タブ
                  </small>
                  {t.title}
                </button>
              ))}
          </div>
        </Modal>
      )}
      {modal === "settings" && (
        <Settings
          {...controls}
          data={data}
          refresh={async () => {
            await refresh()
            await reload()
          }}
          close={() => setModal(undefined)}
        />
      )}
      {modal === "help" && (
        <Modal title="Folio の使い方" close={() => setModal(undefined)}>
          <ol>
            <li>
              PDF、HTML、Markdownを選ぶか画面にドロップします。原本は変更せず、このPCにコピーします。
              HTMLとMarkdownには閲覧用のページ番号が付きます。スクリプトや外部ファイルは読み込みません。
            </li>
            <li>
              複数のファイルは上部の文書タブで切り替えます。別の文書を読んでいる間も回答を続けます。
              文書タブと会話の分岐タブはドラッグ、または Shift + ← / → で並べ替えられます。
            </li>
            <li>
              タブ数のボタンか Ctrl / ⌘ + K で文書タブを検索し、固定や開き直しができます。
              右クリックでほかのタブをまとめて閉じられます。固定したタブは左側に残ります。
              閉じても文書や会話は一覧に残り、再読み込みまでは直近10件の下書きも戻せます。
            </li>
            <li>
              タブの鉛筆か F2 でファイル名を変更できます。「AIで候補を作成」で先頭の最大2ページから
              タイトルを読み取ります。新しい名前で元の形式のファイルをダウンロードできます。
            </li>
            <li>
              本文を選択するか「範囲選択」で表や図を囲み、「質問」を押します。「解説」からは図や原文の画像を使った説明を頼めます。回答の図はクリックで拡大できます。
            </li>
            <li>
              「全文読解・範囲指定」で文書全体を読むか、「目次」や「第6章」「p.12–15」で範囲を絞ります。
              続く質問には同じ範囲を使います。対象の × で解除できます。
            </li>
            <li>
              Codex は PDF・HTML・Markdown の原文を調べ、必要な図表を拡大できます。
              最初の質問には閲覧中のページと前後1ページを補足します。「このページのみ」「選択範囲のみ」では範囲を広げません。
            </li>
            <li>
              「ここから分岐」で会話の分岐タブを開けます。吹き出しで再開し、別の議論を参照する場合は「発言を引用」を使います。
            </li>
            <li>
              出典を押すと原文に移動します。「元の位置に戻る」または Alt + ← で戻れます。Ctrl + F
              で本文を検索できます。
            </li>
          </ol>
          <p>
            Enter または矢印ボタンで送信します。事前に確認したい場合は「送信内容」を押します。回答モードとプロジェクトは歯車で設定します。
          </p>
        </Modal>
      )}
    </>
  )
}

function App() {
  const [library, setLibrary] = useState<Library>()
  const [error, setError] = useState(false)
  async function reload() {
    const lib = await api<Library>("library")
    setLibrary(lib)
    return lib
  }
  function connect() {
    setError(false)
    void reload().catch(() => setError(true))
  }
  useEffect(connect, [])
  if (library) return <LibraryView library={library} reload={reload} />
  return (
    <main className="loading-document" role="status">
      {error ? (
        <>
          サーバーに接続できません。
          <button className="action" onClick={connect}>
            再接続
          </button>
        </>
      ) : (
        "読み込み中…"
      )}
    </main>
  )
}

function LibraryView({ library, reload }: Pick<Controls, "library" | "reload">) {
  const documents = useDocumentTabs(library.docs)
  const [modal, setModal] = useState<Dialog>()
  const [live, setLive] = useState(() => {
    const saved = localStorage.getItem("folio-live")
    return (
      library.config.ready &&
      (saved === null ? library.config.provider === "codex" : saved === "true")
    )
  })
  const codex = useCodexChoice()
  const [files, setFiles] = useState(false)
  const [renaming, setRenaming] = useState<FileInfo>()
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState("")
  const [drag, setDrag] = useState(false)
  const timer = useRef(0)
  const input = useRef<HTMLInputElement>(null)
  function report(text: string) {
    setNotice(text)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setNotice(""), 4800)
  }
  async function importFiles(selected?: FileList) {
    setLoading(true)
    setModal(undefined)
    setFiles(false)
    setNotice("")
    try {
      const items = selected ? Array.from(selected) : [null]
      const errors: string[] = []
      let opened = false
      for (const file of items) {
        const form = new FormData()
        if (file) form.append("file", file)
        try {
          const doc = await api<Doc>(file ? "import" : "sample", file ? form : {})
          documents.open(doc, !opened)
          opened = true
        } catch (e) {
          errors.push((file ? file.name + "　" : "") + (e as Error).message)
        }
      }
      if (opened) await reload()
      if (errors.length) {
        const more = errors.length > 1 ? "（ほか" + (errors.length - 1) + "件）" : ""
        report(errors[0] + more)
      }
    } catch (e) {
      report((e as Error).message)
    } finally {
      setLoading(false)
    }
  }
  const pick = () => input.current?.click()
  const options = (
    <>
      <div className="dialog-buttons library-actions">
        <button className="primary" onClick={pick}>
          <FolderOpen />
          ファイルを選ぶ
        </button>
        <button className="action" onClick={() => importFiles()}>
          <BookOpen />
          サンプルを開く
        </button>
      </div>
      <div className="choice-list">
        {library.docs.map((d) => (
          <div className="library-file" key={d.id}>
            <button
              aria-pressed={documents.active === d.id}
              onClick={() => {
                setFiles(false)
                documents.open(d)
              }}
            >
              <small>
                {formatNames[d.format]}　{d.total} ページ　{d.project}
                {documents.visible.some((t) => t.id === d.id) && "　開いています"}
              </small>
              {d.name}
            </button>
            <Icon
              name={Pencil}
              title={d.name + " のファイル名を変更"}
              action={() => setRenaming(d)}
            />
          </div>
        ))}
      </div>
    </>
  )
  return (
    <div
      className="app"
      onDragOver={(e) => {
        e.preventDefault()
        if (e.dataTransfer.types.includes("Files")) setDrag(true)
      }}
      onDragLeave={(e) => {
        if (!e.relatedTarget) setDrag(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDrag(false)
        if (e.dataTransfer.files.length) void importFiles(e.dataTransfer.files)
      }}
    >
      <input
        ref={input}
        type="file"
        accept=".pdf,.html,.htm,.md,.markdown,application/pdf,text/html,text/markdown"
        multiple
        hidden
        onChange={(e) => {
          if (e.target.files?.length) void importFiles(e.target.files)
          e.target.value = ""
        }}
      />
      {documents.active ? (
        <header className="top">
          <Brand />
          <div className="sep" />
          <DocumentTabs {...documents} rename={setRenaming} />
          <div className="top-actions">
            <button id="open" title="文書を開く" onClick={() => setFiles(true)}>
              <FolderOpen />
              <span>文書を開く</span>
            </button>
            <button id="help" title="使い方" onClick={() => setModal("help")}>
              <CircleHelp />
            </button>
            <button id="settings" title="モデルとプロジェクト" onClick={() => setModal("settings")}>
              <Settings2 />
            </button>
            <button id="threads" title="会話一覧" onClick={() => setModal("threads")}>
              <History />
              <span>会話一覧</span>
            </button>
            <button
              className="primary"
              id="newChat"
              title="新しい会話"
              onClick={() => setModal("new")}
            >
              <Plus />
              <span>新しい会話</span>
            </button>
          </div>
        </header>
      ) : (
        <main className="welcome">
          <section>
            <Brand />
            <h1>文書を開く</h1>
            <p>PDF、HTML、Markdownをここにドロップして、読んでいる箇所から会話を始められます。</p>
            {documents.closed[0] && (
              <button
                className="reopen-tab"
                onClick={() => documents.open(documents.closed[0])}
              >
                <RotateCcw />閉じたタブを開き直す
                <span className="ellipsis">{documents.closed[0].name}</span>
              </button>
            )}
            {options}
            <small>文書と会話はこのPCに保存されます。閲覧時に外部送信は行いません。</small>
          </section>
        </main>
      )}
      {documents.tabs.map(({ id }) => (
        <DocumentPanel
          key={id}
          id={id}
          active={documents.active === id}
          modal={documents.active === id ? modal : undefined}
          setModal={setModal}
          onActivity={documents.activity}
          library={library}
          live={live}
          setLive={(value) => {
            setLive(value)
            localStorage.setItem("folio-live", String(value))
          }}
          codex={codex}
          reload={reload}
          report={report}
        />
      ))}
      {files && (
        <Modal title="文書を開く・切り替える" close={() => setFiles(false)}>
          <small>PDF（.pdf）、HTML（.html、.htm）、Markdown（.md、.markdown）</small>
          {options}
        </Modal>
      )}
      {renaming && (
        <Rename
          doc={renaming}
          config={selectedModel(library, codex)}
          live={live}
          close={() => setRenaming(undefined)}
          saved={() => {
            setRenaming(undefined)
            void reload().catch((e) => report(e.message))
          }}
        />
      )}
      {drag && (
        <div className="drop">
          <Upload />
          PDF、HTML、Markdownをドロップ
        </div>
      )}
      {(notice || loading) && (
        <div id="toast" role="status">
          {notice || "文書を読み込んでいます…"}
        </div>
      )}
    </div>
  )
}
createRoot(document.getElementById("root")!).render(<App />)
