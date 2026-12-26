import {
  getDocument,
  GlobalWorkerOptions,
  AnnotationEditorType,
  AnnotationMode,
  PagesMapper,
  PDFWorker,
  type PDFDocumentProxy,
} from "pdfjs-dist"
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url"
import { PDFViewer, PDFLinkService, PDFFindController, EventBus } from "pdfjs-dist/web/pdf_viewer.mjs"
import type { Box, Origin, Position, Thread } from "./api"

GlobalWorkerOptions.workerSrc = worker
// PDF.js multiplexes document-specific loading tasks on an explicit worker.
// Keep it until the last task (including any still loading) has released it.
let sharedWorker: PDFWorker | undefined
let workerUsers = 0

export type Outline = { title: string; level: number; go: () => void }
type Events = {
  page: (page: number) => void
  zoom: (scale: number) => void
  save: (point: Position) => void
  results: (n: number, total: number) => void
  outline: (items: Outline[]) => void
  back: (page: number) => void
  ready: () => void
  error: (text: string) => void
  open: (thread: Thread) => void
}
type Page = ReturnType<PDFViewer["getPageView"]>
const clamp = (x: number, high: number) => Math.max(0, Math.min(x, high))

// PDF.js 5.4 checks getPage synchronously against a shared count. Loading
// or closing another document overwrites it, even during a search. Keep
// this wrapper independent of Engine: PDF.js retains its transport listener
// after destroy, so capturing the viewer here would retain the entire panel.
function bindPageCount(file: PDFDocumentProxy) {
  const getPage = file.getPage.bind(file)
  file.getPage = (n) => {
    PagesMapper.instance.pagesNumber = file.numPages
    return getPage(n)
  }
}

