import { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  ArrowRight,
  ArrowUp,
  BookOpen,
  Download,
  FileSearch,
  FileText,
  FolderTree,
  GitBranch,
  MessageSquare,
  Paperclip,
  Sparkles,
  X,
} from "lucide-react"
import {
  api,
  formatNames,
  modelLabel,
  streamed,
  type Calculation,
  type FileInfo,
  type FileSelection,
} from "./api"
import { AnswerBody } from "./AnswerBody"
import { BranchTabs, branchSelection, focusBranch, useBranchFeed } from "./ChatBranches"
import {
  InterruptedAnswer,
  PendingAnswer,
  pendingAnswer,
  type PartialReply,
  type Pending,
} from "./ChatProgress"
import { Calculations, calculationNote } from "./Calculations"
import { fileClicks, type Activity, type OpenDocument } from "./DocumentTabs"
import { appName, Icon, Modal } from "./ui"
import { Sidebar } from "./Sidebar"
import { ChatModel, type ModelControls } from "./CodexSettings"

const tasks = {
  auto: "自動判定",
  search: "検索・質問",
  organize: "フォルダ分け",
  review: "全ページをレビュー",
  markdown: "教科書（Markdown）",
  html: "教科書（HTML）",
}
type Task = keyof typeof tasks
type Read = { file: number; pages: number[]; source: { start: number; end: number }[] }
type Turn = {
  id: string
  question: string
  answer: string | null
  applied: number
  created?: FileInfo
  trace: {
    task: Task
    provider: string
    model: string
    effort?: string
    destination: string
    path: string
    count: number
    pages: number
    images: number
    batches: number
    moves?: number
    history: number
    searches?: { tool: string; query: string; hits: { file: number; p?: number }[]; missing: number }[]
    reads?: Read[]
    matches?: (FileInfo & { path: string; opened: boolean })[]
    calculations?: Calculation[]
  }
}
type Evidence = {
  id: string; name: string; path: string; total: number; to?: string
  file?: number; reads?: Read[]; hit?: boolean; modified?: string; snippets?: number[]
}
const readCount = (t: Turn["trace"]) => new Set(t.reads?.map((r) => r.file)).size
type History = {
  id: string
  title: string
  updated: number
  tabs?: { id: string; title: string; number: number }[]
}
type LibraryTab = {
  id: string
  number: number
  label: string
  thread?: string
  turns: Turn[]
  fork?: "question" | "answer"
  source?: string
  task: Task
  text: string
  pending?: Pending
  interrupted?: PartialReply
  unread?: boolean
  error?: string
}
function emptyTab(number = 0): LibraryTab {
  return { id: String(number), number, label: "", turns: [], task: "auto", text: "" }
}
const getTurns = (id: string) => api<Turn[]>("library/threads/" + id)

type Context = ModelControls & {
  active: boolean
  selection?: FileSelection
  count: number
  pages: number
  label: string
  destination: string
  open: OpenDocument
  reload: () => Promise<unknown>
  dialog?: string
  close: () => void
  settings: () => void
  report: (message: string) => void
  activity: (status?: Activity) => void
  clear: () => void
  shown: boolean
  show: (value: boolean) => void
}

