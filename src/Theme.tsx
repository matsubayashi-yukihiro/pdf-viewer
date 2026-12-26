import { useEffect, useLayoutEffect, useState } from "react"
import { Check } from "lucide-react"
import { Modal } from "./ui"

const modes = [
  ["light", "ライト"],
  ["dark", "ダーク"],
  ["sepia", "セピア"],
  ["system", "システム"],
] as const
const accents = [
  ["orange", "オレンジ"],
  ["blue", "ブルー"],
  ["teal", "ティール"],
  ["violet", "パープル"],
  ["rose", "ローズ"],
] as const
const storageKey = "folio-theme"
const systemDark = window.matchMedia("(prefers-color-scheme: dark)")

function readTheme() {
  let saved: Record<string, unknown> | null = null
  try {
    saved = JSON.parse(localStorage.getItem(storageKey) || "null")
  } catch {
    // A damaged preference should not prevent opening the library.
  }
  return {
    mode: modes.find(([id]) => id === saved?.mode)?.[0] ?? "light",
    accent: accents.find(([id]) => id === saved?.accent)?.[0] ?? "orange",
    pages: saved?.pages === true,
  }
}

export function useTheme() {
  const [theme, setTheme] = useState(readTheme)
  useLayoutEffect(() => {
    const root = document.documentElement
    const apply = () => {
      const systemMode = systemDark.matches ? "dark" : "light"
      root.dataset.theme = theme.mode === "system" ? systemMode : theme.mode
      root.dataset.accent = theme.accent
      root.toggleAttribute("data-theme-pages", theme.pages)
    }
    apply()
    if (theme.mode !== "system") return
    systemDark.addEventListener("change", apply)
    return () => systemDark.removeEventListener("change", apply)
  }, [theme])
  useEffect(() => {
    const sync = (e: StorageEvent) => {
      if (e.key === storageKey || e.key === null) setTheme(readTheme())
    }
    window.addEventListener("storage", sync)
    return () => window.removeEventListener("storage", sync)
  }, [])
  function change(patch: Partial<typeof theme>) {
    const next = { ...theme, ...patch }
    setTheme(next)
    try {
      localStorage.setItem(storageKey, JSON.stringify(next))
    } catch {
      // Still allow switching colors for this session.
    }
  }
  return { theme, change }
}

function Sample({ mode }: { mode: string }) {
  return (
    <span className="theme-sample" data-theme={mode}>
      <span />
    </span>
  )
}

export function ThemePicker({
  theme,
  change,
  close,
}: ReturnType<typeof useTheme> & { close: () => void }) {
  return (
    <Modal title="カラーテーマ" close={close}>
      <div className="theme-picker">
        <fieldset>
          <legend>表示モード</legend>
          <div className="theme-modes">
            {modes.map(([mode, label]) => (
              <label key={mode}>
                <input
                  type="radio"
                  name="theme"
                  value={mode}
                  checked={theme.mode === mode}
                  onChange={() => change({ mode })}
                />
                <span className="theme-preview" aria-hidden="true">
                  <Sample mode={mode === "system" ? "light" : mode} />
                  {mode === "system" && <Sample mode="dark" />}
                  <Check />
                </span>
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        <fieldset>
          <legend>アクセントカラー</legend>
          <div className="theme-accents">
            {accents.map(([accent, label]) => (
              <label key={accent} data-accent={accent}>
                <input
                  type="radio"
                  name="accent"
                  value={accent}
                  checked={theme.accent === accent}
                  onChange={() => change({ accent })}
                />
                <span aria-hidden="true">
                  <Check />
                </span>
                {label}
              </label>
            ))}
          </div>
        </fieldset>
        <div className="theme-pages">
          <label>
            <input
              type="checkbox"
              checked={theme.pages}
              onChange={(e) => change({ pages: e.target.checked })}
              aria-describedby="theme-pages-note"
            />
            文書ページにもテーマを適用
          </label>
          <small id="theme-pages-note">
            ダークとセピアでは図や写真の表示色も変わります。原本や送信画像には影響しません。
          </small>
        </div>
      </div>
    </Modal>
  )
}
