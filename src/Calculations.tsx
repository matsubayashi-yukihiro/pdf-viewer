import { useState } from "react"
import { Download, Maximize2 } from "lucide-react"
import type { Calculation } from "./api"
import { Modal } from "./ui"

function downloadCode(code: string, number: number) {
  const url = URL.createObjectURL(new Blob([code], { type: "text/plain;charset=utf-8" }))
  const a = document.createElement("a")
  a.href = url
  a.download = "calculation-" + number + ".py"
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export const calculationNote =
  "検算・シミュレーションは隔離した Python で実行できます。計算の出力と、画像対応時はグラフもモデルに送ります。"

export function Calculations({ runs }: { runs?: Calculation[] }) {
  const [zoom, setZoom] = useState<string>()
  if (!runs?.length) return null
  return (
    <section className="calculations" aria-label="Python の実行結果">
      {runs.map((run, index) => (
        <div key={index}>
          {run.plots.map((id, i) => {
            const url = "/api/plots/" + id
            const label = "計算 " + (index + 1) + " のグラフ " + (i + 1)
            return (
              <figure key={id}>
                <button onClick={() => setZoom(url)} title="グラフを拡大">
                  <img src={url} alt={label} loading="lazy" />
                </button>
                <figcaption>
                  <button onClick={() => setZoom(url)}><Maximize2 />拡大</button>
                  <a href={url} download={label + ".png"}><Download />PNG</a>
                </figcaption>
              </figure>
            )
          })}
          <details>
            <summary>
              Python {runs.length > 1 && index + 1}　{run.ok ? "実行コードと出力" : "実行エラー"}
            </summary>
            <pre>{run.code}</pre>
            <button onClick={() => downloadCode(run.code, index + 1)}>
              <Download />コードを保存（.py）
            </button>
            {run.output && <pre className={run.ok ? "" : "failed"}>{run.output}</pre>}
          </details>
        </div>
      ))}
      {zoom && (
        <Modal title="計算結果" close={() => setZoom(undefined)} wide>
          <img className="calculation-large" src={zoom} alt="計算結果のグラフ" />
        </Modal>
      )}
    </section>
  )
}
