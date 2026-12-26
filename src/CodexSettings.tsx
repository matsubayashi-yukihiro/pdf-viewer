import { useEffect, useId, useMemo, useRef, useState } from "react"
import { Check, ChevronDown, Settings } from "lucide-react"
import { api, modelLabel, type CodexChoice, type CodexModel, type Config } from "./api"

const storageKey = "folio-codex"

export function useCodexChoice(defaults: Config) {
  const [choice, setChoice] = useState<CodexChoice | undefined>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(storageKey) || "null")
      if (typeof saved?.model === "string" && typeof saved.effort === "string")
        return { model: saved.model, effort: saved.effort }
    } catch {
      // An unreadable preference should not prevent opening a document.
    }
  })
  function selectChoice(next?: CodexChoice) {
    setChoice(next)
    if (next) localStorage.setItem(storageKey, JSON.stringify(next))
    else localStorage.removeItem(storageKey)
  }
  // Listing models starts a CLI process. Share the on-demand result across
  // chat panes and refresh it when opening full settings or retrying.
  const listModels = useMemo(() => {
    let list: Promise<CodexModel[]> | undefined
    return (refresh: boolean) => {
      if (!list || refresh) list = api<CodexModel[]>("codex/models", {})
      return list
    }
  }, [defaults.provider, defaults.vision])
  const config = defaults.provider === "codex" && choice ? { ...defaults, ...choice } : defaults
  return { choice, selectChoice, defaults, config, listModels }
}

type Props = ReturnType<typeof useCodexChoice> & { quick?: boolean }

export function CodexSettings({ defaults, config, choice, selectChoice, listModels, quick }: Props) {
  const [models, setModels] = useState<CodexModel[]>()
  const [error, setError] = useState("")
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    setError("")
    listModels(!quick || retry > 0)
      .then((list) => {
        if (active) setModels(list)
      })
      .catch((e) => {
        if (active) setError(e.message)
      })
    return () => {
      active = false
    }
  }, [listModels, quick, retry])
  const { model, effort = "" } = config
  const selected = models?.find((m) => m.model === model)
  const valid = selected?.efforts.includes(effort)
  function change(next: CodexModel, level: string) {
    const effort = next.efforts.includes(level) ? level : next.defaultEffort
    const isDefault = next.model === defaults.model && effort === defaults.effort
    selectChoice(isDefault ? undefined : { model: next.model, effort })
  }
  const status = error || (!models
    ? "モデル一覧を取得中…"
    : !valid ? "利用できる組み合わせを選び直してください。" : "")
  const retryButton = error && <button onClick={() => setRetry(retry + 1)}>再取得</button>
  const reset = choice && <button onClick={() => selectChoice()}>既定に戻す</button>
  if (quick) return (
    <>
      <div className="model-heading">推論エフォート{reset}</div>
      {selected && (
        <div className="effort-options" role="group" aria-label="推論エフォート">
          {selected.efforts.map((level) => (
            <button
              key={level}
              aria-pressed={level === effort}
              onClick={() => change(selected, level)}
            >
              {level}
            </button>
          ))}
        </div>
      )}
      {status && <div role="status">{status} {retryButton}</div>}
      {models && (
        <>
          <div className="model-heading">モデル</div>
          <div className="model-options" role="group" aria-label="モデル">
            {models.map((item) => (
              <button
                key={item.model}
                aria-pressed={item.model === model}
                title={item.model}
                onClick={() => change(item, effort)}
              >
                <span className="ellipsis">{item.name}</span>
                {item.model === model && <Check />}
              </button>
            ))}
          </div>
        </>
      )}
    </>
  )
  return (
    <div className="codex-settings">
      <div className="codex-selects">
        <label>
          モデル
          <select
            id="codex-model"
            className="line"
            value={model}
            disabled={!models}
            onChange={(e) => {
              const next = models?.find((m) => m.model === e.target.value)
              if (next) change(next, effort)
            }}
          >
            {!selected && (
              <option disabled value={model}>
                {model}
              </option>
            )}
            {models?.map((m) => (
              <option key={m.model} value={m.model}>
                {m.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          推論エフォート
          <select
            id="codex-effort"
            className="line"
            value={effort}
            disabled={!selected}
            onChange={(e) => selected && change(selected, e.target.value)}
          >
            {!valid && (
              <option disabled value={effort}>
                {effort}
              </option>
            )}
            {selected?.efforts.map((level) => (
              <option key={level}>{level}</option>
            ))}
          </select>
        </label>
      </div>
      <div className="formrow">
        <small className="grow" role="status">
          {status || "このブラウザのすべての文書に適用します。"}
        </small>
        {retryButton}
        {reset}
      </div>
    </div>
  )
}

export type ModelControls = {
  live: boolean
  setLive: (live: boolean) => void
  codex: ReturnType<typeof useCodexChoice>
}

export function ChatModel({
  live,
  setLive,
  codex,
  settings,
}: ModelControls & { settings: () => void }) {
  const [open, setOpen] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)
  const id = useId()
  const { config } = codex
  const isCodex = config.provider === "codex"
  const label = modelLabel(config)
  useEffect(() => {
    if (!open) return
    const outside = (e: Event) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return
      e.stopPropagation()
      setOpen(false)
      trigger.current?.focus()
    }
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("focusin", outside, true)
    document.addEventListener("keydown", escape, true)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("focusin", outside, true)
      document.removeEventListener("keydown", escape, true)
    }
  }, [open])
  return (
    <div className="chat-model" ref={root}>
      <button
        className="badge"
        ref={trigger}
        title={live && isCodex ? "モデルと推論エフォートを切り替え" : "回答モードを切り替え"}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        <span className="ellipsis">
          {live && isCodex && <span className="model-provider">Codex · </span>}
          {live ? label : "模擬回答"}
        </span>
        <ChevronDown />
      </button>
      {open && (
        <div id={id} className="model-picker" role="group" aria-label="回答モード">
          {live && isCodex ? (
            <CodexSettings {...codex} quick />
          ) : (
            <>
              <div className="model-heading">{isCodex && "Codex · "}{label}</div>
              <small>
                {config.ready
                  ? (live ? "送信時" : "切り替え後の送信時") + "に質問と資料を " + config.url + " に送ります。"
                  : "設定で接続先を確認してください。"}
              </small>
            </>
          )}
          <div className="model-actions">
            <button disabled={!live && !config.ready} onClick={() => setLive(!live)}>
              {live ? "模擬回答" : isCodex ? "Codex" : "実モデル"}に切り替え
            </button>
            <button onClick={() => { setOpen(false); settings() }}>
              <Settings />設定
            </button>
          </div>
        </div>
      )}
    </div>
  )
}
