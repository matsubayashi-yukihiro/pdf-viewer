import { useEffect, useLayoutEffect, useRef, useState } from "react"
import {
  ArrowUp,
  ArrowUpRight,
  BookOpen,
  Bookmark,
  Check,
  ChevronLeft,
  ChevronRight,
  FileText,
  GitBranch,
  Link2,
  MessageSquare,
  Paperclip,
  Quote,
  Scan,
  Sparkles,
  Square,
  X,
} from "lucide-react"
import {
  api,
  ask,
  ancestors,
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
  type Thread,
  type Message,
  type Origin,
  type Ask,
  type Scope,
  type Plan,
  type Target,
  type Source,
} from "./api"
import { Modal, Icon } from "./ui"
import { Sidebar } from "./Sidebar"
import { ChatModel, type ModelControls } from "./CodexSettings"
import { AnswerBody } from "./AnswerBody"
import {
  CopyAnswer,
  InterruptedAnswer,
  PendingAnswer,
  pendingAnswer,
  type PartialReply,
  type Pending,
} from "./ChatProgress"
import { Calculations, calculationNote } from "./Calculations"
import { Coverage, pageRanges, SectionPicker } from "./Reading"
import type { Activity } from "./DocumentTabs"
import { BranchTabs, branchSelection, focusBranch, useBranchFeed } from "./ChatBranches"

