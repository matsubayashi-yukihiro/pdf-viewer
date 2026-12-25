import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react"
import { createRoot } from "react-dom/client"
import {
  BookOpen,
  ChevronDown,
  CircleHelp,
  FileText,
  FolderOpen,
  History,
  Plus,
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
  type Library,
  type Origin,
  type Target,
  type Thread,
  type View,
} from "./api"
import { Brand, Icon, Modal } from "./ui"
import type { Engine } from "./engine"
import { Reader } from "./Reader"
import { Chat, type Draft } from "./Chat"
import { CodexSettings, useCodexChoice } from "./CodexSettings"
import "pdfjs-dist/web/pdf_viewer.css"
import "katex/dist/katex.min.css"
import "./style.css"

interface Controls {
  library: Library
  choose: () => void
  report: (text: string) => void
  reload: () => Promise<Library>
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
  live: boolean
  setLive: (b: boolean) => void
  codex: ReturnType<typeof useCodexChoice>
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

function Workspace({ initial, ...controls }: { initial: Data } & Controls) {
  const { library, choose, reload, report } = controls
  const [data, setData] = useState(initial)
  const doc = data.document,
    id = doc.id,
    base = "docs/" + id
  const engine = useRef<Engine | null>(null)
  const [view, setView] = useState<View>(() => ({
    rail: innerWidth > 1080,
    pane: innerWidth > 860,
    marks: true,
    ...doc.view,
  }))
  const state = useRef(view)
  const [page, setPage] = useState(doc.view.position?.page || 1)
  const [modal, setModal] = useState<"settings" | "threads" | "help" | "new">()
  const [live, setLive] = useState(() => {
    const saved = localStorage.getItem("folio-live")
    return library.config.ready && (saved === null ? library.config.provider === "codex" : saved === "true")
  })
  const codex = useCodexChoice()
  const config = library.config.provider === "codex" && codex.choice
    ? { ...library.config, ...codex.choice }
    : library.config
  const [draft, setDraft] = useState<Draft | undefined>(
    initial.threads.length ? undefined : { origin: { type: "doc", boxes: [] }, prompt: "" },
  )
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
    if (data.progress.indexed === doc.total) return
    const timer = setInterval(async () => {
      try {
        const progress = await api<Data["progress"]>(base + "/progress")
        setData((prev) => ({ ...prev, progress }))
        if (progress.indexed === doc.total) clearInterval(timer)
      } catch {
        clearInterval(timer)
      }
    }, 600)
    return () => clearInterval(timer)
  }, [id, data.progress.indexed === doc.total])
  useEffect(() => {
    document.title = doc.name + " — Folio"
  }, [doc.name])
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
    setDraft({ origin, prompt })
  }
  function locate(o: Origin) {
    if (narrow()) update({ pane: false })
    engine.current?.go(o)
  }
  const select = (t: Thread, tab = t.active, jump = false, mid?: string) => {
    setModal(undefined)
    setDraft(undefined)
    update({ thread: t.id, pane: true })
    setFocus(mid ? { id: mid } : undefined)
    if (tab !== t.active) {
      setData((prev) => ({
        ...prev,
        threads: prev.threads.map((row) => (row.id === t.id ? { ...row, active: tab } : row)),
      }))
      void api(base + "/tabs/" + tab + "/select", {}).catch((err) => report(err.message))
    }
    if (jump && t.origin.p) engine.current?.go(t.origin)
  }
  async function refresh(target?: Target) {
    const fresh = await api<Data>(base)
    setData(fresh)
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
      <header className="top">
        <Brand />
        <div className="sep" />
        <button className="docname" onClick={choose} title="文書を切り替える">
          <FileText />
          <span className="ellipsis">{doc.name}</span>
          <span className="badge">{formatNames[doc.format]}</span>
          <ChevronDown />
        </button>
        <div className="top-actions">
          <button id="open" title="文書を開く" onClick={choose}>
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
          <button className="primary" id="newChat" title="新しい会話" onClick={() => setModal("new")}>
            <Plus />
            <span>新しい会話</span>
          </button>
        </div>
      </header>
      <main
        className="workspace"
        style={width ? ({ "--chat": width + "px" } as CSSProperties) : undefined}
      >
        <Reader
          doc={doc}
          view={view}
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
        <Chat
          data={data}
          config={config}
          live={live}
          draft={draft}
          thread={thread}
          hidden={!view.pane}
          focus={focus}
          update={(w) => update({ width: Math.max(315, Math.min(innerWidth - 415, w)) })}
          close={() => update({ pane: false })}
          cancel={() => setDraft(undefined)}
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
          live={live}
          codex={codex}
          setLive={(value) => {
            setLive(value)
            localStorage.setItem("folio-live", String(value))
          }}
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
              本文を選択するか「範囲選択」で表や図を囲み、「質問」を押します。文字層がないページでは画像を使えます。
            </li>
            <li>
              「ここから分岐」で新しいタブを開けます。吹き出しで再開し、別の議論を参照する場合は「発言を引用」を使います。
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
  const [data, setData] = useState<Data>()
  const [files, setFiles] = useState(false)
  const [loading, setLoading] = useState(false)
  const [notice, setNotice] = useState("")
  const [drag, setDrag] = useState(false)
  const timer = useRef(0)
  const input = useRef<HTMLInputElement>(null)
  const ticket = useRef(0)
  function report(text: string) {
    setNotice(text)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setNotice(""), 4800)
  }
  async function reload() {
    const lib = await api<Library>("library")
    setLibrary(lib)
    return lib
  }
  async function open(id: string) {
    const current = ++ticket.current
    setFiles(false)
    if (id === data?.document.id) return
    try {
      const r = await api<Data>("docs/" + id)
      if (current !== ticket.current) return
      localStorage.setItem("folio-last", id)
      setData(r)
    } catch (e) {
      report((e as Error).message)
    }
  }
  useEffect(() => {
    void reload()
      .then((lib) => {
        const last = lib.docs.find((d) => d.id === localStorage.getItem("folio-last")) || lib.docs[0]
        if (last) void open(last.id)
      })
      .catch(() => report("サーバーに接続できません。"))
  }, [])
  async function importFiles(selected?: FileList) {
    setLoading(true)
    setFiles(false)
    setNotice("")
    try {
      const items = selected ? Array.from(selected) : [null]
      const errors: string[] = []
      let first = ""
      for (const file of items) {
        const form = new FormData()
        if (file) form.append("file", file)
        try {
          const doc = await api<Doc>(file ? "import" : "sample", file ? form : {})
          if (!first) {
            first = doc.id
            await open(first)
          }
        } catch (e) {
          errors.push((file ? file.name + "　" : "") + (e as Error).message)
        }
      }
      if (first) await reload()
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
        {library?.docs.map((d) => (
          <button key={d.id} aria-pressed={data?.document.id === d.id} onClick={() => open(d.id)}>
            <small>
              {formatNames[d.format]}　{d.total} ページ　{d.project}
            </small>
            {d.name}
          </button>
        ))}
      </div>
    </>
  )
  return (
    <div
      className="app"
      onDragOver={(e) => {
        e.preventDefault()
        setDrag(true)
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
      {data && library ? (
        <Workspace
          key={data.document.id}
          initial={data}
          library={library}
          choose={() => setFiles(true)}
          reload={reload}
          report={report}
        />
      ) : (
        <main className="welcome">
          <section>
            <Brand />
            <h1>文書を開く</h1>
            <p>PDF、HTML、Markdownをここにドロップして、読んでいる箇所から会話を始められます。</p>
            {options}
            <small>文書と会話はこのPCに保存されます。閲覧時に外部送信は行いません。</small>
          </section>
        </main>
      )}
      {files && (
        <Modal title="文書を開く・切り替える" close={() => setFiles(false)}>
          <small>PDF（.pdf）、HTML（.html、.htm）、Markdown（.md、.markdown）</small>
          {options}
        </Modal>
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
