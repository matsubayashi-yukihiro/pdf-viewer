import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react"
import {
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  FileText,
  GitBranch,
  Link2,
  LoaderCircle,
  MessageSquare,
  Paperclip,
  Quote,
  Scan,
  Sparkles,
  X,
} from "lucide-react"
import {
  api,
  ask,
  ancestors,
  type AnswerUpdate,
  imageUrl,
  labels,
  modelLabel,
  pageLabel,
  fileSearch,
  formatNames,
  scopes,
  SectionChoice,
  type Section,
  tabLabel,
  type Data,
  type Config,
  type Thread,
  type Message,
  type Origin,
  type Ask,
  type Scope,
  type Plan,
  type Target,
  type Tab,
  type Source,
} from "./api"
import { Modal, Icon } from "./ui"
import { AnswerBody } from "./AnswerBody"
import { Coverage, pageRanges, SectionPicker } from "./Reading"
import type { Activity } from "./DocumentTabs"
import { moved, savedIds, TabStrip } from "./TabStrip"

type Input = {
  text: string
  scope: Scope
  section?: Section
  reset?: boolean
  refs: string[]
  omit: string[]
}
const fresh = (scope: Scope = "all"): Input => ({ text: "", scope, refs: [], omit: [] })
const originIcons = { doc: BookOpen, page: FileText, text: Quote, rect: Scan }
export type Draft = { id: number; origin: Origin; prompt: string }
type Props = {
  data: Data
  page: number
  thread?: Thread
  draft?: Draft
  active: boolean
  onActivity: (id: string, value?: Activity) => void
  hidden: boolean
  config: Config
  live: boolean
  select: (thread: Thread, tab?: string, jump?: boolean, mid?: string) => void
  locate: (o: Origin) => void
  refresh: (target?: Target) => Promise<void>
  update: (width: number) => void
  close: () => void
  cancel: () => void
  settings: () => void
  report: (text: string) => void
  focus?: { id: string }
}

// Keep receiving while the tab is hidden. Only the provisional answer needs
// to re-render as text arrives, even in a conversation with a long history.
function pendingAnswer(owner: string, req: Ask, model: string) {
  let state = { status: "送信内容を準備しています…", text: "" }
  let timer: number | undefined
  const listeners = new Set<() => void>()
  return {
    owner,
    question: req.q,
    model,
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    update(event: AnswerUpdate) {
      if (event.type === "status") state = { ...state, status: event.text }
      else {
        const text = event.type === "delta" ? state.text + event.text : event.text
        state = { text, status: "回答を生成しています…" }
      }
      // Coalesce small deltas before parsing Markdown and math.
      if (listeners.size && timer === undefined)
        timer = window.setTimeout(() => {
          timer = undefined
          listeners.forEach((notify) => notify())
        }, 50)
    },
  }
}
type Pending = ReturnType<typeof pendingAnswer>

function PendingAnswer({ id, pending, follow }: { id: string; pending: Pending; follow: () => void }) {
  const { status, text } = useSyncExternalStore(pending.subscribe, pending.read)
  useLayoutEffect(follow, [pending, status, text])
  return (
    <div className="pending-answer">
      <div className="user-message"><p>{pending.question}</p></div>
      <div className="answer" aria-busy="true">
        <div className="answer-label">
          <Sparkles />
          アシスタント<span className="badge">{pending.model}</span>
        </div>
        {text && <AnswerBody id={id} text={text} />}
        <div role="status" className="waiting">
          <LoaderCircle className="sending" /> {status}
        </div>
      </div>
    </div>
  )
}

function Tabs({ thread, onSelect }: { thread: Thread; onSelect: (tab: Tab) => void }) {
  // Branch numbers and parent links belong to the conversation. Only the
  // presentation order is local, and newly created branches go at the end.
  const key = "folio-branches-" + thread.id
  const [order, setOrder] = useState(() => savedIds(key) || [])
  const remaining = new Map(thread.tabs.map((tab) => [tab.id, tab]))
  const tabs: Tab[] = []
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
      active={thread.active}
      select={onSelect}
      title={(tab) => tab.label || "未送信"}
      move={(from, to) => {
        const next = moved(tabs.map((t) => t.id), from, to)
        setOrder(next)
        localStorage.setItem(key, JSON.stringify(next))
      }}
    >
      {(tab) => (
        <>
          {!!tab.number && <GitBranch />}
          {tabLabel(tab)}
          {!tab.label && <span className="unsent" />}
        </>
      )}
    </TabStrip>
  )
}

