export type Box = { p: number; box: number[] }
export type Origin = {
  type: "doc" | "page" | "text" | "rect"
  p?: number
  text?: string
  boxes: Box[]
}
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
  extension: string
  format: keyof typeof formatNames
  total: number
  folder: string | null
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
export type Folder = {
  id: string
  parent: string | null
  name: string
  path: string
  count: number
}
export type Library = {
  docs: (Omit<Doc, "view"> & { archived?: number; location?: string })[]
  projects: string[]
  config: Config
  folders: Folder[]
  count: number
  archive: number
  version: number
}
export type LibraryScope = { folder: string; q: string; format: string }
export type FileSelection = LibraryScope & { ids?: string[]; exclude?: string[]; version: number }
export type Listing = Pick<Library, "docs" | "count"> & { pages: number; version: number }
export type FileInfo = Pick<Doc, "id" | "name" | "extension" | "format" | "total">
export type CodexChoice = { model: string; effort: string }
export type CodexModel = { model: string; name: string; efforts: string[]; defaultEffort: string }
export type Memory = { id: string; text: string; version?: string }
export type Source = {
  p: number
  kind: Origin["type"]
  boxes: Box[]
  image: boolean
  imageRef?: string
  text?: string
  supplement?: string
  snippet?: boolean
  layout?: boolean
  original?: boolean
  spans?: boolean
  context?: boolean
  partial?: boolean
}
type FileAccess = { format: Doc["format"]; vision: boolean; pages: number[] | null }
type ViewerContext = { current: number; pages: number[] }
export type Section = {
  id: number
  title: string
  number: string
  level: number
  start: number
  end: number
  inferred: boolean
}
export class SectionChoice extends Error {
  constructor(
    message: string,
    readonly sections: Section[],
  ) {
    super(message)
  }
}
export type Calculation = { code: string; output: string; ok: boolean; plots: string[] }
export type Trace = {
  calculations?: Calculation[]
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
  fileAccess?: FileAccess | null
  viewer?: ViewerContext | null
  sourceReads?: { start: number; end: number }[]
  additional?: Source[]
  batches?: number
  target?: { kind: string; pages: number[]; label?: string }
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
export type Progress = { indexed: number; noText: number[]; ready: boolean }
export type Data = { document: Doc; threads: Thread[]; progress: Progress; memory: Memory[] }
export type Scope = "all" | "search" | "page" | "selection"
export type Ask = {
  confirm?: string
  origin?: Origin
  parent?: string
  tab?: string
  q: string
  scope: Scope
  section?: number
  current?: number
  reset?: boolean
  mode: "live" | "mock"
  model?: string
  effort?: string
  refs: string[]
  omit: string[]
}
export type Plan = {
  confirm: string
  vision?: boolean
  provider: Config["provider"] | "mock"
  sources: Source[]
  batches: number[]
  catalog?: { sections: Section[] } | null
  fileAccess?: FileAccess | null
  viewer?: ViewerContext | null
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
export const scopes = {
  all: "全文読解・範囲指定",
  search: "全文検索",
  page: "このページのみ",
  selection: "選択範囲のみ",
}
export const fileSearch = (format: Doc["format"]) => "元" + formatNames[format] + "を調べる"
export const tabLabel = (tab: Pick<Tab, "number">) => (tab.number ? "分岐 " + tab.number : "メイン")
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
async function request(
  path: string,
  body?: unknown,
  method = body === undefined ? "GET" : "POST",
  accept = "application/json",
  signal?: AbortSignal,
) {
  const form = body instanceof FormData
  const r = await fetch("/api/" + path, {
    method,
    signal,
    headers: {
      "X-Folio": "1",
      Accept: accept,
      ...(!form && body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: form ? body : JSON.stringify(body),
    keepalive: method === "PUT",
  })
  if (!r.ok) {
    if (r.status === 405) {
      throw Error(
        "サーバーがこの操作に対応していません（405）。サーバーを再起動して画面を再読み込みしてください。",
      )
    }
    const detail = await r
      .json()
      .then((v) => v.detail)
      .catch(() => null)
    if (Array.isArray(detail?.sections)) throw new SectionChoice(detail.message, detail.sections)
    throw Error(typeof detail === "string" ? detail : "処理に失敗しました（" + r.status + "）")
  }
  return r
}
export async function api<T = unknown>(
  path: string,
  body?: unknown,
  method?: string,
  signal?: AbortSignal,
): Promise<T> {
  return (await request(path, body, method, undefined, signal)).json()
}

export type AnswerUpdate = { type: "status" | "delta" | "replace"; text: string }
type AnswerEvent<T> =
  | AnswerUpdate
  | { type: "error"; text: string }
  | { type: "cancelled" }
  | { type: "done"; target: T }

export class AnswerController extends AbortController {
  stream?: string | null
  private stopping = false

  stop() {
    if (this.stopping) return
    this.stopping = true
    // Before streaming (or with an older server), only the fetch can be stopped.
    if (!this.stream) return this.abort()
    // Wait for the stream to report cancellation or a result already committed.
    void api("streams/" + this.stream + "/cancel", {}, "POST", AbortSignal.timeout(3000))
      .catch(() => this.abort())
  }
}

export async function ask(
  path: string,
  req: Ask,
  update: (event: AnswerUpdate) => void,
  controller: AnswerController,
): Promise<Target> {
  if (req.mode === "mock") return api<Target>(path, req)
  return streamed<Target>(path, req, update, controller)
}
export async function streamed<T>(
  path: string,
  req: unknown,
  update: (event: AnswerUpdate) => void,
  controller: AnswerController,
): Promise<T> {
  const r = await request(path, req, "POST", "application/x-ndjson", controller.signal)
  controller.stream = r.headers.get("X-Folio-Stream")
  // A server started before a frontend rebuild may still return a single target.
  if (r.headers.get("content-type")?.startsWith("application/json")) return r.json()
  const interrupted = "回答の受信が途中で止まりました。"
  if (!r.body) throw Error(interrupted)
  const reader = r.body.pipeThrough(new TextDecoderStream()).getReader()
  let rest = ""
  try {
    for (;;) {
      const { value, done } = await reader.read()
      // A disconnect can leave a complete last event without its newline.
      const lines = (rest + (value ?? "")).split("\n")
      if (!done) rest = lines.pop()!
      for (const line of lines) {
        if (!line) continue
        const event: AnswerEvent<T> = JSON.parse(line)
        if (event.type === "error") throw Error(event.text)
        if (event.type === "cancelled") {
          controller.abort()
          throw controller.signal.reason
        }
        if (event.type === "done") return event.target
        update(event)
      }
      if (done) throw Error(interrupted)
    }
  } catch (err) {
    void reader.cancel().catch(() => {})
    if (err instanceof TypeError || err instanceof SyntaxError) throw Error(interrupted)
    throw err
  } finally {
    reader.releaseLock()
  }
}
