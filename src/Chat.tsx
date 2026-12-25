import { useEffect, useLayoutEffect, useRef, useState } from "react"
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
  MessageSquare,
  Paperclip,
  Quote,
  Scan,
  Sparkles,
  X,
} from "lucide-react"
import Markdown from "react-markdown"
import remarkMath from "remark-math"
import remarkGfm from "remark-gfm"
import rehypeKatex from "rehype-katex"
import {
  api,
  ancestors,
  imageUrl,
  labels,
  modelLabel,
  pageLabel,
  scopes,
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

type Input = { text: string; scope: Scope; refs: string[]; omit: string[] }
const fresh = (): Input => ({ text: "", scope: "all", refs: [], omit: [] })
const originIcons = { doc: BookOpen, page: FileText, text: Quote, rect: Scan }
export type Draft = { origin: Origin; prompt: string }
type Props = {
  data: Data
  thread?: Thread
  draft?: Draft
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

function Tabs({ thread, onSelect }: { thread: Thread; onSelect: (tab: Tab) => void }) {
  const list = useRef<HTMLDivElement>(null)
  const [overflow, setOverflow] = useState(false)
  useLayoutEffect(() => {
    const el = list.current!
    const fit = () => {
      const strip = el.parentElement!
      const last = el.lastElementChild as HTMLElement
      setOverflow(last.offsetLeft + last.offsetWidth > strip.clientWidth - 24)
      const active = el.querySelector<HTMLElement>('[aria-selected="true"]')
      if (active) {
        const left = active.offsetLeft,
          right = left + active.offsetWidth
        if (left < el.scrollLeft) el.scrollLeft = left
        else if (right > el.scrollLeft + el.clientWidth) el.scrollLeft = right - el.clientWidth
      }
    }
    const ob = new ResizeObserver(fit)
    ob.observe(el)
    fit()
    return () => ob.disconnect()
  }, [thread, overflow])
  return (
    <div className={"tab-strip" + (overflow ? " overflowing" : "")}>
      <Icon title="左のタブを表示" name={ChevronLeft} action={() => list.current!.scrollBy(-180, 0)} />
      <div
        id="branchTabs"
        role="tablist"
        aria-label="会話の分岐"
        ref={list}
        onKeyDown={(e) => {
          const tabs = thread.tabs,
            n = tabs.length,
            i = tabs.findIndex((b) => b.id === thread.active)
          const index = (
            { ArrowLeft: (i + n - 1) % n, ArrowRight: (i + 1) % n, Home: 0, End: n - 1 } as Record<
              string,
              number
            >
          )[e.key]
          if (index === undefined) return
          e.preventDefault()
          onSelect(tabs[index])
          ;(list.current!.children[index] as HTMLElement).focus()
        }}
      >
        {thread.tabs.map((tab) => (
          <button
            key={tab.id}
            role="tab"
            aria-selected={tab.id === thread.active}
            tabIndex={tab.id === thread.active ? 0 : -1}
            aria-controls="feed"
            title={tab.label || "未送信"}
            onClick={() => onSelect(tab)}
          >
            {!!tab.number && <GitBranch />}
            {tabLabel(tab)}
            {!tab.label && <span className="unsent" />}
          </button>
        ))}
      </div>
      <Icon title="右のタブを表示" name={ChevronRight} action={() => list.current!.scrollBy(180, 0)} />
    </div>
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
        <h4>{scopes[plan.scope]}</h4>
        {plan.notes.map((n) => (
          <small key={n}>{n}</small>
        ))}
        {plan.sources.map((s, i) => (
          <details key={i}>
            <summary>
              {pageLabel({ type: s.kind, p: s.p, boxes: s.boxes })}　
              {s.kind === "page" ? "ページ" : labels[s.kind]}
              {"　"}
              {s.text?.length || 0} 文字 {s.image ? "＋ 画像" : ""}
            </summary>
            {s.image && (
              <img className="full-crop" src={imageUrl(id, s.p, s.boxes[0])} alt="モデルへ送る画像" />
            )}
            <pre>{s.text}</pre>
          </details>
        ))}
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

export function Chat({
  data,
  thread,
  draft,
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
  const path = current && tab ? ancestors(current, tab.tip) : []
  const origin = draft?.origin || current?.origin
  const key = tab?.id || "draft"
  const [inputs, setInputs] = useState<Record<string, Input>>({})
  const input = inputs[key] || fresh()
  const patch = (part: Partial<Input>) =>
    setInputs((s) => ({ ...s, [key]: { ...(s[key] || fresh()), ...part } }))
  const [panel, setPanel] = useState<"refs" | "memory" | "audit">()
  const [audit, setAudit] = useState<Message>()
  const [plan, setPlan] = useState<{ plan: Plan; req: Ask }>()
  const [busy, setBusy] = useState(false)
  const [sending, setSending] = useState("")
  const [filter, setFilter] = useState("")
  const feed = useRef<HTMLDivElement>(null)
  const question = useRef<HTMLTextAreaElement>(null)
  const resizeStart = useRef({ x: 0, width: 0 })
  const scroll = useRef<Record<string, number>>({})
  const messages = data.threads.flatMap((t) => t.messages)
  const byId = new Map(messages.map((m) => [m.id, m]))
  const originOf = (m: Message) => data.threads.find((t) => t.id === m.thread)!
  const restore = () => {
    const el = feed.current!
    el.scrollTop = scroll.current[key] ?? el.scrollHeight
  }
  useLayoutEffect(() => {
    if (hidden) return
    restore()
    if (draft || tab?.fork === tab?.tip) question.current?.focus({ preventScroll: true })
  }, [key, hidden, tab?.tip, draft])
  useLayoutEffect(() => {
    if (!question.current) return
    const el = question.current
    el.style.height = "auto"
    if (input.text) el.style.height = el.scrollHeight + "px"
  }, [input.text, key, hidden])
  useEffect(() => {
    if (!draft) return
    setInputs((s) => ({ ...s, draft: { ...fresh(), text: draft.prompt } }))
    question.current?.focus({ preventScroll: true })
  }, [draft?.prompt, draft?.origin.type, draft?.origin.boxes])
  useEffect(() => {
    if (!focus) return
    const el = document.getElementById("msg-" + focus.id)
    el?.scrollIntoView({ block: "center" })
    el?.animate([{ background: "#ffdf91" }, { background: "transparent" }], { duration: 2000 })
  }, [focus])
  async function run(fn: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    try {
      await fn()
    } catch (e) {
      setPlan(undefined)
      report((e as Error).message)
    } finally {
      setBusy(false)
    }
  }
  function jump(m: Message) {
    setPanel(undefined)
    select(originOf(m), m.tab, true, m.id)
  }
  function newBranch(m: Message) {
    if (!tab) return
    void run(async () => {
      const t = await api<Target>(base + "/tabs/" + tab.id + "/fork/" + m.id, {})
      setInputs((s) => ({ ...s, [t.tab]: { ...fresh(), scope: input.scope } }))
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
      void run(async () => refresh(await api<Target>(base + "/tabs/" + tab.id, undefined, "DELETE")))
  }
  async function send(req: Ask) {
    setSending(key)
    setPlan(undefined)
    try {
      // Bind one-click sends to the same source snapshot as an explicit preview.
      let confirm = req.confirm
      if (req.mode === "live" && !confirm) {
        const preview = await api<Plan>(base + "/preview", req)
        if (
          preview.provider !== config.provider ||
          preview.destination !== config.url ||
          preview.model !== config.model ||
          (preview.effort ?? undefined) !== config.effort ||
          (!config.vision && preview.sources.some((s) => s.image))
        ) {
          throw Error("接続設定が変わったため送信を止めました。画面を再読み込みしてください。")
        }
        confirm = preview.confirm
      }
      const target = await api<Target>(base + "/ask", { ...req, confirm })
      delete scroll.current[target.tab]
      setInputs((s) => ({ ...s, [key]: { ...fresh(), scope: req.scope } }))
      setPlan(undefined)
      await refresh(target)
    } finally {
      setSending("")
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
      mode: live ? "live" : "mock",
      ...(live && config.provider === "codex" && { model: config.model, effort: config.effort }),
      refs: input.refs,
      omit: input.omit,
    }
    void run(async () => {
      if (check) setPlan({ plan: await api<Plan>(base + "/preview", req), req })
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
            <div className="body">
              <Markdown
                remarkPlugins={[remarkGfm, remarkMath]}
                rehypePlugins={[rehypeKatex]}
                components={{
                  img: () => null,
                  a: ({ children, href }) => {
                    const page = href?.match(/^#folio-page-(\d+)$/)?.[1]
                    const s = page && sources.find((item) => item.p === Number(page))
                    return s ? (
                      <button className="inline-cite" onClick={() => toSource(s)}>
                        {children}
                      </button>
                    ) : (
                      <span>{children}</span>
                    )
                  },
                }}
              >
                {m.text.replace(/\[p\.\s*(\d+)\](?!\()/gi, "[p.$1](#folio-page-$1)")}
              </Markdown>
            </div>
            {m.trace.notes?.map((note) => (
              <small className="coverage" key={note}>
                {note}
              </small>
            ))}
            {!m.trace.cited?.length && (
              <small className="coverage">回答中の出典位置は特定できません。以下は参照対象です。</small>
            )}
            <div className="source-row">
              {m.trace.cited?.length ? "出典・関連" : "参照"}
              {sources.map((s, i) => (
                <button
                  key={i}
                  className={"ref" + (m.trace.cited?.includes(s.p) ? " cited" : "")}
                  onClick={() => toSource(s)}
                  title={s.text || "原文へ移動"}
                >
                  p.{s.p}
                  {s.kind === "rect" ? " 範囲" : s.kind === "text" ? " 選択" : ""}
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
  const itemList = (ids: string[]) => ids.map((k) => byId.get(k)).map((m) => (m ? reference(m) : null))
  return (
    <aside className="chat" hidden={hidden}>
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
      {current && <Tabs thread={current} onSelect={(t) => select(current, t.id)} />}
      <div
        className="feed"
        id="feed"
        ref={feed}
        role="tabpanel"
        aria-label="現在の会話"
        onScroll={(e) => {
          const el = e.currentTarget
          if (el.clientHeight)
            scroll.current[key] =
              el.scrollTop + el.clientHeight >= el.scrollHeight - 2
                ? Number.MAX_SAFE_INTEGER
                : el.scrollTop
        }}
      >
        {origin && <CitationPreview id={id} origin={origin} locate={locate} />}
        {current ? (
          path.map(renderMessage)
        ) : (
          <div className="empty-chat">
            <Sparkles />
            <h3>新しい会話</h3>
            <p>
              本文を選ぶか、「範囲選択」で表や図を囲んで質問できます。ページや文書全体についても質問できます。
            </p>
          </div>
        )}
        {sending === key && (
          <div role="status" className="waiting">
            回答を待っています…
          </div>
        )}
      </div>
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
            {data.memory.length > 0 && (
              <button type="button" onClick={() => setPanel("memory")}>
                記憶 {data.memory.filter((m) => !input.omit.includes(m.id)).length}
              </button>
            )}
            <button type="button" className="preview-send" disabled={busy} onClick={() => prepare(true)}>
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
            <textarea
              ref={question}
              id="question"
              rows={1}
              aria-label="質問を入力"
              placeholder="質問を入力…"
              value={input.text}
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
                onChange={(e) => patch({ scope: e.target.value as Scope })}
              >
                <option value="all">{scopes.all}</option>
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
            {modelLabel(audit.trace)}　{audit.trace.scope && scopes[audit.trace.scope]}
          </small>
          <div className="endpoint">{audit.trace.destination}</div>
          <h4>文書の参照箇所</h4>
          {audit.trace.sources?.map((s, i) => (
            <button
              className="ref"
              key={i}
              onClick={() => {
                setPanel(undefined)
                toSource(s)
              }}
            >
              p.{s.p} {s.kind === "page" ? "ページ" : labels[s.kind]} {s.image ? "＋画像" : ""}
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
      {plan && (
        <PlanDialog
          id={id}
          plan={plan.plan}
          close={() => {
            if (!busy) setPlan(undefined)
          }}
          busy={busy}
          send={() => run(() => send({ ...plan.req, confirm: plan.plan.confirm }))}
        />
      )}
    </aside>
  )
}
