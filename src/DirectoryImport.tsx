import { useEffect, useState } from "react"
import { FolderOpen, RefreshCw, Unlink } from "lucide-react"
import { api, type Library } from "./api"
import { Modal } from "./ui"

const endpoint = "library/directories"
export const syncNow = (id: string) => api(endpoint + "/" + id + "/sync", {})
const modes = { once: "今回のみ", manual: "手動同期", auto: "自動同期" }
type Mode = keyof typeof modes
type Task = {
  id: string
  path: string
  folder: string
  mode: Mode
  state: "idle" | "queued" | "running"
  checked: number | null
  result: {
    done: number
    total: number
    added: number
    updated: number
    reused: number
    unchanged: number
    removed: number
    failed: number
    errors: string[]
    cancelled: boolean
  }
}
type Status = { tasks: Task[]; version: number }

export function useDirectories(
  active: boolean,
  visible: boolean,
  version: number,
  selecting: boolean,
  reload: () => Promise<Library>,
) {
  const [tasks, setTasks] = useState<Task[]>([])
  const [error, setError] = useState("")
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (!active) return
    if (version === undefined) {
      setError("パス指定を使うにはサーバーを再起動して画面を再読み込みしてください。")
      return
    }
    let ignore = false
    let timer = 0
    async function poll() {
      try {
        const state = await api<Status>(endpoint)
        if (ignore) return
        setTasks(state.tasks)
        setError("")
        const busy = state.tasks.some((t) => t.state !== "idle")
        // Keep a cross-page selection bound to its original catalog version.
        if (!busy && !selecting && state.tasks.length && version !== state.version) await reload()
        if (!ignore && (visible || busy || state.tasks.some((t) => t.mode === "auto")))
          timer = window.setTimeout(poll, busy ? 650 : visible ? 4000 : 15000)
      } catch (e) {
        if (ignore) return
        setError((e as Error).message)
        timer = window.setTimeout(poll, 10000)
      }
    }
    void poll()
    return () => {
      ignore = true
      window.clearTimeout(timer)
    }
  }, [active, visible, version, selecting, reload, revision])
  return { tasks, error, refresh: () => setRevision((n) => n + 1) }
}

export function progress(task: Task) {
  const r = task.result
  if (task.state === "queued") return "待機中"
  if (task.state === "running") {
    if (r.cancelled) return "中止中…"
    if (!r.total) return "検索中…"
    return (task.mode === "once" ? "取り込み中 " : "同期中 ") + r.done + " / " + r.total
  }
  if (r.cancelled) return "中止しました"
  if (!task.checked) return "未完了"
  if (r.failed) return r.failed + "件のエラー"
  if (!r.total && !r.removed) return "対象ファイルなし"
  return "完了"
}

function summary(r: Task["result"]) {
  return [
    ["追加", r.added],
    ["更新", r.updated],
    ["変更なし", r.unchanged],
    ["同じ内容", r.reused],
    ["移動・削除", r.removed],
  ]
    .filter(([, count]) => count)
    .map(([label, count]) => label + " " + count + "件")
    .join("　")
}

type Props = {
  library: Library
  destination?: Library["folders"][number]
  status: ReturnType<typeof useDirectories>
  close: () => void
  open: (id: string) => Promise<void>
}

