export type Box = { p: number; box: number[] }
export type Origin = { type: "doc" | "page" | "text" | "rect"; p?: number; text?: string; boxes: Box[] }
export type Position = { page: number; x: number; y: number; scale: string; rotation: number }
export type View = {
  position?: Position
  thread?: string
  pane?: boolean
  width?: number
  rail?: boolean
  marks?: boolean
}
export const formatNames = { pdf: "PDF", html: "HTML", markdown: "Markdown" }
export type Doc = {
  id: string
  name: string
  format: keyof typeof formatNames
  total: number
  project: string
  view: View
}
export type Config = {
  provider: "codex" | "http" | "invalid"
  url: string
  model: string
  effort?: string
  ready: boolean
  vision: boolean
  local: boolean
}
export type Library = { docs: Omit<Doc, "view">[]; projects: string[]; config: Config }
export type CodexChoice = { model: string; effort: string }
export type CodexModel = { model: string; name: string; efforts: string[]; defaultEffort: string }
export type Memory = { id: string; text: string; version?: string }
export type Source = { p: number; kind: Origin["type"]; boxes: Box[]; image: boolean; text?: string }
export type Trace = {
  sources?: Source[]
  refs?: string[]
  history?: string[]
  memory?: string[]
  versions?: Record<string, string>
  notes?: string[]
  cited?: number[]
  mode?: string
  model?: string
  effort?: string | null
  destination?: string
  scope?: Scope
}
export type Message = {
  id: string
  thread: string
  parent: string | null
  tab: string
  role: "answer" | "user"
  text: string
  trace: Trace
  saved: number
}
export type Tab = { id: string; number: number; label: string; tip: string; fork: string | null }
export type Thread = {
  id: string
  origin: Origin
  title: string
  messages: Message[]
  tabs: Tab[]
  active: string
}
export type Progress = { indexed: number; noText: number[] }
export type Data = { document: Doc; threads: Thread[]; progress: Progress; memory: Memory[] }
export type Scope = "all" | "page" | "selection"
export type Ask = {
  confirm?: string
  origin?: Origin
  parent?: string
  tab?: string
  q: string
  scope: Scope
  mode: "live" | "mock"
  model?: string
  effort?: string
  refs: string[]
  omit: string[]
}
export type Plan = {
  confirm: string
  provider: Config["provider"] | "mock"
  sources: Source[]
  notes: string[]
  model: string
  effort?: string | null
  destination: string
  history: Message[]
  refs: Message[]
  memory: Memory[]
  q: string
  scope: Scope
  mode: string
}
export const modelLabel = ({ model, effort }: Pick<Trace, "model" | "effort">) =>
  effort ? model + " · " + effort : model
export type Target = { thread: string; tab: string; answer?: string }
export const labels = {
  doc: "文書全体",
  page: "このページ",
  text: "選択したテキスト",
  rect: "選択した範囲",
}
export const scopes = { all: "文書全体を参照", page: "このページのみ", selection: "選択範囲のみ" }
export const tabLabel = (tab: Tab) => (tab.number ? "分岐 " + tab.number : "メイン")
export const pageLabel = (o: Origin) =>
  o.p
    ? "p." + o.p + (o.boxes.at(-1) && o.boxes.at(-1)!.p !== o.p ? "–" + o.boxes.at(-1)!.p : "")
    : "文書全体"
export const imageUrl = (id: string, p: number, b?: Box, size = 1600) =>
  "/api/docs/" + id + "/image/" + p + "?size=" + size + (b ? "&box=" + b.box.join(",") : "")
export function ancestors(t: Thread, tip: string) {
  const map = new Map(t.messages.map((m) => [m.id, m]))
  const path: Message[] = []
  let node = map.get(tip)
  while (node) {
    path.push(node)
    node = node.parent ? map.get(node.parent) : undefined
  }
  return path.reverse()
}
export async function api<T = unknown>(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
): Promise<T> {
  const form = body instanceof FormData
  const r = await fetch("/api/" + path, {
    method,
    headers: {
      "X-Folio": "1",
      ...(!form && body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: form ? body : JSON.stringify(body),
    keepalive: method === "PUT",
  })
  if (!r.ok) {
    const detail = await r
      .json()
      .then((v) => v.detail)
      .catch(() => null)
    throw Error(typeof detail === "string" ? detail : "処理に失敗しました（" + r.status + "）")
  }
  return r.json()
}
