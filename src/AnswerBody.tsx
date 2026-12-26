import { useCallback, useMemo, useState, type ComponentProps } from "react"
import { createPortal } from "react-dom"
import { ZoomIn } from "lucide-react"
import Markdown, { type Components } from "react-markdown"
import { findAndReplace } from "mdast-util-find-and-replace"
import remarkMath from "remark-math"
import remarkGfm from "remark-gfm"
import rehypeKatex from "rehype-katex"
import { copyMathSelection, keepMathSource } from "./ChatMath"
import { imageUrl, type Source, type Trace } from "./api"
import { Modal } from "./ui"

const svgNS = "http://www.w3.org/2000/svg"
const tags = new Set(
  "svg title desc g defs marker path line polyline polygon circle ellipse rect text tspan linearGradient radialGradient stop clipPath".split(
    " ",
  ),
)
const attributes = new Set(
  `xmlns viewBox preserveAspectRatio width height x y x1 y1 x2 y2 cx cy r rx ry d points
   fill fill-opacity fill-rule stroke stroke-width stroke-linecap stroke-linejoin stroke-dasharray
   stroke-dashoffset stroke-opacity stroke-miterlimit color opacity transform id
   font-size font-family font-weight font-style text-anchor dominant-baseline alignment-baseline
   dx dy rotate letter-spacing baseline-shift textLength lengthAdjust
   marker-start marker-mid marker-end markerWidth markerHeight refX refY orient markerUnits
   offset stop-color stop-opacity gradientUnits gradientTransform fx fy clip-path clip-rule
   role aria-label aria-labelledby`.split(/\s+/),
)