// Convert via each page's viewport, including CropBox offsets, rotation and UserUnit.
// Store the unscaled PDF coordinates only. Actual CSS dimensions may be rounded.
function pdfPoint(v: Page, x: number, y: number) {
  const r = v.div.getBoundingClientRect()
  return v.viewport.convertToPdfPoint(
    (x * v.viewport.width) / r.width,
    (y * v.viewport.height) / r.height,
  ) as number[]
}
function pdfBox(v: Page, r: DOMRect): Box {
  const a = v.div.getBoundingClientRect()
  const [x, y] = pdfPoint(v, clamp(r.left - a.left, a.width), clamp(r.top - a.top, a.height))
  const [u, w] = pdfPoint(v, clamp(r.right - a.left, a.width), clamp(r.bottom - a.top, a.height))
  return { p: v.id, box: [Math.min(x, u), Math.min(y, w), Math.max(x, u), Math.max(y, w)] }
}
function cssBox(v: Page, b: Box) {
  const [x, y, u, w] = v.viewport.convertToViewportRectangle(b.box)
  const sx = v.div.clientWidth / v.viewport.width,
    sy = v.div.clientHeight / v.viewport.height
  return new DOMRect(
    Math.min(x, u) * sx,
    Math.min(y, w) * sy,
    Math.abs(x - u) * sx,
    Math.abs(y - w) * sy,
  )
}
export class Engine {
  readonly bus = new EventBus()
  readonly links = new PDFLinkService({ eventBus: this.bus, ignoreDestinationZoom: true })
  readonly find = new PDFFindController({ eventBus: this.bus, linkService: this.links })
  readonly controller = new AbortController()
  readonly viewer: PDFViewer
  readonly task: ReturnType<typeof getDocument>
  private observer: ResizeObserver
  private layer: HTMLDivElement
  private marks: Thread[] = []
  private active = ""
  private draft?: Origin
  private selection?: Origin
  private destination?: Origin
  private pendingJump?: Origin
  private flashTimer = 0
  private saved?: Position
  private suspended = false
  private pendingFile?: PDFDocumentProxy
  private initialized = false
  private oldWidth = 0
  private oldHeight = 0
  private timer = 0
  private frame = 0
  constructor(
    readonly panel: HTMLDivElement,
    doc: string,
    start: Position | undefined,
    private events: Events,
    private history: Position[],
  ) {
    const eventBus = this.bus
    const signal = this.controller.signal
    this.links.externalLinkEnabled = false
    this.viewer = new PDFViewer({
      container: panel,
      viewer: panel.firstElementChild as HTMLDivElement,
      eventBus,
      linkService: this.links,
      findController: this.find,
      removePageBorders: false,
      annotationMode: AnnotationMode.ENABLE,
      // The viewer handles drops itself. PDF.js's editor registers document-wide
      // drag handlers before it has initialized the editable annotation types.
      annotationEditorMode: AnnotationEditorType.DISABLE,
      enableAutoLinking: false,
      ...{ abortSignal: signal },
      imageResourcesPath: "/pdf/web/images/",
    })
    this.layer = document.createElement("div")
    this.layer.className = "annotations"
    panel.append(this.layer)
    this.links.setViewer(this.viewer)
    const go = this.links.goToDestination.bind(this.links)
    this.links.goToDestination = (dest) => {
      this.push()
      return go(dest)
    }
    eventBus.on("pagesinit", () => {
      this.viewer.currentScaleValue = start?.scale || "auto"
      if (start?.rotation) this.viewer.pagesRotation = start.rotation
      this.initialized = true
      this.oldWidth = panel.clientWidth
      this.oldHeight = panel.clientHeight
      if (start) this.restore(start)
      if (this.pendingJump) {
        this.go(this.pendingJump)
        this.pendingJump = undefined
      }
      this.capture()
      this.events.ready()
      this.draw()
    })
    eventBus.on("pagechanging", ({ pageNumber }: { pageNumber: number }) => events.page(pageNumber))
    eventBus.on("scalechanging", ({ scale }: { scale: number }) => events.zoom(scale))
    eventBus.on("updateviewarea", () => {
      this.capture()
      this.queueDraw()
    })
    eventBus.on("pagerendered", () => this.queueDraw())
    const count = ({ matchesCount }: { matchesCount?: { current: number; total: number } }) => {
      if (matchesCount) events.results(matchesCount.current, matchesCount.total)
    }
    eventBus.on("updatefindmatchescount", count)
    eventBus.on("updatefindcontrolstate", count)
    this.observer = new ResizeObserver(() => {
      if (
        this.suspended ||
        !this.initialized ||
        !panel.clientWidth ||
        (panel.clientWidth === this.oldWidth && panel.clientHeight === this.oldHeight)
      )
        return
      const point = this.saved
      this.oldWidth = panel.clientWidth
      this.oldHeight = panel.clientHeight
      if (point) {
        this.restore(point)
        this.saved = point
      }
      this.queueDraw()
    })
    this.observer.observe(panel)
    this.task = getDocument({
      worker: (sharedWorker ??= new PDFWorker()),
      url: "/api/docs/" + doc + "/file",
      cMapUrl: "/pdf/cmaps/",
      cMapPacked: true,
      wasmUrl: "/pdf/wasm/",
      standardFontDataUrl: "/pdf/standard_fonts/",
      isEvalSupported: false,
      useWorkerFetch: true,
      enableXfa: false,
    })
    workerUsers++
    this.task.promise
      .then(async (file) => {
        if (signal.aborted) return
        bindPageCount(file)
        // PDFViewer starts its own first-page request in setDocument. If the
        // tab closes mid-request it can reject the *next* pages promise after
        // reset. Resolve the cached page here, while cancellation is ours.
        await file.getPage(1)
        if (signal.aborted) return
        // Don't initialize auto zoom against a detached, zero-width panel.
        if (this.suspended) this.pendingFile = file
        else this.showFile(file)
        const list: Outline[] = []
        type Item = NonNullable<Awaited<ReturnType<typeof file.getOutline>>>[number]
        const add = (item: Item, level: number) => {
          if (item.dest)
            list.push({
              title: item.title,
              level,
              go: () => void this.links.goToDestination(item.dest!),
            })
          item.items.forEach((c) => add(c, level + 1))
        }
        const outline = await file.getOutline().catch(() => null)
        outline?.forEach((item) => add(item, 0))
        if (!signal.aborted) events.outline(list)
      })
      .catch((err) => {
        if (signal.aborted) return
        events.error(
          err.name === "PasswordException"
            ? "パスワード保護されたPDFは開けません。"
            : "文書を表示できません。" + String(err),
        )
      })
  }
  private showFile(file: PDFDocumentProxy) {
    this.links.setDocument(file)
    this.viewer.setDocument(file)
  }
  suspend() {
    // Read before detaching: a scroll event and the debounced save may
    // both still be pending when the user clicks the next tab.
    const point = this.position()
    this.suspended = true
    clearTimeout(this.timer)
    cancelAnimationFrame(this.frame)
    this.frame = 0
    this.selection = undefined
    if (!point) return
    this.saved = point
    this.events.save(point)
    // Don't retain the full PDF.js scroll buffer for every idle tab.
    const bounds = this.panel.getBoundingClientRect()
    const offscreen = [...this.viewer.getCachedPageViews()].filter((page: Page) => {
      const rect = page.div.getBoundingClientRect()
      return rect.bottom <= bounds.top || rect.top >= bounds.bottom
    })
    for (const page of offscreen) page.destroy()
  }
  resume() {
    if (!this.suspended) return
    this.suspended = false
    if (this.pendingFile) {
      this.showFile(this.pendingFile)
      this.pendingFile = undefined
    }
    if (!this.initialized || !this.saved) return
    const resized =
      this.oldWidth !== this.panel.clientWidth || this.oldHeight !== this.panel.clientHeight
    this.oldWidth = this.panel.clientWidth
    this.oldHeight = this.panel.clientHeight
    this.restore(this.saved, resized)
  }
  destroy() {
    if (this.controller.signal.aborted) return
    this.observer.disconnect()
    this.controller.abort()
    this.initialized = false
    this.layer.remove()
    clearTimeout(this.timer)
    clearTimeout(this.flashTimer)
    cancelAnimationFrame(this.frame)
    this.viewer.setDocument(null as never)
    // Terminating PDF.js during its initial handshake throws inside the worker.
    // The abort signal above already prevents a late load from touching the UI.
    const release = async () => {
      try {
        await this.task.destroy()
      } finally {
        if (--workerUsers === 0) {
          sharedWorker?.destroy()
          sharedWorker = undefined
        }
      }
    }
    void this.task.promise.then(release, release)
  }
  page(n: number) {
    return this.viewer.getPageView(n - 1)
  }
  position(): Position | undefined {
    if (this.suspended || !this.initialized || !this.panel.clientWidth) return
    const page = this.viewer.currentPageNumber,
      v = this.page(page)
    const a = this.panel.getBoundingClientRect(),
      b = v.div.getBoundingClientRect()
    const [x, y] = pdfPoint(
      v,
      a.left + this.panel.clientWidth / 2 - b.left,
      a.top + this.panel.clientHeight * 0.32 - b.top,
    )
    return { page, x, y, scale: this.viewer.currentScaleValue, rotation: this.viewer.pagesRotation }
  }
  private capture() {
    if (
      !this.initialized ||
      !this.panel.clientWidth ||
      this.oldWidth !== this.panel.clientWidth ||
      this.oldHeight !== this.panel.clientHeight
    )
      return
    const point = this.position()
    if (!point) return
    this.saved = point
    clearTimeout(this.timer)
    this.timer = window.setTimeout(() => this.events.save(point), 100)
  }
  private restore(point: Position, rescale = true) {
    const v = this.page(point.page)
    if (!v) return
    if (this.viewer.pagesRotation !== point.rotation) this.viewer.pagesRotation = point.rotation
    if (rescale) this.viewer.currentScaleValue = point.scale
    const [x, y] = v.viewport.convertToViewportPoint(point.x, point.y)
    const a = this.panel.getBoundingClientRect(),
      b = v.div.getBoundingClientRect()
    this.panel.scrollBy(
      b.left - a.left + (x * b.width) / v.viewport.width - this.panel.clientWidth / 2,
      b.top - a.top + (y * b.height) / v.viewport.height - this.panel.clientHeight * 0.32,
    )
    this.viewer.update()
    this.draw()
  }
  zoom(scale: string, rotate = false) {
    const pos = this.position()
    if (!pos) return
    this.restore({ ...pos, scale, rotation: (pos.rotation + (rotate ? 90 : 0)) % 360 })
    if (scale === "page-fit" && !rotate) this.goPage(pos.page, false)
  }
  push() {
    const point = this.position()
    if (point) {
      this.history.push(point)
      this.events.back(point.page)
    }
  }
  back() {
    if (!this.initialized) return
    const point = this.history.pop()
    if (point) this.restore(point)
    this.events.back(this.history.at(-1)?.page || 0)
    this.destination = undefined
    this.draw()
  }
  goPage(p: number, remember = true) {
    const v = this.page(p)
    if (!v) return
    if (remember) this.push()
    const b = v.div.getBoundingClientRect()
    this.panel.scrollBy(
      b.left - this.panel.getBoundingClientRect().left + (b.width - this.panel.clientWidth) / 2,
      b.top - this.panel.getBoundingClientRect().top - 16,
    )
    this.viewer.update()
  }
  go(o: Origin) {
    if (!o.p) return
    // The chat is available immediately when revisiting a tab, before PDF.js is ready.
    if (!this.initialized) {
      this.pendingJump = o
      return
    }
    const b = o.boxes[0]
    if (!b) {
      this.goPage(o.p)
      return
    }
    this.push()
    const v = this.page(b.p),
      area = cssBox(v, b)
    const r = v.div.getBoundingClientRect(),
      a = this.panel.getBoundingClientRect()
    this.panel.scrollBy(
      r.left - a.left + area.x + area.width / 2 - this.panel.clientWidth / 2,
      r.top - a.top + area.y - this.panel.clientHeight * 0.26,
    )
    this.destination = o
    clearTimeout(this.flashTimer)
    this.flashTimer = window.setTimeout(() => {
      this.destination = undefined
      this.draw()
    }, 2300)
    this.viewer.update()
    this.draw()
  }
  search(query: string, again = false, prev = false) {
    if (!query) {
      this.bus.dispatch("findbarclose", { source: this })
      this.events.results(0, 0)
      return
    }
    this.bus.dispatch("find", {
      source: this,
      type: again ? "again" : "",
      query,
      caseSensitive: false,
      entireWord: false,
      highlightAll: true,
      findPrevious: prev,
      matchDiacritics: false,
    })
  }
  textSelection(): Origin | undefined {
    const s = getSelection()
    if (
      !s?.rangeCount ||
      s.isCollapsed ||
      !this.panel.contains(s.anchorNode) ||
      !this.panel.contains(s.focusNode)
    )
      return
    const text = s.toString().trim()
    if (!text) return
    const boxes: Box[] = []
    const range = s.getRangeAt(0)
    // Intersect each text run separately so a multi-line selection never includes
    // the bounding rectangle of an entire PDF.js layer.
    for (const span of this.panel.querySelectorAll(".textLayer span:not(.markedContent)")) {
      if (!range.intersectsNode(span) || !span.firstChild || !span.textContent?.trim()) continue
      const v = this.page(Number(span.closest<HTMLElement>(".page")?.dataset.pageNumber))
      if (!v) continue
      const r = new Range()
      r.selectNodeContents(span)
      if (span.contains(range.startContainer)) r.setStart(range.startContainer, range.startOffset)
      if (span.contains(range.endContainer)) r.setEnd(range.endContainer, range.endOffset)
      for (const rect of r.getClientRects()) {
        if (rect.width < 0.3 || rect.height < 0.3) continue
        const b = pdfBox(v, rect)
        if (b.box[2] > b.box[0] && b.box[3] > b.box[1]) boxes.push(b)
      }
    }
    if (boxes.length) return { type: "text", p: boxes[0].p, text, boxes }
  }
  region(p: number, start: number[], x: number, y: number): Origin {
    const v = this.page(p),
      r = v.div.getBoundingClientRect()
    const a = r.left + start[0],
      b = r.top + start[1]
    const box = pdfBox(v, new DOMRect(Math.min(a, x), Math.min(b, y), Math.abs(x - a), Math.abs(y - b)))
    return { type: "rect", p, boxes: [box] }
  }
  select(o?: Origin) {
    if (this.selection === o) return
    this.selection = o
    this.draw()
  }
  setMarks(threads: Thread[], active: string, draft?: Origin) {
    this.marks = threads
    this.active = active
    this.draft = draft
    this.draw()
  }
  private queueDraw() {
    if (this.suspended || this.frame) return
    this.frame = requestAnimationFrame(() => {
      this.frame = 0
      this.draw()
    })
  }
  private draw() {
    if (this.suspended || !this.initialized) return
    const panel = this.panel,
      r = panel.getBoundingClientRect(),
      elements = document.createDocumentFragment()
    const occupied = new Map<number, number[]>()
    const show = (o: Origin, style: string, t?: Thread) => {
      if (!o.p) return
      let pinned = false
      const boxes = o.boxes.length ? o.boxes : [{ p: o.p, box: [] }]
      for (const b of boxes) {
        const v = this.page(b.p)
        if (!v) continue
        const page = v.div.getBoundingClientRect()
        if (page.bottom < r.top - 50 || page.top > r.bottom + 50) continue
        const local = b.box.length ? cssBox(v, b) : new DOMRect(0, 20, 1, 1)
        const left = page.left - r.left + panel.scrollLeft,
          top = page.top - r.top + panel.scrollTop
        if (b.box.length) {
          const el = document.createElement("div")
          el.className = "hit " + style + (o.type === "rect" ? " rect" : "")
          el.style.cssText =
            "left:" +
            (left + local.x) +
            "px;top:" +
            (top + local.y) +
            "px;width:" +
            local.width +
            "px;height:" +
            local.height +
            "px"
          elements.append(el)
        }
        if (t && !pinned) {
          const pin = document.createElement("button")
          pin.className = "pin " + style
          pin.title = "会話を開く　" + t.title
          pin.setAttribute("aria-label", pin.title)
          pin.innerHTML =
            '<svg class="ico" viewBox="0 0 24 24"><path d="M6 4H18Q21 4 21 7V15Q21 18 18 18H9L3 21V7Q3 4 6 4ZM8 9H16M8 13H13"/></svg>'
          const used = occupied.get(b.p) || []
          let y = top + local.y + Math.min(20, local.height / 2)
          while (used.some((n) => Math.abs(n - y) < 29)) y += 30
          used.push(y)
          occupied.set(b.p, used)
          pin.style.left = Math.max(15, left + Math.min(24, local.x - 17)) + "px"
          pin.style.top = y + "px"
          pin.onclick = () => this.events.open(t)
          elements.append(pin)
          pinned = true
        }
      }
    }
    for (const t of this.marks) show(t.origin, t.id === this.active ? "active" : "", t)
    if (this.draft) show(this.draft, "pending")
    if (this.selection?.type === "rect") show(this.selection, "pending")
    if (this.destination) show(this.destination, "destination")
    this.layer.replaceChildren(elements)
  }
}
