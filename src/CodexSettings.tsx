import { useEffect, useState } from "react"
import { api, type CodexChoice, type CodexModel } from "./api"

const storageKey = "folio-codex"

export function useCodexChoice() {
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
  return { choice, selectChoice }
}

type Props = ReturnType<typeof useCodexChoice> & { defaults: CodexChoice }

export function CodexSettings({ defaults, choice, selectChoice }: Props) {
  const [models, setModels] = useState<CodexModel[]>()
  const [error, setError] = useState("")
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    setError("")
    api<CodexModel[]>("codex/models", {})
      .then((list) => {
        if (active) setModels(list)
      })
      .catch((e) => {
        if (active) setError(e.message)
      })
    return () => {
      active = false
    }
  }, [retry])
  const { model, effort } = choice ?? defaults
  const selected = models?.find((m) => m.model === model)
  const valid = selected?.efforts.includes(effort)
  function change(next: CodexModel, level: string) {
    const effort = next.efforts.includes(level) ? level : next.defaultEffort
    const isDefault = next.model === defaults.model && effort === defaults.effort
    selectChoice(isDefault ? undefined : { model: next.model, effort })
  }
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
          {error ||
            (!models
              ? "モデル一覧を取得中…"
              : !valid
                ? "利用できる組み合わせを選び直してください。"
                : "このブラウザのすべての文書に適用します。")}
        </small>
        {error && <button onClick={() => setRetry(retry + 1)}>再取得</button>}
        {choice && <button onClick={() => selectChoice()}>既定に戻す</button>}
      </div>
    </div>
  )
}