function CitationPreview({
  origin: o,
  id,
  locate,
}: {
  origin: Origin
  id: string
  locate: (o: Origin) => void
}) {
  const [large, setLarge] = useState(false)
  const Symbol = originIcons[o.type]
  const src = o.p && (o.type === "rect" || o.type === "page") ? imageUrl(id, o.p, o.boxes[0]) : ""
  return (
    <div className="preview-card">
      <div className="source-title">
        <Symbol />
        {labels[o.type]}
        {o.p && (
          <>
            <span className="page-tag">{pageLabel(o)}</span>
            <Icon name={ArrowUpRight} title="原文の位置に移動" action={() => locate(o)} />
          </>
        )}
      </div>
      {o.text && <blockquote>{o.text}</blockquote>}
      {src && (
        <button className="crop-wrap" onClick={() => setLarge(true)} title="選択範囲を拡大して確認">
          <img src={src} alt={labels[o.type]} />
        </button>
      )}
      {large && (
        <Modal title="質問対象のプレビュー" close={() => setLarge(false)} wide>
          <img className="full-crop" src={src} alt={labels[o.type]} />
        </Modal>
      )}
    </div>
  )
}

function PlanDialog({
  plan,
  id,
  send,
  close,
  busy,
}: {
  plan: Plan
  id: string
  send: () => void
  close: () => void
  busy: boolean
}) {
  return (
    <Modal title={plan.mode === "mock" ? "模擬応答の入力を確認" : "送信内容"} close={close} wide>
      <section className="plan">
        <h4>{modelLabel(plan)}</h4>
        <div className="endpoint">{plan.destination}</div>
        <p>
          {plan.provider === "codex"
            ? "「送信」を押すと、以下の質問と資料を Codex 経由で OpenAI に送ります。"
            : plan.mode === "live"
              ? "「送信」を押すと、以下の質問と資料を指定の接続先へ送ります。"
              : "以下の質問と資料を使用します。外部には送信しません。"}
        </p>
        <h4>今回の質問</h4>
        <div>{plan.q}</div>
        <h4>
          {plan.fileAccess && plan.scope === "search"
            ? fileSearch(plan.fileAccess.format)
            : scopes[plan.scope]}
        </h4>
        {plan.viewer && (
          <small>
            閲覧中の p.{plan.viewer.current} を伝えます。
            {!!plan.viewer.pages.length && `補足する資料は p.${pageRanges(plan.viewer.pages)} です。`}
          </small>
        )}
        {plan.fileAccess && !plan.sources.length ? (
          <p>最初に文書の目次と質問の起点を渡します。Codex が開いた箇所の資料をその都度 OpenAI に送ります。</p>
        ) : (
          <Coverage
            sources={plan.sources}
            label={plan.catalog ? "最初の資料" : plan.mode === "live" ? "送信予定" : "模擬入力"}
          />
        )}
        {plan.notes.map((n) => (
          <small key={n}>{n}</small>
        ))}
        {plan.catalog && (
          <details>
            <summary>Codex に渡す目次（{plan.catalog.sections.length}件）</summary>
            {plan.catalog.sections.map((s) => (
              <p key={s.id}>
                p.{s.start}–{s.end}　{s.title}
              </p>
            ))}
          </details>
        )}
        {plan.batches.map((end, index) => {
          const sources = plan.sources.slice(plan.batches[index - 1] || 0, end)
          const rows = sources.map((source, i) => <SourceDetails key={i} id={id} source={source} />)
          if (plan.batches.length === 1 && sources.length <= 8) return rows
          return (
            <details key={index}>
              <summary>
                {plan.batches.length > 1 ? "分割 " + (index + 1) : "ページ別の資料"}
                {"　p." + pageRanges(sources.map((s) => s.p))}
              </summary>
              {rows}
            </details>
          )
        })}
        <details>
          <summary>現在の枝の履歴（{plan.history.length}件）</summary>
          {plan.history.map((m) => (
            <p key={m.id}>
              {m.role === "user" ? "質問" : "回答"}　{m.text}
            </p>
          ))}
        </details>
        <details open={!!plan.refs.length}>
          <summary>引用発言（{plan.refs.length}件）</summary>
          {plan.refs.map((r) => (
            <p key={r.id}>{r.text}</p>
          ))}
        </details>
        <details open={!!plan.memory.length}>
          <summary>プロジェクト記憶（{plan.memory.length}件）</summary>
          {plan.memory.map((n) => (
            <p key={n.id}>{n.text}</p>
          ))}
        </details>
      </section>
      <div className="dialog-buttons">
        <button onClick={close} disabled={busy}>
          戻る
        </button>
        <button className="primary" disabled={busy} id="confirm" onClick={send}>
          {busy ? "応答を待っています…" : plan.mode === "live" ? "送信" : "模擬回答を表示"}
        </button>
      </div>
    </Modal>
  )
}