function EvidenceDialog({
  turn,
  close,
  applied,
  open,
}: {
  turn: Turn
  close: () => void
  applied: () => void
  open: OpenDocument
}) {
  const { trace } = turn
  const [offset, setOffset] = useState(0)
  const [rows, setRows] = useState<Evidence[]>()
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const base = "library/turns/" + turn.id
  useEffect(() => {
    let ignore = false
    setRows(undefined)
    api<Evidence[]>(base + "/files?offset=" + offset).then(
      (data) => {
        if (!ignore) setRows(data)
      },
      (err) => {
        if (!ignore) setError(err.message)
      },
    )
    return () => {
      ignore = true
    }
  }, [base, offset])
  const proposal = !!trace.moves && !turn.applied
  async function apply() {
    setBusy(true)
    try {
      await api(base + "/apply", {})
      applied()
    } catch (err) {
      setError((err as Error).message)
      setBusy(false)
    }
  }
  async function read(id: string, focus: boolean) {
    try {
      const [file] = await api<FileInfo[]>("library/lookup", [id])
      if (file) {
        if (focus) close()
        open(file, focus)
      }
    } catch (err) {
      setError((err as Error).message)
    }
  }
  return (
    <Modal title={proposal ? "フォルダ分けの確認" : "対象と処理内容"} close={close} wide>
      <small>
        {tasks[trace.task]}　{trace.count} 件　{modelLabel(trace)}　{trace.destination}
      </small>
      <p>
        {trace.task === "search"
          ? `検索範囲 ${trace.count} 件　本文・原文の取得 ${readCount(trace)} 件　画像 ${trace.images} 枚　会話 ${trace.history} 往復`
          : trace.provider === "mock"
          ? "模擬回答・外部送信なし"
          : (trace.task === "organize"
              ? "各文書のファイル名・場所・先頭ページの抜粋"
              : "全 " + trace.pages + " ページの本文") +
            "　画像 " +
            trace.images +
            " 枚　分割数 " +
            trace.batches +
            "　会話 " +
            trace.history +
            " 往復"}
      </p>
      {trace.searches?.map((s, i) => (
        <small key={i} className="coverage">
          {s.tool === "search_files" ? "文書名・フォルダ" : "本文の抜粋"}　
          {s.query ? "「" + s.query + "」" : "一覧"}　{s.hits.length} 件を提示
          {!!s.missing && `（未索引 ${s.missing} ページ）`}
        </small>
      ))}
      {!!trace.moves && (
        <p>
          移動先の基準　{trace.path || "最上位"}　
          {turn.applied ? "適用済み" : "適用時に必要なフォルダを作成します。"}
        </p>
      )}
      <div className="choice-list catalog-evidence" key={offset}>
        {rows?.map((d) => (
          <button key={d.id} {...fileClicks((focus) => read(d.id, focus))}>
            <span>{d.file && `#${d.file}　`}{d.name}</span>
            <small>
              {d.path || "未整理"}
              {d.modified && "　更新 " + new Date(d.modified).toLocaleString()}
              {d.snippets && "　検索抜粋 p." + [...new Set(d.snippets)].join(", ")}
              {d.file && !d.reads && !d.snippets && (d.hit ? "　文書名のみ" : "　未参照")}
              {d.reads?.map((read, i) => (
                <span key={i}>
                  {read.pages.length ? "　p." + read.pages.join(", ") :
                    read.source.map((s) => `　原文 ${s.start}–${s.end} 字`).join("")}
                </span>
              ))}
              {d.to && (
                <>
                  <ArrowRight />
                  {[trace.path, d.to].filter(Boolean).join("/")}
                </>
              )}
              {!d.to && !!trace.moves && "　変更なし"}
            </small>
          </button>
        ))}
      </div>
      {trace.count > 50 && (
        <div className="catalog-pages">
          <button disabled={!offset} onClick={() => setOffset(offset - 50)}>
            前へ
          </button>
          {offset + 1}–{Math.min(offset + 50, trace.count)} / {trace.count} 件
          <button disabled={offset + 50 >= trace.count} onClick={() => setOffset(offset + 50)}>
            次へ
          </button>
        </div>
      )}
      {error && (
        <p className="chat-error" role="alert">
          {error}
        </p>
      )}
      {proposal && (
        <div className="dialog-buttons">
          <button onClick={close}>戻る</button>
          <button className="primary" disabled={!rows || busy} onClick={apply}>
            {trace.moves} 件の移動を適用
          </button>
        </div>
      )}
    </Modal>
  )
}

