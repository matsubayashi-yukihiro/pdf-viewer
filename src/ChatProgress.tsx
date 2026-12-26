import { useLayoutEffect, useSyncExternalStore } from "react"
import { Copy, LoaderCircle, Sparkles, X } from "lucide-react"
import { AnswerController, type AnswerUpdate } from "./api"
import { AnswerBody } from "./AnswerBody"
import { Icon } from "./ui"

export type PartialReply = { question: string; live: boolean; text: string }
type Report = (message: string) => void

// Keep receiving while the tab is hidden. Only the provisional answer needs
// to re-render as text arrives, even in a conversation with a long history.
export function pendingAnswer(question: string, live: boolean, status: string) {
  let state = { status, text: "" }
  let timer: number | undefined
  const listeners = new Set<() => void>()
  return {
    question,
    live,
    controller: new AnswerController(),
    read: () => state,
    // A failure can arrive before the last batch of deltas has been rendered.
    partial(): PartialReply | undefined {
      if (state.text.trim()) return { question, live, text: state.text }
    },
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
export type Pending = ReturnType<typeof pendingAnswer>

export function CopyAnswer({ text, report }: { text: string; report: Report }) {
  return (
    <Icon
      name={Copy}
      title="回答をコピー"
      action={() =>
        navigator.clipboard.writeText(text).then(
          () => report("コピーしました"),
          () => report("本文を選択してコピーしてください"),
        )
      }
    />
  )
}

export function PendingAnswer({ pending, follow }: { pending: Pending; follow: () => void }) {
  const { status, text } = useSyncExternalStore(pending.subscribe, pending.read)
  useLayoutEffect(follow, [pending, status, text])
  return (
    <div className="pending-answer">
      <div className="user-message"><p>{pending.question}</p></div>
      <div className="answer" aria-busy="true">
        <div className="answer-label">
          <Sparkles />
          {pending.live ? "アシスタント" : "模擬回答"}
        </div>
        {text && <AnswerBody id="" text={text} />}
        <div role="status" className="waiting">
          <LoaderCircle className="sending" /> {status}
        </div>
      </div>
    </div>
  )
}

export function InterruptedAnswer({
  reply,
  report,
  dismiss,
}: {
  reply: PartialReply
  report: Report
  dismiss: () => void
}) {
  return (
    <div className="interrupted-answer">
      <div className="user-message"><p>{reply.question}</p></div>
      <div className="answer">
        <div className="answer-label">
          <Sparkles />
          {reply.live ? "アシスタント" : "模擬回答"}
          <span className="badge interrupted-label">中断</span>
        </div>
        <AnswerBody id="" text={reply.text} trace={{}} />
        <div className="msg-actions">
          <small className="grow" role="status">途中の回答は履歴に保存されません。</small>
          <CopyAnswer text={reply.text} report={report} />
          <Icon name={X} title="途中の回答を閉じる" action={dismiss} />
        </div>
      </div>
    </div>
  )
}
