import { useState } from "react"
import { Download, LoaderCircle, Sparkles } from "lucide-react"
import { api, formatNames, imageUrl, modelLabel, type Config, type FileInfo } from "./api"
import { appName, Modal } from "./ui"

type Props = {
  doc: FileInfo
  config: Config
  live: boolean
  close: () => void
  saved: () => void
}

export function Rename({ doc, config, live, close, saved }: Props) {
  const { name, extension, id } = doc
  const initial = extension && name.endsWith(extension) ? name.slice(0, -extension.length) : name
  const [value, setValue] = useState(initial)
  const [busy, setBusy] = useState<"suggest" | "save">()
  const [proposed, setProposed] = useState(false)
  const [error, setError] = useState("")
  // An older process can serve the new UI from dist without the rename API.
  if (!extension) {
    return (
      <Modal title="ファイル名を変更" close={close}>
        <p role="alert">
          ファイル名を変更するには、サーバーを再起動してから画面を再読み込みしてください。
          VS Code では「タスクの実行」から「{appName}: 起動・再起動」を選べます。
        </p>
      </Modal>
    )
  }
  const base = "docs/" + id
  const stem = value.trim()
  const changed = stem + extension !== name
  const canSuggest = live && config.ready

  function edit(next: string) {
    setValue(next)
    setProposed(false)
    setError("")
  }
  async function suggest() {
    setBusy("suggest")
    setError("")
    try {
      const { provider, model, effort, vision, url } = config
      const result = await api<{ stem: string }>(base + "/name/suggest", {
        mode: "live",
        provider,
        model,
        effort,
        vision,
        url,
      })
      edit(result.stem)
      setProposed(true)
    } catch (e) {
      setError((e as Error).message)
    } finally {
      setBusy(undefined)
    }
  }
  async function save(download: boolean) {
    if (!stem || busy) return
    setBusy("save")
    try {
      if (changed) await api(base + "/name", { previous: name, stem }, "PUT")
      if (download) {
        const link = document.createElement("a")
        link.href = "/api/" + base + "/download"
        link.download = ""
        link.click()
      }
      if (changed) saved()
      else close()
    } catch (e) {
      setError((e as Error).message)
      setBusy(undefined)
    }
  }
  return (
    <Modal title="ファイル名を変更" close={() => busy !== "save" && close()}>
      <div className="rename">
        <div className="rename-source">
          <img src={imageUrl(id, 1, undefined, 200)} alt="1ページ目" />
          <div>
            <small>
              {formatNames[doc.format]}　{doc.total} ページ
            </small>
            <div>{name}</div>
          </div>
        </div>
        <div className="rename-ai">
          <button className="action" onClick={suggest} disabled={!!busy || !canSuggest}>
            {busy === "suggest" ? <LoaderCircle className="sending" /> : <Sparkles />}
            {busy === "suggest" ? "タイトルを読み取り中…" : "AIで候補を作成"}
          </button>
          {canSuggest ? (
            <small>
              {doc.total === 1 ? "1ページ目" : "先頭の最大2ページ"}の
              {config.vision ? "画像と抽出文字" : "抽出文字"}を送信します。
              <br />
              {modelLabel(config)} · {config.url}
            </small>
          ) : (
            <small>
              {config.ready
                ? "模擬回答では手入力できます。AIを使うには「モデルとプロジェクト」で実モデルを選んでください。"
                : "AIで候補を作るにはモデルの接続設定を確認してください。手入力でも変更できます。"}
            </small>
          )}
        </div>
        <div>
          <div className="rename-label">
            <label htmlFor="filename">新しいファイル名</label>
            {value !== initial && (
              <button onClick={() => edit(initial)} disabled={!!busy}>
                元に戻す
              </button>
            )}
          </div>
          <div className="formrow">
            <textarea
              className="line"
              id="filename"
              rows={2}
              spellCheck={false}
              value={value}
              readOnly={!!busy}
              onChange={(e) => edit(e.target.value.replace(/\r?\n/g, " "))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  if (changed) void save(false)
                }
              }}
            />
            <span>{extension}</span>
          </div>
          <small role="status">
            {proposed && !changed
              ? "読み取った候補は現在のファイル名と同じです。"
              : "アプリ内の名前を変更します。PC 上の原本はそのままです。"}
          </small>
          {error && <p role="alert">{error}</p>}
        </div>
      </div>
      <div className="dialog-buttons rename-actions">
        <button className="action" onClick={() => save(true)} disabled={!!busy || !stem}>
          <Download />
          {changed ? "変更してダウンロード" : "ダウンロード"}
        </button>
        <button onClick={close} disabled={busy === "save"}>
          キャンセル
        </button>
        <button
          className="primary"
          disabled={!!busy || !stem || !changed}
          onClick={() => save(false)}
        >
          変更する
        </button>
      </div>
    </Modal>
  )
}