export function LibraryChat({
  active,
  live,
  setLive,
  codex: choices,
  selection,
  count,
  pages,
  label,
  destination,
  open,
  reload,
  dialog,
  close,
  settings,
  report,
  activity,
  clear,
  shown,
  show,
}: Context) {
  const { config } = choices
  const [tabs, setTabs] = useState(() => [emptyTab()])
  const [selected, setSelected] = useState("0")
  const tab = tabs.find((t) => t.id === selected)!
  const { text, task, thread, turns, pending, interrupted, error } = tab
  const root = tabs[0].thread
  // Bind delayed results to the tab that sent the question.
  function patch(change: Partial<LibraryTab>) {
    setTabs((list) => list.map((t) => t.id === selected ? { ...t, ...change } : t))
  }
  const [history, setHistory] = useState<History[]>()
  const [details, setDetails] = useState<Turn>()
  const [preview, setPreview] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const openingBranch = useRef<string>(undefined)
  const { attachFeed, scroll, restore, follow } = useBranchFeed(selected)
  const busy = !!pending
  const sending = tabs.some((t) => t.pending)
  const unread = tabs.some((t) => t.unread)
  const failed = tabs.some((t) => t.error)
  const codex = live && config.provider === "codex"
  useEffect(() => {
    if (!codex && task === "search") patch({ task: "auto" })
  }, [codex, task, selected])
  useEffect(() => {
    if (tab.unread && active && (shown || innerWidth > 900)) patch({ unread: false })
  }, [active, shown, tab.unread, selected])
  useEffect(() => {
    activity(sending ? "sending" : failed && !active ? "error" : unread ? "answered" : undefined)
  }, [active, sending, failed, unread, activity])
  function openConversation(list: LibraryTab[]) {
    scroll.current = {}
    setTabs(list)
    setSelected(list[0].id)
  }
  useEffect(() => {
    if (!active) return
    if (dialog === "new") {
      close()
      show(true)
      if (sending) return report("回答を待ってから新しい会話を始めてください。")
      openConversation([emptyTab()])
      requestAnimationFrame(() => input.current?.focus())
    } else if (dialog === "threads") {
      let ignore = false
      setHistory(undefined)
      api<History[]>("library/threads").then(
        (list) => {
          if (!ignore) setHistory(list)
        },
        (e) => {
          if (!ignore) {
            close()
            report(e.message)
          }
        },
      )
      return () => {
        ignore = true
      }
    }
  }, [active, dialog])
  useLayoutEffect(follow, [pending, interrupted, turns, active, shown])
  useLayoutEffect(() => {
    restore()
    if (openingBranch.current === selected && input.current) {
      openingBranch.current = undefined
      focusBranch(input.current)
    }
  }, [selected, active, shown])
  function newBranch(index: number, fork: "question" | "answer", text = "") {
    const next = emptyTab(tabs.at(-1)!.number + 1)
    next.source = selected
    next.turns = turns.slice(0, index + 1)
    if (fork === "question") next.turns[index] = { ...turns[index], answer: null }
    next.fork = fork
    next.text = text
    openingBranch.current = next.id
    setTabs((list) => [...list, next])
    setSelected(next.id)
  }
  function branchFromSelection(
    event: React.MouseEvent<HTMLElement>,
    index: number,
    fork: "question" | "answer",
  ) {
    const text = branchSelection(event)
    if (text) newBranch(index, fork, text)
  }
  function cancelBranch() {
    delete scroll.current[selected]
    setTabs((list) => list.filter((t) => t.id !== selected))
    setSelected(tabs.find((t) => t.id === tab.source)?.id ?? tabs[0].id)
  }
  async function send() {
    const q = text.trim()
    if (!q || !selection || busy) return
    setPreview(false)
    const progress = pendingAnswer(q, live, "対象を確認しています…")
    const { signal } = progress.controller
    patch({ pending: progress, error: undefined })
    delete scroll.current[selected]
    let completed = false
    try {
      const result = await streamed<{ thread: string; created: boolean }>(
        "library/ask",
        {
          selection,
          task,
          q,
          thread,
          parent: turns.at(-1)?.id,
          fork: tab.fork,
          fork_number: tab.fork && tab.number,
          connection: live
            ? {
                mode: "live",
                provider: config.provider,
                model: config.model,
                effort: config.effort,
                url: config.url,
                vision: config.vision,
              }
            : undefined,
        },
        progress.update,
        progress.controller,
      )
      completed = true
      patch({
        turns: await getTurns(result.thread),
        thread: result.thread,
        label: tab.label || q,
        fork: undefined,
        interrupted: undefined,
        text: "",
        task: "auto",
        unread: true,
      })
      if (result.created) await reload()
    } catch (e) {
      const partial = !completed && progress.partial()
      if (partial) patch({ interrupted: partial })
      if (completed || !signal.aborted) patch({ error: (e as Error).message })
      else if (!partial) report("処理の中止を依頼しました。完了済みの回答は履歴に残ります。")
    } finally {
      patch({ pending: undefined })
    }
  }
  function suggest(mode: Task, value: string) {
    patch({ task: mode, text: value })
    input.current?.focus()
  }
  if (!active) return null
  const eligible = !busy && !!selection && !!text.trim()
  const format = selection?.format as keyof typeof formatNames | undefined
  const totals = count.toLocaleString() + " 件 · " + pages.toLocaleString() + " ページ"
  const target = selection ? label + "　" + totals : label
  return (
    <>
      {shown && (
        <button
          className="manager-shade chat-shade"
          aria-label="チャットを閉じる"
          onClick={() => show(false)}
        />
      )}
      <Sidebar
        as="aside"
        className="library-chat"
        aria-label="文書管理チャット"
        data-open={shown}
        label="文書管理チャットの幅"
        storageKey="folio-library-chat-width"
      >
        <div className="panelhead">
          <MessageSquare />
          <span>文書管理<span className="chat-suffix">チャット</span></span>
          <ChatModel live={live} setLive={setLive} codex={choices} settings={settings} />
          <Icon name={X} title="チャットを閉じる" action={() => show(false)} />
        </div>
        {root && (
          <BranchTabs
            key={root}
            thread={root}
            items={tabs}
            active={selected}
            status={(t) => t.pending ? "sending" : t.error ? "error" : t.unread ? "answered" : undefined}
            onSelect={(t) => setSelected(t.id)}
          />
        )}
        <div
          className="group-feed"
          id="feed"
          role="tabpanel"
          aria-label="文書管理の会話"
          ref={attachFeed}
          onLoadCapture={follow}
        >
          {!turns.length && !busy && !interrupted && (
            <div className="library-start">
              <Sparkles />
              <h3>{codex ? "文書を探す・調べる" : "文書をまとめて扱う"}</h3>
              <p>
                {codex
                  ? "チェックした文書、未選択なら一覧全体から検索します。質問には必要な箇所だけを開き、検算や作図もできます。"
                  : "チェックした文書が対象です。未選択なら、一覧の全ページにある文書を対象にします。"}
              </p>
              <button
                onClick={() =>
                  suggest("organize", "内容が近い文書を分野ごとにフォルダ分けしてください。")
                }
              >
                <FolderTree />
                フォルダ分けを提案
                <ArrowRight />
              </button>
              <button
                onClick={() =>
                  suggest(
                    "review",
                    "各文書の主張と根拠を比較し、共通点・相違点・未解決の課題をレビューしてください。",
                  )
                }
              >
                <FileSearch />
                文書群をレビュー
                <ArrowRight />
              </button>
              <button
                onClick={() =>
                  suggest(
                    "markdown",
                    "選んだ論文を読むための教科書を、基礎から例題と解答を含めて作成してください。",
                  )
                }
              >
                <BookOpen />
                論文を読むための教科書を作成
                <ArrowRight />
              </button>
            </div>
          )}
          {turns.map((t, index) => (
            <article key={t.id} className="library-turn">
              <div
                className="user-message"
                onContextMenu={(e) => branchFromSelection(e, index, "question")}
              >
                {t.question}
              </div>
              {t.answer !== null && (
                <>
                  <div className="answer-label">
                    <Sparkles />
                    {t.trace.provider === "mock" ? "模擬回答" : appName}
                  </div>
                  <AnswerBody
                    text={t.answer}
                    id=""
                    trace={{}}
                    onContextMenu={(e) => branchFromSelection(e, index, "answer")}
                  />
                  <Calculations runs={t.trace.calculations} />
                  {t.trace.matches?.map((d) => (
                    <button
                      key={d.id}
                      className="match-file"
                      title={d.path + "/" + d.name}
                      {...fileClicks((focus) => open(d, focus))}
                    >
                      <FileText />
                      <span className="ellipsis">{d.name}</span>
                      <small>{d.opened ? "本文参照" : "候補"}</small>
                    </button>
                  ))}
                  {t.created && (
                    <div className="created-book">
                      <button
                        {...fileClicks((focus) => open(t.created!, focus))}
                        title={t.created.name}
                      >
                        <FileText />
                        <span className="ellipsis">{t.created.name}</span>
                      </button>
                      <a
                        href={"/api/docs/" + t.created.id + "/download"}
                        download
                        title="ダウンロード"
                        aria-label="ダウンロード"
                      >
                        <Download />
                      </a>
                    </div>
                  )}
                  {!!t.trace.moves &&
                    (t.applied ? (
                      <small className="done-moving">移動を適用しました</small>
                    ) : (
                      <button className="action proposal-open" onClick={() => setDetails(t)}>
                        <FolderTree />
                        分類案を確認
                      </button>
                    ))}
                  <div className="msg-actions">
                    <button className="fork" onClick={() => newBranch(index, "answer")}>
                      <GitBranch />
                      ここから分岐
                    </button>
                    <button className="group-source" onClick={() => setDetails(t)}>
                      対象と処理内容
                    </button>
                  </div>
                </>
              )}
            </article>
          ))}
          {pending ? (
            <PendingAnswer pending={pending} follow={follow} />
          ) : interrupted && (
            <InterruptedAnswer
              reply={interrupted}
              report={report}
              dismiss={() => patch({ interrupted: undefined })}
            />
          )}
        </div>
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault()
            void send()
          }}
        >
          {error && (
            <div role="alert" className="chat-error">
              {error}
            </div>
          )}
          <div className="group-target">
            <Paperclip />
            <span className="ellipsis" title={target}>
              {selection && codex && (task === "auto" || task === "search") && "検索範囲　"}
              {label}
            </span>
            {selection && <span>{totals}</span>}
          </div>
          <div className="field">
            {tab.fork && (
              <div className="branch-bar">
                <span>この発言から分岐</span>
                <Icon name={X} title="取り消す" action={cancelBranch} disabled={busy} />
              </div>
            )}
            <textarea
              id="libraryQuestion"
              ref={input}
              aria-label="文書管理への依頼"
              placeholder={codex ? "文書を探す、検算やグラフ作成を依頼…" : "整理、レビュー、教材の作成を依頼…"}
              rows={3}
              maxLength={12000}
              disabled={busy}
              value={busy ? "" : text}
              onChange={(e) => patch({ text: e.target.value })}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault()
                  void send()
                }
              }}
            />
            <div className="field-tools">
              <select
                disabled={busy}
                value={task}
                onChange={(e) => patch({ task: e.target.value as Task })}
                aria-label="依頼の種類"
              >
                {Object.entries(tasks).filter(([key]) => key !== "search" || codex).map(([key, label]) => (
                  <option key={key} value={key}>
                    {label}
                  </option>
                ))}
              </select>
              {pending ? (
                <button type="button" onClick={() => pending.controller.stop()}>
                  中止
                </button>
              ) : (
                <button type="button" disabled={!selection} onClick={() => setPreview(true)}>
                  送信内容
                </button>
              )}
              <button
                id="librarySend"
                type="submit"
                title="送信"
                aria-label="送信"
                disabled={!eligible}
                className="primary"
              >
                <ArrowUp />
              </button>
            </div>
          </div>
          {!live && (
            <button type="button" className="mock-tip" onClick={settings}>
              模擬回答中です。AIを使うにはモデルを設定
            </button>
          )}
        </form>
      </Sidebar>
      {preview && (
        <Modal title="文書管理の送信内容" close={() => setPreview(false)}>
          <div className="endpoint">
            {live ? modelLabel(config) + "　" + config.url : "模擬回答・外部送信なし"}
          </div>
          <h4>{tasks[task]}</h4>
          <p>{text || "依頼は未入力です。"}</p>
          <h4>対象</h4>
          <p>{target}</p>
          <p>
            {selection?.q && "検索語「" + selection.q + "」 "}
            {format && formatNames[format]}　作成先　{destination}
          </p>
          {live && (
            <>
              {task === "auto" && (
                <p>モデルが依頼の種類を判定してから、該当する資料を送信します。</p>
              )}
              {codex && (task === "auto" || task === "search") && (
                <p>
                  検索・質問では対象件数とページ数を伝え、必要に応じて文書名、フォルダ、同期元の更新日時、検索抜粋や開いた箇所を送ります。
                </p>
              )}
              {codex && ["auto", "search", "review"].includes(task) && <p>{calculationNote}</p>}
              {(task === "auto" || task === "organize") && (
                <p>
                  分類では文書名、フォルダ名、各文書の先頭ページの抜粋を送ります。移動には分類案の適用が必要です。
                </p>
              )}
              {task !== "organize" && task !== "search" && (
                <p>
                  {codex && task === "auto" ? "教材作成" : "全ページのレビューと教材作成"}では文書名と全ページの本文を送ります。入力上限を超える場合は複数回に分割します。教材は新しい文書として保存されます。
                </p>
              )}
              <p>
                {config.vision ? "必要なページは画像でも送ります。" : "ページ画像は送りません。"}
                同じ対象での直近の会話を最大6往復まで使用します。
              </p>
            </>
          )}
          <div className="dialog-buttons">
            <button onClick={() => setPreview(false)}>戻る</button>
            <button className="primary" disabled={!eligible} onClick={send}>
              送信
            </button>
          </div>
        </Modal>
      )}
      {dialog === "threads" && (
        <Modal title="文書管理の履歴" close={close}>
          {!history ? (
            <p>読み込み中…</p>
          ) : !history.length ? (
            <p>まだ会話がありません。</p>
          ) : (
            <div className="choice-list">
              {history.map((t) => (
                <button
                  key={t.id}
                  disabled={sending}
                  aria-pressed={t.id === root}
                  onClick={async () => {
                    try {
                      const branches = t.tabs || [{ ...t, number: 0 }]
                      const saved = await Promise.all(
                        branches.map(async (item) => ({
                          ...emptyTab(item.number),
                          thread: item.id,
                          label: item.title,
                          turns: await getTurns(item.id),
                        })),
                      )
                      openConversation(saved)
                      show(true)
                      close()
                    } catch (e) {
                      report((e as Error).message)
                      close()
                    }
                  }}
                >
                  <small>
                    {new Date(t.updated * 1000).toLocaleString("ja-JP")}
                    {t.tabs && t.tabs.length > 1 && "　" + t.tabs.length + " タブ"}
                  </small>
                  {t.title}
                </button>
              ))}
            </div>
          )}
        </Modal>
      )}
      {details && (
        <EvidenceDialog
          turn={details}
          open={open}
          close={() => setDetails(undefined)}
          applied={() => {
            setTabs((list) => list.map((item) => ({
              ...item,
              turns: item.turns.map((t) => t.id === details.id ? { ...t, applied: 1 } : t),
            })))
            setDetails(undefined)
            clear()
            void reload().catch((e) => report(e.message))
            report("フォルダ分けを適用しました。")
          }}
        />
      )}
    </>
  )
}