// Treat a model drawing as an isolated static image. Never insert its markup
// into the app DOM. Only in-image references such as arrowheads are allowed.
function drawing(source: string) {
  if (source.length > 65536 || /<!DOCTYPE|<!ENTITY|<\?/i.test(source)) return
  const xml = new DOMParser().parseFromString(source, "image/svg+xml")
  const svg = xml.documentElement
  if (svg.tagName !== "svg" || xml.getElementsByTagName("*").length > 800) return
  for (const el of xml.querySelectorAll("*")) {
    if (!tags.has(el.tagName) || (el.namespaceURI && el.namespaceURI !== svgNS)) return
    for (const { name, value } of el.attributes) {
      if (!attributes.has(name) || (name === "xmlns" && value !== svgNS)) return
      if (/\\|\/\*|url\s*\(/i.test(value) && !/^url\(#[\w.-]+\)$/.test(value)) return
    }
  }
  const dimension = (key: string) => Number(svg.getAttribute(key)?.replace(/px$/, ""))
  const bounds = svg
    .getAttribute("viewBox")
    ?.trim()
    .split(/[\s,]+/)
    .map(Number) ?? [0, 0, dimension("width"), dimension("height")]
  if (bounds.length !== 4 || !bounds.every(Number.isFinite) || bounds[2] <= 0 || bounds[3] <= 0)
    return
  svg.setAttribute("xmlns", svgNS)
  svg.setAttribute("viewBox", bounds.join(" "))
  svg.removeAttribute("width")
  svg.removeAttribute("height")
  if (!svg.hasAttribute("font-family")) svg.setAttribute("font-family", "sans-serif")
  return {
    src:
      "data:image/svg+xml;charset=utf-8," +
      encodeURIComponent(new XMLSerializer().serializeToString(svg)),
    caption:
      svg.querySelector("title")?.textContent?.trim() || svg.getAttribute("aria-label") || "",
  }
}

function AnswerFigure({ src, label, caption }: { src: string; label: string; caption: string }) {
  const [open, setOpen] = useState(false)
  const [zoom, setZoom] = useState(false)
  const [failed, setFailed] = useState(false)
  if (failed)
    return (
      <span className="figure-error">
        {label}を表示できませんでした。{caption}
      </span>
    )
  return (
    <>
      <button
        type="button"
        className="answer-figure"
        title="図を拡大"
        aria-label={label + "を拡大 " + caption}
        onClick={() => {
          setZoom(false)
          setOpen(true)
        }}
      >
        <img src={src} alt={caption || label} onError={() => setFailed(true)} />
        <span className="figure-caption">
          <span>{label}</span>
          {caption}
          <ZoomIn />
        </span>
      </button>
      {open &&
        createPortal(
          <Modal title={label} close={() => setOpen(false)} wide>
            <div className="figure-view">
              <button
                type="button"
                title={zoom ? "全体を表示" : "さらに拡大"}
                aria-pressed={zoom}
                onClick={() => setZoom(!zoom)}
              >
                <img src={src} alt={caption || label} />
              </button>
            </div>
            {caption && <div className="figure-description">{caption}</div>}
          </Modal>,
          document.body,
        )}
    </>
  )
}

function Diagram({ source }: { source: string }) {
  const image = useMemo(() => drawing(source), [source])
  if (image) return <AnswerFigure {...image} label="解説図" />
  return (
    <details className="figure-error">
      <summary>解説図を表示できませんでした。作図コードを確認</summary>
      <pre>
        <code>{source}</code>
      </pre>
    </details>
  )
}

const AnswerBlock: Components["pre"] = ({ node, ...props }) => {
  const code = node?.children[0]
  if (
    code?.type === "element" &&
    code.tagName === "code" &&
    String(code.properties.className).toLowerCase() === "language-svg"
  ) {
    const text = code.children[0]
    if (text?.type === "text") return <Diagram source={text.value} />
  }
  return <pre {...props} />
}

const PendingBlock: Components["pre"] = ({ node, ...props }) => {
  const code = node?.children[0]
  if (code?.type === "element" && String(code.properties.className).toLowerCase() === "language-svg")
    return <small className="coverage">解説図を作成中…</small>
  return <pre {...props} />
}

// Convert citations only in prose. A global replacement also edits SVG labels,
// image descriptions, equations and code samples before Markdown parses them.
function remarkPages() {
  return (tree: Parameters<typeof findAndReplace>[0]) => {
    findAndReplace(
      tree,
      [
        /\[p\.\s*(\d+)\]/gi,
        (_, page) => ({
          type: "link",
          url: "#folio-page-" + page,
          children: [{ type: "text", value: "p." + page }],
        }),
      ],
      { ignore: ["link", "linkReference"] },
    )
  }
}

export function AnswerBody({
  id,
  text,
  trace,
  toSource,
  onContextMenu,
}: {
  id: string
  text: string
  trace?: Trace
  toSource?: (source: Source) => void
  onContextMenu?: ComponentProps<"div">["onContextMenu"]
}) {
  const { sources, fileAccess } = trace || {}
  const sourceImage = useCallback(
    ({ src, alt }: ComponentProps<"img">) => {
      if (typeof src !== "string" || !src.startsWith("#folio-image-")) return null
      if (!trace) return <small className="coverage">原文の画像を準備中…</small>
      const s = sources?.find((item) => item.image && !item.snippet && item.imageRef === src)
      if (!s || (s.kind !== "page" && !(s.kind === "rect" && s.boxes.length === 1)))
        return <span className="figure-error">原文の画像を確認できません。{alt}</span>
      return (
        <AnswerFigure
          src={imageUrl(id, s.p, s.boxes[0])}
          label={"原文 p." + s.p + (s.kind === "rect" ? "（部分）" : "")}
          caption={alt || ""}
        />
      )
    },
    [id, sources, trace],
  )
  return (
    <div className="body" onContextMenu={onContextMenu} onCopy={copyMathSelection}>
      <Markdown
        remarkPlugins={[remarkGfm, remarkMath, remarkPages]}
        rehypePlugins={[keepMathSource, rehypeKatex]}
        components={{
          pre: trace ? AnswerBlock : PendingBlock,
          img: sourceImage,
          a: ({ children, href }) => {
            const page = href?.match(/^#folio-page-(\d+)$/)?.[1]
            const s =
              page &&
              sources?.find((item) => item.p === Number(page) && (!fileAccess || !item.snippet))
            return s && toSource ? (
              <button className="inline-cite" onClick={() => toSource(s)}>
                {children}
              </button>
            ) : (
              <span>{children}</span>
            )
          },
        }}
      >
        {text}
      </Markdown>
    </div>
  )
}