type Input = {
  text: string
  scope: Scope
  interrupted?: PartialReply & { owner: string }
  section?: Section
  reset?: boolean
  refs: string[]
  omit: string[]
}
const fresh = (scope: Scope = "all"): Input => ({ text: "", scope, refs: [], omit: [] })
const originIcons = { doc: BookOpen, page: FileText, text: Quote, rect: Scan }
export type Draft = { id: number; origin: Origin; prompt: string; selection?: Origin }
type Props = ModelControls & {
  data: Data
  page: number
  thread?: Thread
  draft?: Draft
  changeOrigin: (origin: Origin) => void
  active: boolean
  onActivity: (id: string, value?: Activity) => void
  hidden: boolean
  select: (thread: Thread, tab?: string, jump?: boolean, mid?: string) => void
  locate: (o: Origin) => void
  refresh: (target?: Target) => Promise<void>
  width?: number
  update: (width?: number) => void
  close: () => void
  cancel: () => void
  settings: () => void
  report: (text: string) => void
  focus?: { id: string }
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
        {plan.provider === "codex" && <small>{calculationNote}</small>}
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
  changeOrigin,
  active,
  onActivity,
  hidden,
  live,
  setLive,
  codex,
  select,
  locate,
  refresh,
  width,
  update,
  close,
  cancel,
  settings,
  report,
  focus,
}: Props) {
  const { config } = codex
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
  const [working, setWorking] = useState(false)
  const [sending, setSending] = useState<Pending & { owner: string }>()
  const busy = working || !!sending
  const pending = sending?.owner === owner ? sending : undefined
  const interrupted = input.interrupted?.owner === owner ? input.interrupted : undefined
  const inputText = pending ? "" : input.text
  const [error, setError] = useState("")
  const [reply, setReply] = useState<Target>()
  const [filter, setFilter] = useState("")
  const question = useRef<HTMLTextAreaElement>(null)
  const openingBranch = useRef<string>(undefined)
  const { attachFeed, scroll, restore, follow } = useBranchFeed(key)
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
  useLayoutEffect(() => {
    if (!question.current) return
    const el = question.current
    el.style.height = "auto"
    if (inputText) el.style.height = el.scrollHeight + "px"
  }, [inputText, key, hidden, active])
  useLayoutEffect(follow, [interrupted])
  useLayoutEffect(() => {
    if (!active || hidden) return
    restore()
    if (openingBranch.current === key && question.current) {
      openingBranch.current = undefined
      focusBranch(question.current)
    } else if ((draft || tab?.fork === tab?.tip) && !document.activeElement?.closest('[role="tablist"]')) {
      question.current?.focus({ preventScroll: true })
    }
  }, [key, active, hidden, tab?.tip, draft?.id])
  // Only starting a new draft resets its text. Following the reader or
  // changing the starting point must leave the question and focus intact.
  useLayoutEffect(() => {
    if (!draft) return
    setError("")
    setInputs((s) => ({ ...s, draft: { ...fresh(defaultScope), text: draft.prompt } }))
  }, [draft?.id])
  useEffect(() => {
    if (!focus) return
    const el = document.getElementById("msg-" + focus.id)
    el?.scrollIntoView({ block: "center" })
    el?.animate([{ background: "var(--highlight)" }, { background: "transparent" }], { duration: 2000 })
  }, [focus])
  // Keep this document's inputs, scroll offsets and async work alive without
  // mounting any of its dialogs, focus targets or messages in another tab.
  if (!visible) return null

  const messages = data.threads.flatMap((t) => t.messages)
  const byId = new Map(messages.map((m) => [m.id, m]))
  const originOf = (m: Message) => data.threads.find((t) => t.id === m.thread)!
  async function run(fn: () => Promise<void>, operation: "edit" | "send" | "branch" = "edit") {
    // A saved message can be branched while a reply is still in flight.
    // Keep the send lock until that reply returns, even if the fork finishes first.
    if (working || (sending && operation !== "branch")) return
    if (operation !== "send") setWorking(true)
    setError("")
    try {
      await fn()
    } catch (e) {
      setReview(undefined)
      if (e instanceof SectionChoice) setChoices({ owner, message: e.message, sections: e.sections })
      else setError((e as Error).message)
    } finally {
      if (operation !== "send") setWorking(false)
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
  function newBranch(m: Message, text = "") {
    if (!tab) return
    void run(async () => {
      const t = await api<Target>(base + "/tabs/" + tab.id + "/fork/" + m.id, {})
      setInputs((s) => ({ ...s, [t.tab]: { ...fresh(m.trace.scope || input.scope), text } }))
      openingBranch.current = t.tab
      await refresh(t)
    }, "branch")
  }
  function cancelBranch() {
    if (draft) {
      cancel()
      return
    }
    if (tab && !tab.label && !pending)
      void run(async () => {
        const target = await api<Target>(base + "/tabs/" + tab.id, undefined, "DELETE")
        await refresh(target)
      }, "branch")
  }
  async function send(req: Ask, reviewed?: Plan) {
    const progress = pendingAnswer(req.q, req.mode === "live", "送信内容を準備しています…")
    const { signal } = progress.controller
    delete scroll.current[key]
    setSending({ ...progress, owner })
    setReview(undefined)
    let target: Target | undefined
    try {
      // Bind one-click sends to the same source snapshot as an explicit preview.
      let confirm = reviewed?.confirm
      if (req.mode === "live") {
        const preview = reviewed ?? (await api<Plan>(base + "/preview", req, "POST", signal))
        if (
          !live ||
          preview.provider !== config.provider ||
          preview.destination !== config.url ||
          preview.model !== config.model ||
          (preview.effort ?? undefined) !== config.effort ||
          (preview.provider === "codex" && preview.vision !== config.vision) ||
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
      target = await ask(base + "/ask", { ...req, confirm }, progress.update, progress.controller)
      if (draft && scroll.current[key] !== undefined) scroll.current[target.tab] = scroll.current[key]
      await refresh(target)
      const { tab } = target
      setInputs((s) => ({ ...s, [tab]: fresh(req.scope) }))
      setReply(target)
    } catch (e) {
      const partial = !target && progress.partial()
      if (partial) patch({ interrupted: { ...partial, owner } })
      if (target || !signal.aborted) throw e
      if (!partial) report("回答を中止しました。")
    } finally {
      setSending(undefined)
    }
  }
  function prepare(check = false) {
    if (!origin || busy) return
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
    if (check) {
      void run(async () => {
        setReview({ owner, plan: await api<Plan>(base + "/preview", req), req })
      })
    } else void run(() => send(req), "send")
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
    const onContextMenu = (event: React.MouseEvent<HTMLElement>) => {
      if (working) return
      const text = branchSelection(event)
      if (text) newBranch(m, text)
    }
    const siblings = current!.messages.filter((n) => n.parent === m.id)
    const child = path[index + 1],
      selected = siblings.indexOf(child)
    const choose = (i: number) => select(current!, siblings[i].tab, false, siblings[i].id)
    const refs = (m.trace.refs || []).map((k) => byId.get(k)).filter((v): v is Message => !!v)
    const actions = (
      <div className="msg-actions">
        <button
          className="fork"
          disabled={working}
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
            <CopyAnswer text={m.text} report={report} />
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
              <p onContextMenu={onContextMenu}>{m.text}</p>
            </div>
            {refs.map(reference)}
          </>
        ) : (
          <div className="answer">
            <div className="answer-label">
              <Sparkles />
              {m.trace.mode === "mock" ? "模擬回答" : "アシスタント"}
            </div>
            <AnswerBody id={id} text={m.text} trace={m.trace} toSource={toSource} onContextMenu={onContextMenu} />
            <Calculations runs={m.trace.calculations} />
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
    <Sidebar
      as="aside"
      className="chat"
      gripId="splitter"
      label="会話ペインの幅"
      width={width}
      save={update}
    >
      <div className="panelhead">
        <MessageSquare />
        会話
        <ChatModel live={live} setLive={setLive} codex={codex} settings={settings} />
        <Icon name={X} id="close" title="会話ペインを閉じる" action={close} />
      </div>
      {current && (
        <BranchTabs
          key={current.id}
          thread={current.id}
          items={current.tabs}
          active={current.active}
          status={(t) => sending?.owner === t.id ? "sending" : undefined}
          onSelect={(t) => select(current, t.id)}
        />
      )}
      <div
        className="feed"
        id="feed"
        ref={attachFeed}
        role="tabpanel"
        aria-label="現在の会話"
        onLoadCapture={follow}
      >
        {origin && (!draft || !!origin.boxes.length) && (
          <CitationPreview id={id} origin={origin} locate={locate} />
        )}
        {current ? (
          path.map(renderMessage)
        ) : !pending && !interrupted && (
          <div className="empty-chat">
            <Sparkles />
            <h3>新しい会話</h3>
            <p>
              本文を選ぶか、「範囲選択」で表や図を囲んで質問できます。ページや文書全体についても質問できます。
            </p>
          </div>
        )}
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
                {draft ? (
                  <>
                    <span>新しい会話</span>
                    <select
                      aria-label="会話の起点"
                      value={origin.type}
                      disabled={!!pending}
                      onChange={(e) => {
                        const next = e.target.value
                        if (next === "page") changeOrigin({ type: "page", p: page, boxes: [] })
                        else if (next === "doc") changeOrigin({ type: "doc", boxes: [] })
                        else if (draft.selection) changeOrigin(draft.selection)
                        if (input.scope === "selection" || (input.scope === "page" && next === "doc"))
                          patch({ reset: undefined })
                      }}
                    >
                      <option value="page">このページ（p.{page}）</option>
                      <option value="doc">文書全体</option>
                      {draft.selection && (
                        <option value={draft.selection.type}>
                          {labels[draft.selection.type]}（{pageLabel(draft.selection)}）
                        </option>
                      )}
                    </select>
                  </>
                ) : (
                  <span>この発言から分岐</span>
                )}
                {(thread || !draft) && (
                  <Icon name={X} id="cancel" title="取り消す" disabled={working || !!pending} action={cancelBranch} />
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
              disabled={!!pending}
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
              {pending?.live ? (
                <button
                  key="stop"
                  type="button"
                  id="stop"
                  className="primary"
                  title="回答を中止"
                  aria-label="回答を中止"
                  onClick={(e) => {
                    // Aborting can restore the submit button before click dispatch ends.
                    e.preventDefault()
                    pending.controller.stop()
                  }}
                >
                  <Square fill="currentColor" />
                </button>
              ) : (
                <button type="submit" title="送信" id="send" className="primary" disabled={busy}>
                  <ArrowUp />
                </button>
              )}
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
          <h4>送信時の設定と参照範囲</h4>
          <small>
            {modelLabel(audit.trace)}　{audit.trace.scope === "search" && audit.trace.fileAccess
              ? fileSearch(audit.trace.fileAccess.format)
              : audit.trace.scope && scopes[audit.trace.scope]}
          </small>
          <div className="endpoint">{audit.trace.destination}</div>
          {audit.trace.notes?.map((note) => (
            <small className="coverage" key={note}>{note}</small>
          ))}
          <h4>文書の参照箇所</h4>
          {audit.trace.viewer && (
            <small className="coverage">
              会話開始時は p.{audit.trace.viewer.current} を表示
              {!!audit.trace.viewer.pages.length && `　補足 p.${pageRanges(audit.trace.viewer.pages)}`}
            </small>
          )}
          {!!audit.trace.sourceReads?.length && audit.trace.fileAccess && (
            <small className="coverage">
              {formatNames[audit.trace.fileAccess.format]} の原文を {audit.trace.sourceReads.length} 回取得
            </small>
          )}
          <Coverage
            sources={audit.trace.sources || []}
            label={audit.trace.mode === "mock" ? "模擬入力" : "AIに提供"}
          />
          {!!audit.trace.additional?.length && (
            <Coverage sources={audit.trace.additional} label="うち Codex が追加取得" />
          )}
          {!audit.trace.cited?.length && (
            <small className="coverage">回答中の出典位置は特定できません。</small>
          )}
          {audit.trace.sources?.map((s, i) => (
            <button
              className={"ref" + (!s.snippet && audit.trace.cited?.includes(s.p) ? " cited" : "")}
              key={i}
              title={s.text || "原文へ移動"}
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
          send={() => run(() => send(review.req, review.plan), "send")}
        />
      )}
    </Sidebar>
  )
}