function SourceDetails({ id, source: s }: { id: string; source: Source }) {
  const [show, setShow] = useState(false)
  return (
    <details onToggle={(event) => setShow(event.currentTarget.open)}>
      <summary>
        {pageLabel({ type: s.kind, p: s.p, boxes: s.boxes })}　
        {s.kind === "page" ? "ページ" : labels[s.kind]}
        {s.context && (s.partial ? "（閲覧位置の抜粋）" : "（閲覧位置の補足）")}
        {"　"}
        {s.text?.length || 0} 文字 {s.supplement && "＋ 数式・表 "}
        {s.image ? "＋ 画像" : ""}
      </summary>
      {show && (
        <>
          {s.image && (
            <img className="full-crop" src={imageUrl(id, s.p, s.boxes[0])} alt="モデルへ送る画像" />
          )}
          <pre>{s.text}</pre>
          {s.supplement && <pre>{s.supplement}</pre>}
        </>
      )}
    </details>
  )
}

export function Chat({
  data,
  page,
  thread,
  draft,
  active,
  onActivity,
  hidden,
  config,
  live,
  select,
  locate,
  refresh,
  update,
  close,
  cancel,
  settings,
  report,
  focus,
}: Props) {
  const id = data.document.id,
    base = "docs/" + id
  const current = draft ? undefined : thread
  const tab = current?.tabs.find((b) => b.id === current.active)
  const path = active && current && tab ? ancestors(current, tab.tip) : []
  const origin = draft?.origin || current?.origin
  const key = tab?.id || "draft"
  // A late preview, section choice or reply belongs to one branch or draft.
  const owner = tab?.id ?? "draft-" + draft?.id
  const [inputs, setInputs] = useState<Record<string, Input>>({})
  const lastTrace = path.at(-1)?.trace
  const fileReader = live && config.provider === "codex"
  const defaultScope = lastTrace?.scope || (origin?.type === "doc" && !fileReader ? "all" : "search")
  const saved = inputs[key] || fresh(defaultScope)
  // Switching to Codex in a draft should use its file reader until the user
  // selects a scope or a section. Keep the question and references intact.
  const input = draft && saved.reset === undefined ? { ...saved, scope: defaultScope } : saved
  const patch = (part: Partial<Input>) =>
    setInputs((s) => ({ ...s, [key]: { ...(s[key] || fresh(defaultScope)), ...part } }))
  const [pendingChoices, setChoices] = useState<{ owner: string; message: string; sections: Section[] }>()
  const choices = pendingChoices?.owner === owner ? pendingChoices : undefined
  const activeTarget = !input.reset && lastTrace?.target
  const canTarget = input.scope === "all" || input.scope === "search"
  const range = input.section
    ? input.section.title + "　p." + input.section.start + "–" + input.section.end
    : activeTarget && ["sections", "pages"].includes(activeTarget.kind)
      ? (activeTarget.label || "前回の範囲") + "　p." + pageRanges(activeTarget.pages)
      : ""
  const [panel, setPanel] = useState<"refs" | "memory" | "audit">()
  const [audit, setAudit] = useState<Message>()
  const [pendingReview, setReview] = useState<{ owner: string; plan: Plan; req: Ask }>()
  const review = pendingReview?.owner === owner ? pendingReview : undefined
  const [busy, setBusy] = useState(false)
  const [sending, setSending] = useState<Pending>()
  const pending = sending?.owner === owner ? sending : undefined
  const inputText = pending ? "" : input.text
  const [error, setError] = useState("")
  const [reply, setReply] = useState<Target>()
  const [filter, setFilter] = useState("")
  const feed = useRef<HTMLDivElement>(null)
  const question = useRef<HTMLTextAreaElement>(null)
  const resizeStart = useRef({ x: 0, width: 0 })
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
  const visible = active && !hidden
  const unread = reply && (!visible || reply.tab !== tab?.id)
  let activity: Activity | undefined
  if (sending) activity = "sending"
  else if (!visible && error) activity = "error"
  else if (!visible && (review || choices)) activity = "review"
  else if (unread) activity = "answered"
  useEffect(() => {
    onActivity(id, activity)
  }, [id, activity, onActivity])
  useEffect(() => {
    if (reply && !unread) setReply(undefined)
  }, [reply, unread])
  const restore = () => {
    const el = feed.current!
    el.scrollTop = scroll.current[key] ?? el.scrollHeight
  }
  const follow = () => {
    if (feed.current && scroll.current[key] === undefined) restore()
  }
  useLayoutEffect(() => {
    if (!question.current) return
    const el = question.current
    el.style.height = "auto"
    if (inputText) el.style.height = el.scrollHeight + "px"
  }, [inputText, key, hidden, active])
  useLayoutEffect(() => {
    if (!active || hidden) return
    restore()
    if ((draft || tab?.fork === tab?.tip) && !document.activeElement?.closest('[role="tablist"]'))
      question.current?.focus({ preventScroll: true })
  }, [key, active, hidden, tab?.tip, draft])
  useEffect(() => {
    if (!draft) return
    setInputs((s) => ({ ...s, draft: { ...fresh(defaultScope), text: draft.prompt } }))
  }, [draft?.prompt, draft?.origin.type, draft?.origin.boxes])
  useEffect(() => {
    if (!focus) return
    const el = document.getElementById("msg-" + focus.id)
    el?.scrollIntoView({ block: "center" })
    el?.animate([{ background: "#ffdf91" }, { background: "transparent" }], { duration: 2000 })
  }, [focus])
  // Keep this document's inputs, scroll offsets and async work alive without
  // mounting any of its dialogs, focus targets or messages in another tab.
  if (!visible) return null

  const messages = data.threads.flatMap((t) => t.messages)
  const byId = new Map(messages.map((m) => [m.id, m]))
  const originOf = (m: Message) => data.threads.find((t) => t.id === m.thread)!
  async function run(fn: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      await fn()
    } catch (e) {
      setReview(undefined)
      if (e instanceof SectionChoice) setChoices({ owner, message: e.message, sections: e.sections })
      else setError((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  function showSections() {
    void run(async () => {
      setChoices({
        owner,
        message: "選んだ見出しの開始ページから末尾までを読みます。",
        sections: await api<Section[]>(base + "/sections"),
      })
    })
  }
  function jump(m: Message) {
    setPanel(undefined)
    select(originOf(m), m.tab, true, m.id)
  }
  function newBranch(m: Message) {
    if (!tab) return
    void run(async () => {
      const t = await api<Target>(base + "/tabs/" + tab.id + "/fork/" + m.id, {})
      setInputs((s) => ({ ...s, [t.tab]: fresh(m.trace.scope || input.scope) }))
      await refresh(t)
      question.current?.focus({ preventScroll: true })
    })
  }
  function cancelBranch() {
    if (draft) {
      cancel()
      return
    }
    if (tab && !tab.label)
      void run(async () =>
        refresh(await api<Target>(base + "/tabs/" + tab.id, undefined, "DELETE")),
      )
  }
  async function send(req: Ask, reviewed?: Plan) {
    const progress = pendingAnswer(owner, req, live ? modelLabel(config) || config.model : "模擬回答")
    delete scroll.current[key]
    setSending(progress)
    setReview(undefined)
    try {
      // Bind one-click sends to the same source snapshot as an explicit preview.
      let confirm = reviewed?.confirm
      if (req.mode === "live") {
        const preview = reviewed ?? (await api<Plan>(base + "/preview", req))
        if (
          !live ||
          preview.provider !== config.provider ||
          preview.destination !== config.url ||
          preview.model !== config.model ||
          (preview.effort ?? undefined) !== config.effort ||
          (preview.fileAccess && preview.fileAccess.vision !== config.vision) ||
          (!config.vision && preview.sources.some((s) => s.image))
        ) {
          throw Error("接続設定が変わったため送信を止めました。画面を再読み込みしてください。")
        }
        if (!reviewed) {
          if (preview.batches.length > 1) {
            setReview({ owner, plan: preview, req })
            return
          }
          // A second window can edit or add shared notes before /preview.
          const expected = data.memory.filter((m) => !req.omit.includes(m.id))
          if (
            expected.length !== preview.memory.length ||
            expected.some((m, i) => m.id !== preview.memory[i].id || m.text !== preview.memory[i].text)
          ) {
            await refresh()
            throw Error("プロジェクト記憶が変わったため送信を止めました。「送信内容」で確認できます。")
          }
        }
        confirm = preview.confirm
      }
      const target = await ask(base + "/ask", { ...req, confirm }, progress.update)
      if (draft && scroll.current[key] !== undefined) scroll.current[target.tab] = scroll.current[key]
      setInputs((s) => ({ ...s, [target.tab]: fresh(req.scope) }))
      await refresh(target)
      setReply(target)
    } finally {
      setSending(undefined)
    }
  }
  function prepare(check = false) {
    if (!origin) return
    const q = input.text.trim()
    if (!q) {
      question.current?.focus()
      report("質問を入力してください")
      return
    }
    if (live && !config.ready) {
      settings()
      return
    }
    const req: Ask = {
      ...(tab ? { tab: tab.id, parent: tab.tip } : { origin }),
      q,
      scope: input.scope,
      current: page,
      section: canTarget ? input.section?.id : undefined,
      reset: canTarget && input.reset,
      mode: live ? "live" : "mock",
      ...(live && config.provider === "codex" && { model: config.model, effort: config.effort }),
      refs: input.refs,
      omit: input.omit,
    }
    void run(async () => {
      if (check) setReview({ owner, plan: await api<Plan>(base + "/preview", req), req })
      else await send(req)
    })
  }
  function reference(m: Message) {
    return (
      <button key={m.id} className="quoted ellipsis" title={m.text} onClick={() => jump(m)}>
        <Link2 />
        {pageLabel(originOf(m).origin)}　{m.text.slice(0, 26)}
      </button>
    )
  }
  function toSource(s: Source) {
    locate({ type: s.kind, p: s.p, boxes: s.boxes })
  }
  function renderMessage(m: Message, index: number) {
    const isUser = m.role === "user"
    const siblings = current!.messages.filter((n) => n.parent === m.id)
    const child = path[index + 1],
      selected = siblings.indexOf(child)
    const choose = (i: number) => select(current!, siblings[i].tab, false, siblings[i].id)
    const refs = (m.trace.refs || []).map((k) => byId.get(k)).filter((v): v is Message => !!v)
    const sources = m.trace.sources || []
    const visible =
      sources.length <= 8 ? sources : sources.filter((s) => m.trace.cited?.includes(s.p))
    const actions = (
      <div className="msg-actions">
        <button
          className="fork"
          disabled={busy}
          title={isUser ? "この質問から分岐" : "この回答から分岐"}
          onClick={() => newBranch(m)}
        >
          <GitBranch />
          {!isUser && "ここから分岐"}
        </button>
        <button
          title={m.saved ? "保存を解除" : "知見として保存"}
          aria-pressed={!!m.saved}
          onClick={() =>
            run(async () => {
              await api(base + "/messages/" + m.id + "/save", {})
              await refresh()
            })
          }
        >
          <Bookmark fill={m.saved ? "currentColor" : "none"} />
        </button>
        {!isUser && (
          <>
            <button
              title="回答をコピー"
              onClick={() =>
                navigator.clipboard.writeText(m.text).then(
                  () => report("コピーしました"),
                  () => report("本文を選択してコピーしてください"),
                )
              }
            >
              <Copy />
            </button>
            <button
              className="audit"
              onClick={() => {
                setPanel("audit")
                setAudit(m)
              }}
            >
              参照内容
            </button>
          </>
        )}
      </div>
    )
    return (
      <div key={m.id} id={"msg-" + m.id}>
        {isUser ? (
          <>
            <div className="user-message">
              {actions}
              <p>{m.text}</p>
            </div>
            {refs.map(reference)}
          </>
        ) : (
          <div className="answer">
            <div className="answer-label">
              <Sparkles />
              アシスタント<span className="badge">{modelLabel(m.trace)}</span>
            </div>
            <AnswerBody id={id} text={m.text} trace={m.trace} toSource={toSource} />
            <Coverage sources={sources} label={m.trace.mode === "live" ? "AIに提供" : "模擬入力"} />
            {!!m.trace.sourceReads?.length && m.trace.fileAccess && (
              <small className="coverage">{formatNames[m.trace.fileAccess.format]} の原文を参照</small>
            )}
            {m.trace.notes?.map((note) => (
              <small className="coverage" key={note}>
                {note}
              </small>
            ))}
            {!m.trace.cited?.length && (
              <small className="coverage">回答中の出典位置は特定できません。</small>
            )}
            <div className="source-row">
              {!!visible.length && (m.trace.cited?.length ? "出典・関連" : "参照")}
              {visible.map((s, i) => (
                <button
                  key={i}
                  className={"ref" + (!s.snippet && m.trace.cited?.includes(s.p) ? " cited" : "")}
                  onClick={() => toSource(s)}
                  title={s.text || "原文へ移動"}
                >
                  p.{s.p}
                  {s.snippet ? " 検索抜粋" : s.kind === "rect" ? " 範囲" : s.kind === "text" ? " 選択" : ""}
                  <ArrowUpRight />
                </button>
              ))}
            </div>
            {actions}
          </div>
        )}
        {siblings.length > 1 && selected >= 0 && (
          <div className="branch-switch">
            <GitBranch />
            <select
              aria-label="この発言からの枝"
              value={selected}
              onChange={(e) => choose(+e.target.value)}
            >
              {siblings.map((s, i) => (
                <option key={s.id} value={i}>
                  {tabLabel(current!.tabs.find((t) => t.id === s.tab)!)}　{s.text.slice(0, 24)}
                </option>
              ))}
            </select>
            <Icon
              name={ChevronLeft}
              title="前の枝"
              disabled={!selected}
              action={() => choose(selected - 1)}
            />
            <Icon
              name={ChevronRight}
              title="次の枝"
              disabled={selected === siblings.length - 1}
              action={() => choose(selected + 1)}
            />
          </div>
        )}
      </div>
    )
  }
  const toggle = (id: string, list: string[]) =>
    list.includes(id) ? list.filter((x) => x !== id) : [...list, id]
  const itemList = (ids: string[]) =>
    ids.map((k) => byId.get(k)).map((m) => (m ? reference(m) : null))
  return (
    <aside className="chat">
      <div
        id="splitter"
        role="separator"
        aria-orientation="vertical"
        aria-label="会話ペインの幅"
        tabIndex={0}
        onPointerDown={(e) => {
          e.preventDefault()
          resizeStart.current = { x: e.clientX, width: e.currentTarget.parentElement!.offsetWidth }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={(e) => {
          if (!e.currentTarget.hasPointerCapture(e.pointerId)) return
          const { x, width } = resizeStart.current
          update(width + x - e.clientX)
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowLeft" || e.key === "ArrowRight")
            update(e.currentTarget.parentElement!.offsetWidth + (e.key === "ArrowLeft" ? 24 : -24))
        }}
      />
      <div className="panelhead">
        <MessageSquare />
        会話
        <button className="badge ellipsis" title="モデルとプロジェクトの設定" onClick={settings}>
          {live && config.provider === "codex" && "Codex · "}
          {live ? modelLabel(config) : "模擬回答"}
        </button>
        <Icon name={X} id="close" title="会話ペインを閉じる" action={close} />
      </div>
      {current && <Tabs key={current.id} thread={current} onSelect={(t) => select(current, t.id)} />}
      <div
        className="feed"
        id="feed"
        ref={attachFeed}
        role="tabpanel"
        aria-label="現在の会話"
        onLoadCapture={follow}
      >
        {origin && <CitationPreview id={id} origin={origin} locate={locate} />}
        {current ? (
          path.map(renderMessage)
        ) : !pending && (
          <div className="empty-chat">
            <Sparkles />
            <h3>新しい会話</h3>
            <p>
              本文を選ぶか、「範囲選択」で表や図を囲んで質問できます。ページや文書全体についても質問できます。
            </p>
          </div>
        )}
        {pending && <PendingAnswer id={id} pending={pending} follow={follow} />}
      </div>
      {sending && !pending && (
        <div role="status" className="waiting">
          別の会話で回答を待っています…
        </div>
      )}
      {unread && reply && (
        <button
          className="waiting"
          onClick={() => {
            const conversation = data.threads.find((t) => t.id === reply.thread)
            if (conversation) select(conversation, reply.tab, false, reply.answer)
          }}
        >
          <MessageSquare /> 新しい回答を見る
        </button>
      )}
      {error && (
        <div role="alert" className="chat-error">
          <span className="grow">{error}</span>
          <Icon name={X} title="エラーを閉じる" action={() => setError("")} />
        </div>
      )}
      {origin && (
        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault()
            prepare()
          }}
        >
          <div className="input-options">
            <button
              type="button"
              title="他の会話や保存した知見を引用"
              onClick={() => {
                setFilter("")
                setPanel("refs")
              }}
            >
              <Paperclip />
              発言を引用{input.refs.length || ""}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={showSections}
              title="目次から章・節を指定"
            >
              <BookOpen />
              目次
            </button>
            {data.memory.length > 0 && (
              <button type="button" onClick={() => setPanel("memory")}>
                記憶 {data.memory.filter((m) => !input.omit.includes(m.id)).length}
              </button>
            )}
            <button
              type="button"
              className="preview-send"
              disabled={busy}
              onClick={() => prepare(true)}
            >
              送信内容
            </button>
          </div>
          {input.refs.map(
            (k) =>
              byId.has(k) && (
                <div key={k} className="attach">
                  {reference(byId.get(k)!)}
                  <Icon
                    name={X}
                    title="引用を解除"
                    action={() => patch({ refs: toggle(k, input.refs) })}
                  />
                </div>
              ),
          )}
          <div className="field">
            {(draft || !tab?.label) && (
              <div className="branch-bar">
                <span>{draft ? "新しい会話　·　" + pageLabel(origin) : "この発言から分岐"}</span>
                {(thread || !draft) && (
                  <Icon name={X} id="cancel" title="取り消す" action={cancelBranch} />
                )}
              </div>
            )}
            {canTarget && range && (
              <div className="reading-target">
                <button type="button" className="ellipsis" onClick={showSections} title={range}>
                  {range}
                </button>
                <Icon
                  title="範囲を解除"
                  name={X}
                  action={() => patch({ section: undefined, reset: true })}
                />
              </div>
            )}
            <textarea
              ref={question}
              id="question"
              rows={1}
              aria-label="質問を入力"
              placeholder="質問を入力…"
              value={inputText}
              disabled={!!sending}
              onChange={(e) => patch({ text: e.target.value })}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault()
                  prepare()
                }
              }}
            />
            <div className="field-tools">
              <BookOpen />
              <select
                id="scope"
                value={input.scope}
                aria-label="回答で参照する範囲"
                onChange={(e) =>
                  patch({ scope: e.target.value as Scope, section: undefined, reset: true })
                }
              >
                <option value="all">{scopes.all}</option>
                <option value="search">
                  {fileReader ? fileSearch(data.document.format) + "（Codex）" : scopes.search + "（語句・リンク）"}
                </option>
                {origin.p && (
                  <option value="page">
                    {scopes.page}（p.{origin.p}）
                  </option>
                )}
                {origin.boxes.length > 0 && <option value="selection">{scopes.selection}</option>}
              </select>
              <button type="submit" title="送信" id="send" className="primary" disabled={busy}>
                <ArrowUp />
              </button>
            </div>
          </div>
        </form>
      )}
      {choices && (
        <SectionPicker
          choices={choices}
          close={() => setChoices(undefined)}
          choose={(section) => {
            patch({ section, scope: "all", reset: false })
            setChoices(undefined)
            question.current?.focus()
          }}
        />
      )}
      {panel === "refs" && (
        <Modal title="発言を引用" close={() => setPanel(undefined)}>
          <input
            className="line"
            placeholder="この文書の発言を検索"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <div className="choice-list">
            {messages
              .filter((m) => m.text.includes(filter))
              .sort((a, b) => b.saved - a.saved)
              .map((m) => (
                <button
                  key={m.id}
                  aria-pressed={input.refs.includes(m.id)}
                  onClick={() => patch({ refs: toggle(m.id, input.refs) })}
                >
                  <small>
                    {m.saved ? "★ 保存済み　" : ""}
                    {pageLabel(originOf(m).origin)}　{m.role === "user" ? "質問" : "回答"}　
                    {tabLabel(originOf(m).tabs.find((t) => t.id === m.tab)!)}
                  </small>
                  {m.text}
                  {input.refs.includes(m.id) && <Check />}
                </button>
              ))}
          </div>
          {!messages.length && <p>この文書にはまだ発言がありません。</p>}
          <div className="dialog-buttons">
            <button className="primary" onClick={() => setPanel(undefined)}>
              完了
            </button>
          </div>
        </Modal>
      )}
      {panel === "memory" && (
        <Modal title="今回参照する記憶" close={() => setPanel(undefined)}>
          {data.memory.map((m) => (
            <label className="memory" key={m.id}>
              <input
                type="checkbox"
                checked={!input.omit.includes(m.id)}
                onChange={() => patch({ omit: toggle(m.id, input.omit) })}
              />
              {m.text}
            </label>
          ))}
          <button onClick={() => setPanel(undefined)} className="done primary">
            完了
          </button>
        </Modal>
      )}
      {panel === "audit" && audit && (
        <Modal title="この回答の参照内容" close={() => setPanel(undefined)}>
          <small>
            {modelLabel(audit.trace)}　{audit.trace.scope === "search" && audit.trace.fileAccess
              ? fileSearch(audit.trace.fileAccess.format)
              : audit.trace.scope && scopes[audit.trace.scope]}
          </small>
          <div className="endpoint">{audit.trace.destination}</div>
          <h4>文書の参照箇所</h4>
          {audit.trace.viewer && (
            <small>
              会話開始時は p.{audit.trace.viewer.current} を表示
              {!!audit.trace.viewer.pages.length && `　補足 p.${pageRanges(audit.trace.viewer.pages)}`}
            </small>
          )}
          {!!audit.trace.sourceReads?.length && audit.trace.fileAccess && (
            <small>{formatNames[audit.trace.fileAccess.format]} の原文を {audit.trace.sourceReads.length} 回取得</small>
          )}
          <Coverage sources={audit.trace.sources || []} label="参照ページ" />
          {!!audit.trace.additional?.length && (
            <Coverage sources={audit.trace.additional} label="うち Codex が追加取得" />
          )}
          {audit.trace.sources?.map((s, i) => (
            <button
              className="ref"
              key={i}
              onClick={() => {
                setPanel(undefined)
                toSource(s)
              }}
            >
              p.{s.p} {s.snippet ? "検索抜粋" : s.kind === "page" ? "ページ" :
                s.original && s.kind === "rect" ? "元PDFの一部" :
                s.kind === "rect" && s.layout ? "閲覧ページの一部" : labels[s.kind]}
              {s.context && (s.partial ? "（補足抜粋）" : "（補足）")}
              {s.image && "＋画像"}
              {s.spans ? "＋文字位置・サイズ" : s.layout && "＋座標"}
              <ArrowUpRight />
            </button>
          ))}
          <h4>分岐点までと現在の枝</h4>
          {itemList(audit.trace.history || [])}
          <h4>引用した発言</h4>
          {itemList(audit.trace.refs || [])}
          <h4>プロジェクト記憶</h4>
          {audit.trace.memory?.map((mid) => {
            const note = data.memory.find((n) => n.id === mid)
            const changed = audit.trace.versions && note?.version !== audit.trace.versions[mid]
            return (
              <p key={mid}>
                {!note ? "削除済みまたは所属変更済み" : changed ? "回答後に編集済み" : note.text}
              </p>
            )
          })}
        </Modal>
      )}
      {review && (
        <PlanDialog
          id={id}
          plan={review.plan}
          close={() => {
            if (!busy) setReview(undefined)
          }}
          busy={busy}
          send={() => run(() => send(review.req, review.plan))}
        />
      )}
    </aside>
  )
}