export function DirectoryDialog({ library, destination, status, close, open }: Props) {
  const [path, setPath] = useState("")
  const [mode, setMode] = useState<Mode>("once")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const leaf = path.trim().split("/").filter(Boolean).at(-1)
  const folders = new Map(library.folders.map((f) => [f.id, f.path]))

  async function perform(action: () => Promise<unknown>) {
    if (busy) return
    setError("")
    setBusy(true)
    try {
      await action()
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(false)
      status.refresh()
    }
  }

  return (
    <Modal title="パスで取り込み・同期" close={close} wide>
      <div className="directory-import">
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (!path.trim()) return
            void perform(async () => {
              await api(endpoint, { path: path.trim(), destination: destination?.id, mode })
              setPath("")
            })
          }}
        >
          <label>
            フォルダのパス
            <input
              autoFocus
              className="line"
              placeholder="/home/user/project/docs"
              autoComplete="off"
              spellCheck={false}
              maxLength={4096}
              value={path}
              onChange={(e) => {
                setPath(e.target.value)
                setError("")
              }}
            />
          </label>
          <small>
            アプリを起動した環境の絶対パスを指定します。下位の PDF・HTML・Markdown も対象です。
          </small>
          <div className="directory-destination">
            <FolderOpen />
            取り込み先　{destination?.path || "最上位"}
            {leaf && " / " + leaf}
          </div>
          <div className="directory-controls">
            <div role="radiogroup" aria-label="取り込み方法">
              {(Object.keys(modes) as Mode[]).map((key) => (
                <label key={key}>
                  <input
                    type="radio"
                    name="directoryMode"
                    checked={mode === key}
                    onChange={() => setMode(key)}
                  />
                  {modes[key]}
                </label>
              ))}
            </div>
            <button className="primary" disabled={busy || !path.trim()}>
              {mode === "once" ? "取り込む" : "同期を開始"}
            </button>
          </div>
          <small>
            {mode === "once"
              ? "原本は変更せず、今回だけコピーします。同期元として登録しません。"
              : (mode === "auto"
                  ? "今すぐ同期し、以降はサーバー起動時と5分ごとに確認します。"
                  : "初回の取り込み後は「今すぐ同期」で更新します。") +
                "原本は変更しません。旧版や同期元で削除された文書は「同期履歴」に残ります。"}
          </small>
        </form>
        {(error || status.error) && (
          <p className="chat-error" role="alert">
            {error || status.error}
          </p>
        )}
        {status.tasks.length > 0 && (
          <>
            <h4>取り込み状況・同期元</h4>
            <small>この画面を閉じても処理は続きます。同じ内容の文書は元の場所に残ります。</small>
          </>
        )}
        {status.tasks.map((t) => {
          const route = endpoint + "/" + t.id
          const r = t.result
          const idle = t.state === "idle"
          const folder = folders.get(t.folder)
          return (
            <section className="directory-source" key={t.id} aria-label={t.path}>
              <div className="directory-info">
                <span className="badge">{modes[t.mode]}</span>
                <strong>{t.path}</strong>
              </div>
              <div className="directory-info">
                <span role="status" data-error={r.failed > 0}>
                  {progress(t)}
                </span>
                {idle && t.checked && (
                  <small>{new Date(t.checked * 1000).toLocaleString("ja-JP")}</small>
                )}
                {idle && <small>{summary(r)}</small>}
              </div>
              {!idle && (
                <progress
                  aria-label="取り込みの進捗"
                  max={r.total || 1}
                  value={t.state === "running" && r.total ? r.done : undefined}
                />
              )}
              {r.failed > 0 && (
                <details className="directory-errors">
                  <summary>エラーを確認{r.failed > r.errors.length && "（先頭20件）"}</summary>
                  {r.errors.map((s, i) => (
                    <div key={i}>{s}</div>
                  ))}
                </details>
              )}
              <div className="directory-controls">
                <button
                  className="directory-open"
                  title={folder}
                  disabled={busy}
                  onClick={() => perform(() => open(t.folder))}
                >
                  <FolderOpen />
                  <span className="ellipsis">{folder || "取り込み先を開く"}</span>
                </button>
                {!idle ? (
                  <button
                    className="action"
                    disabled={busy || r.cancelled}
                    onClick={() => perform(() => api(route + "/cancel", {}))}
                  >
                    中止
                  </button>
                ) : (
                  t.mode !== "once" && (
                    <>
                      <label>
                        <input
                          type="checkbox"
                          checked={t.mode === "auto"}
                          disabled={busy}
                          onChange={() =>
                            perform(() => api(route, { automatic: t.mode !== "auto" }, "PUT"))
                          }
                        />
                        自動同期
                      </label>
                      <button
                        className="action"
                        disabled={busy}
                        onClick={() => perform(() => syncNow(t.id))}
                      >
                        <RefreshCw />
                        今すぐ同期
                      </button>
                      <button
                        className="directory-unlink"
                        disabled={busy}
                        onClick={() => {
                          if (
                            confirm(
                              t.path +
                                " の同期を解除しますか？原本と取り込み済みの文書は残ります。",
                            )
                          )
                            void perform(() => api(route, undefined, "DELETE"))
                        }}
                      >
                        <Unlink />
                        同期を解除
                      </button>
                    </>
                  )
                )}
              </div>
            </section>
          )
        })}
      </div>
    </Modal>
  )
}
