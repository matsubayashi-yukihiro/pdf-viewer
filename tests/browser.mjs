import { launchChromium } from "../scripts/chromium.mjs"
import { strict as assert } from "node:assert"
import { execFileSync, spawn } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:net"
import { createServer as createHttpServer } from "node:http"
import { once } from "node:events"

// A separate library and origin, including during the server restart check.
const folder = mkdtempSync(join(tmpdir(), "folio-browser-"))
console.log(folder)
const codexStub = join(folder, "codex")
const codexLog = join(folder, "codex.jsonl")
copyFileSync("tests/codex_stub.py", codexStub)
chmodSync(codexStub, 0o700)
const python = process.env.PYTHON || ".venv/bin/python"
execFileSync(python, ["tests/fixtures.py", folder])
const socket = createServer().listen(0, "127.0.0.1")
await once(socket, "listening")
const port = socket.address().port
socket.close()
const url = "http://127.0.0.1:" + port
const requests = []
const libraryRequests = []
const mathExcerpt = "先ほど導出した $ P $ と $\\rho_b$ の関係は\n\n$$\n\\rho_b = -\\nabla\\cdot P\n$$"
let pauseNextAnswer
const simulated = createHttpServer(async (req, res) => {
  let text = ""
  for await (const part of req) text += part.toString()
  const request = JSON.parse(text)
  const system = request.messages[0].content
  const library = system.startsWith("llm-doc-viewer の文書管理")
  if (library) libraryRequests.push(request)
  else requests.push(request)
  if (library && !pauseNextAnswer) {
    const content = system.includes("英単語") ? "organize" :
      system.includes("groups") ?
      JSON.stringify({groups:[{path:"解析",files:Array.from({length:10},(_,i)=>i+1)}]}) :
      system.includes("教科書") ? "# Mechanics\n\nWorked example" : "51件を比較しました。\n\n" + mathExcerpt
    res.writeHead(200, { "Content-Type": "application/json" })
    res.end(JSON.stringify({choices:[{message:{content}}]}))
    return
  }
  if (pauseNextAnswer) {
    const paused = pauseNextAnswer
    pauseNextAnswer = undefined
    res.writeHead(200, { "Content-Type": "text/event-stream" })
    const chunk = (delta) => "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n"
    res.write(chunk({ reasoning_content: "ignore" }))
    res.write(chunk({ content: "最初の" }) + chunk({ content: "段落です。" }))
    const interrupted = await new Promise((resume) => {
      paused({
        finish: () => resume(false),
        interrupt: () => resume(true),
        append: (content) => res.write(chunk({ content })),
      })
      setTimeout(resume, 20000).unref()
    })
    if (interrupted) return res.end()
    res.end(chunk({ content: "\n\n次の段落です。 [p.1]" }) + "data: [DONE]\n\n")
    return
  }
  let content =
    "式 $v(t)=v_0+at$ [p.1]\n\n" +
    "$$\nx(t)=x(0)+\\int_0^t v(\\tau)\\,d\\tau=x(0)+v_0t+\\frac{1}{2}at^2\n$$\n\n" +
    "~~~python\nv = v0 + a*t\n~~~"
  if (requests.length === 1) {
    content += `

~~~svg
<svg viewBox="0 0 360 96">
  <title>加速度と速度</title>
  <defs><marker id="tip" markerWidth="6" markerHeight="6" refX="5" refY="3" orient="auto">
    <path d="M0 0 L6 3 L0 6 Z" fill="#156179"/>
  </marker></defs>
  <path d="M134 48 H211" stroke="#156179" stroke-width="3" marker-end="url(#tip)"/>
  <text x="24" y="54">加速度 [p.1]</text><text x="245" y="54">速度の変化</text>
</svg>
~~~

![原文の式](#folio-image-1)

![範囲外](#folio-image-99)
![外部](https://example.invalid/image.png)
![任意のパス](/api/library)

~~~svg
<svg viewBox="0 0 20 20" onload="window.folioUnexpectedScript = true"><rect/></svg>
~~~

~~~svg
<svg viewBox="0 0 20 20"><image href="https://example.invalid/bad.png"/></svg>
~~~

~~~svg
<svg viewBox="0 0 20 20"><text>未完
~~~
`
  }
  res.writeHead(200, { "Content-Type": "application/json" })
  res.end(JSON.stringify({ choices: [{ message: { content } }] }))
}).listen(0, "127.0.0.1")
await once(simulated, "listening")
const endpoint = "http://127.0.0.1:" + simulated.address().port + "/v1"
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
let server
async function serve(codex = false, manager = false) {
  server = spawn(
    python,
    ["-m", "uvicorn", "folio.app:app", "--port", String(port), "--log-level", "warning"],
    {
      env: {
        ...process.env,
        FOLIO_HOME: join(folder, manager ? "library-data" : codex ? "codex-data" : "data"),
        FOLIO_PROVIDER: codex ? "codex" : "http",
        FOLIO_CODEX_BIN: codexStub,
        STUB_LOG: codexLog,
        STUB_MODE: codex ? "browser" : "",
        FOLIO_BASE_URL: endpoint,
        FOLIO_MODEL: codex ? "" : "fixture",
        FOLIO_EFFORT: "",
        FOLIO_VISION: "1",
        FOLIO_API_KEY: "",
      },
      stdio: "inherit",
    },
  )
  for (let i = 0; i < 400; i++) {
    if (server.exitCode !== null || server.signalCode) throw Error("Server exited before startup")
    if (
      await fetch(url + "/api/library")
        .then((x) => x.ok)
        .catch(() => false)
    )
      return
    await sleep(150)
  }
  throw Error("No server")
}
async function stop() {
  if (server && server.exitCode === null) {
    server.kill()
    await once(server, "exit")
  }
}
let browser
let p
const errors = []
const select = (s) => p.locator(s).first()
const click = async (s) => select(s).click()
const count = async (s) => p.locator(s).count()
const shot = async (name) => p.screenshot({ path: join(folder, name + ".png") })
const wait = async (s) => select(s).waitFor({ state: "visible" })
const byText = async (label) => p.getByText(label, { exact: true }).first().click()
const docId = () => p.evaluate(() => localStorage.getItem("folio-last"))
const data = async () => fetch(url + "/api/docs/" + (await docId())).then((r) => r.json())
const pdfPage = (n) => '.page[data-page-number="' + n + '"]'
async function rendered(n) {
  await wait(pdfPage(n) + " canvas")
  await p.waitForFunction(
    (p) => document.querySelector('.page[data-page-number="' + p + '"]')?.dataset.loaded === "true",
    n,
  )
  await sleep(200)
}
async function upload(name) {
  await p.locator('input[type="file"]').setInputFiles(join(folder, name))
  await p.waitForFunction((n) => document.querySelector(".docname")?.innerText.includes(n), name)
  await rendered(1)
}
async function goto(n) {
  await click('.mini[aria-label="' + n + 'ページ"]')
  await rendered(n)
  await p.waitForFunction((n) => document.querySelector("#page").value === String(n), n)
}
const chatOrigin = 'select[aria-label="会話の起点"]'
async function newPageChat(n) {
  await click("#newChat")
  await wait("#question:focus")
  assert.equal(await count("dialog, .answer, .reading-target, .chat-error"), 0)
  assert.equal(await p.inputValue("#question"), "")
  assert.equal(await p.innerText(chatOrigin + " option:checked"), "このページ（p." + n + "）")
  assert.equal(await p.inputValue("#scope"), "search")
}
async function drag(x, y, u, v) {
  await p.mouse.move(x, y)
  await p.mouse.down()
  await p.mouse.move(u, v, { steps: 14 })
  await p.mouse.up()
  await sleep(130)
}
async function rect(n, x, y, u, v, action = ".primary") {
  await click("#rect")
  const b = await select(pdfPage(n)).boundingBox()
  await drag(b.x + x * b.width, b.y + y * b.height, b.x + u * b.width, b.y + v * b.height)
  await wait("#selectBar")
  await click("#selectBar " + action)
  await wait(".crop-wrap img")
  await p.waitForFunction(() => document.querySelector(".crop-wrap img")?.naturalWidth > 0)
}
async function answerTarget(doc, q) {
  // Inspect the same committed conversation the UI fetches on completion.
  const response = await p.waitForResponse(url + "/api/docs/" + doc)
  assert.equal(response.status(), 200)
  const { threads } = await response.json()
  const [user, answer] = threads[0].messages.slice(-2)
  assert.equal(user.text, q)
  assert.equal(answer.parent, user.id)
  return { thread: answer.thread, tab: answer.tab, answer: answer.id }
}
async function send(q) {
  await p.fill("#question", q)
  const result = answerTarget(await docId(), q)
  await click("#send")
  const a = await result
  await wait("#msg-" + a.answer)
  await sleep(100)
  assert.equal(await count(".suggestions"), 0)
  return a
}
async function branch(n = 0) {
  const start = await count("#branchTabs [role=tab]")
  await p.locator(".answer .fork").nth(n).click()
  await p.waitForFunction(
    (n) => document.querySelectorAll('#branchTabs [role="tab"]').length === n,
    start + 1,
  )
  await sleep(100)
  assert.equal(await count(".suggestions"), 0)
}
const tab = async (n) => {
  await p.locator("#branchTabs [role=tab]").nth(n).click()
  await sleep(130)
}
async function quoteInChat(selector, phrase, field = "#question") {
  const node = select(selector)
  await node.scrollIntoViewIfNeeded()
  const { x, y } = await node.evaluate((el, phrase) => {
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    const range = document.createRange()
    while (walker.nextNode()) {
      const text = walker.currentNode
      const index = text.data.indexOf(phrase)
      if (index === -1) continue
      range.setStart(text, index)
      range.setEnd(text, index + phrase.length)
      window.getSelection().removeAllRanges()
      window.getSelection().addRange(range)
      const rect = range.getClientRects()[0]
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
    }
    throw Error("Missing quote: " + phrase)
  }, phrase)
  return branchAt(x, y, field, phrase)
}
async function branchAt(x, y, field, phrase) {
  const tabs = "#branchTabs [role=tab]"
  const start = await count(tabs)
  await p.mouse.click(x, y, { button: "right" })
  await p.locator(tabs).nth(start).waitFor()
  await wait(field + ":focus")
  const quote = phrase + "\n\n"
  assert.equal(await p.inputValue(field), quote)
  assert.deepEqual(await select(field).evaluate((el) => [el.selectionStart, el.selectionEnd]),
    [quote.length, quote.length])
  assert.equal(await count("dialog,.pending-answer"), 0)
  return quote
}
async function checkMathQuote(body, field, expected, includeProse) {
  const glyph = body.locator(".katex-html .mord.mathnormal").first()
  const target = includeProse ? body.locator(".katex-display .katex-html .mrel").first() : glyph
  await target.scrollIntoViewIfNeeded()
  const { x, y } = await target.evaluate((el, includeProse) => {
    const range = document.createRange()
    range.selectNodeContents(el)
    if (includeProse) range.setStart(el.closest(".body").querySelectorAll("p")[1].firstChild, 0)
    const selection = getSelection()
    selection.removeAllRanges()
    selection.addRange(range)
    document.addEventListener("copy", (event) => {
      window.texCopy = event.clipboardData.getData("text/plain")
      event.preventDefault()
    }, { once: true })
    const rect = el.getBoundingClientRect()
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 }
  }, includeProse)
  await p.keyboard.press("Control+c")
  assert.equal(await p.evaluate(() => window.texCopy), expected)
  await branchAt(x, y, field, expected)
  await click('.branch-bar [title="取り消す"]')
  await p.locator("#branchTabs .unsent").waitFor({ state: "detached" })
}
const position = async () => p.evaluate(() => document.getElementById("viewer").scrollTop)
const pause = () => sleep(410)
const themeChoice = (name) => p.getByRole("radio", { name, exact: true })
const themedPages = () => p.getByRole("checkbox", { name: "文書ページにもテーマを適用" })
const style = (selector, key) => select(selector).evaluate((el, prop) => getComputedStyle(el)[prop], key)
async function checkWelcomeTheme() {
  const viewport = p.viewportSize()
  await p.setViewportSize({ width: 320, height: 650 })
  await p.emulateMedia({ colorScheme: "dark" })
  await click("#settings")
  await click("#theme")
  assert(await select("dialog").evaluate((el) => el.scrollWidth <= el.clientWidth))
  assert(await themeChoice("ライト").isChecked())
  assert(await themeChoice("オレンジ").isChecked())
  assert(!(await themedPages().isChecked()))
  const light = await style(".catalog", "backgroundColor")
  await themeChoice("システム").check()
  const dark = await style(".catalog", "backgroundColor")
  assert.notEqual(dark, light)
  assert.equal(await style("dialog", "backgroundColor"), dark)
  await p.emulateMedia({ colorScheme: "light" })
  await p.waitForFunction(() => getComputedStyle(document.documentElement).colorScheme === "light")
  assert.equal(await style(".catalog", "backgroundColor"), light)
  await themeChoice("ダーク").check()
  const orange = await style(".catalog-actions .primary", "backgroundColor")
  await themeChoice("ブルー").check()
  const blue = await style(".catalog-actions .primary", "backgroundColor")
  assert.notEqual(orange, blue)
  // Keep the pointer off the file button when the picker disappears on reload.
  await p.mouse.move(0, 0)
  await shot("theme-small")
  await p.reload()
  await wait(".catalog")
  assert.equal(await style(".catalog", "backgroundColor"), dark)
  assert.equal(await style(".catalog-actions .primary", "backgroundColor"), blue)
  await p.setViewportSize(viewport)
}
async function checkReaderTheme() {
  const scroll = await position()
  const page = pdfPage(3) + " .canvasWrapper"
  const canvas = await select(page + " canvas").elementHandle()
  await p.fill("#question", "配色を変えても残す下書き")
  await click("#settings")
  await click("#theme")
  assert(await themeChoice("ダーク").isChecked())
  assert(await themeChoice("ブルー").isChecked())
  assert.equal(await style(".chat", "backgroundColor"), await style("dialog", "backgroundColor"))
  assert.equal(await style(page, "filter"), "none")
  await themedPages().check()
  assert.match(await style(page, "filter"), /invert/)
  assert.match(await style(".thumb img", "filter"), /invert/)
  assert.equal(await style(".crop-wrap img", "filter"), "none")
  await p.keyboard.press("Escape")
  await wait("#settings:focus")
  await shot("theme-dark")
  await click("#settings")
  await click("#theme")
  await themeChoice("ダーク").press("ArrowRight")
  assert(await themeChoice("セピア").isChecked())
  assert.match(await style(page, "filter"), /sepia/)
  await themeChoice("ティール").check()
  await shot("theme-picker")
  await themedPages().uncheck()
  assert.equal(await style(page, "filter"), "none")
  await themeChoice("ライト").check()
  await themeChoice("オレンジ").check()
  await p.keyboard.press("Escape")
  assert(await canvas.evaluate((el) => el.isConnected))
  assert.equal(await position(), scroll)
  assert.equal(await p.inputValue("#question"), "配色を変えても残す下書き")
  await p.fill("#question", "")
  console.log("themes: welcome, system changes, persistence, page colors and reading state")
}
async function checkScrollbar() {
  const splitter = await select("#splitter").boundingBox()
  const y = splitter.y + splitter.height / 2
  // Line up the thumb with the resize grip, then grab the thumb near its right edge.
  const { right, gutter } = await select("#viewer").evaluate((el, y) => {
    const { top, right } = el.getBoundingClientRect()
    el.scrollTop = ((el.scrollHeight - el.clientHeight) * (y - top)) / el.clientHeight
    return { right, gutter: el.offsetWidth - el.clientWidth }
  }, y)
  assert(gutter >= 14, "document scrollbar is too narrow")
  assert(splitter.x >= right, "resize target overlaps the document scrollbar")
  await pause()
  const start = await position()
  await drag(right - 3, y, right - 3, y + 90)
  assert((await position()) > start + splitter.height, "thumb drag should scroll multiple pages")
  assert.equal((await select("#splitter").boundingBox()).x, splitter.x)
}
async function checkAnchor(n, box) {
  const [ratios] = await anchorBounds(n, ".hit.rect.active")
  ratios.forEach((v, i) => assert.ok(Math.abs(v - box[i]) < 0.012, "drift: " + ratios + " vs " + box))
}
const textAnchors = (n) => anchorBounds(n, ".hit.active:not(.rect)")
async function anchorBounds(n, selector) {
  // Scrolling or resizing replaces the marks. Measure them and the page in the same frame.
  await wait(selector)
  return select(pdfPage(n)).evaluate((page, query) => {
    const p = page.getBoundingClientRect()
    return Array.from(document.querySelectorAll(query), (el) => {
      const b = el.getBoundingClientRect()
      return [(b.x - p.x) / p.width, (b.y - p.y) / p.height, b.width / p.width, b.height / p.height]
    })
  }, selector)
}
async function checkMarkup() {
  await click("#open")
  const accept = await p.locator('input[type="file"]').getAttribute("accept")
  for (const ext of [".pdf", ".html", ".htm", ".md", ".markdown"])
    assert(accept.split(",").includes(ext))
  const chooser = p.waitForEvent("filechooser")
  await byText("ファイルを選ぶ")
  await (await chooser).setFiles({
    name: "実験ノート.md",
    mimeType: "text/markdown",
    buffer: Buffer.from(
      "# 実験ノート\n\n測定値を整理し、次の試験条件を決めます。\n\n**Calibration**\n\n" +
        "| 試料 | 速度 |\n| --- | ---: |\n| A | 42 |\n| B | 38 |\n\n" +
        "| 荷重の経路 | ちょうど触れる頂点高さ | 圧縮が生じる側 |\n| --- | --- | --- |\n" +
        "| 粒なしで直接触れる | $z=g$ | $x>0$ |\n| 頂点とウェハの間に一粒ある | $z=g-H$ | $x>-H$ |\n\n" +
        "$$\np(g) = \\int_0^\\infty \\rho(z) P(z-g)\\,dz\n$$\n\n" +
        "## 計算\n\n~~~python\ndifference = 42 - 38\n~~~\n\n> 速度の単位は mm/s です。",
    ),
  })
  await wait('.docname:has-text("実験ノート.md")')
  await rendered(1)
  assert.equal(await p.innerText(".docname .badge"), "Markdown")
  const md = await docId()
  const word = select('.textLayer span:not(.markedContent):has-text("Calibration")')
  await word.waitFor()
  const note = (await select(pdfPage(1) + " .textLayer").textContent()).replace(/\s/g, "")
  assert(!note.includes("$") && !note.includes("\\int"))
  assert(note.includes("z=g−H") && note.includes("x>−H"))
  await shot("markdown-math")
  const b = await word.boundingBox()
  await drag(b.x + 1, b.y + b.height / 2, b.x + b.width - 1, b.y + b.height / 2)
  await click("#selectBar .primary")
  assert.match(await p.innerText(".preview-card blockquote"), /Calibration/)
  await p.selectOption("#scope", "selection")
  const result = await send("該当箇所を示してください")
  await click(".inline-cite")
  await wait(".hit.destination")
  await shot("markdown")
  await p.evaluate(() => {
    const files = new DataTransfer()
    const html =
      '<h1>観測レポート</h1><p>測定結果を記録しました。</p><a href="#result">詳細へ</a>' +
      '<script>window.folioUnexpectedScript = true</script><img alt="別ファイル" src="https://example.invalid/test.png">' +
      '<h2 id="result" style="page-break-before: always">詳細</h2><p>Measured pressure</p>' +
      '<svg width="320" height="105"><rect width="260" height="38" fill="#dc623c"/>' +
      '<rect y="54" width="155" height="38" fill="#285d91"/></svg>' +
      '<math display="block"><mi>p</mi><mo>=</mo><mfrac><mi>F</mi><mi>A</mi></mfrac></math>'
    files.items.add(new File([html], "観測.html", { type: "text/html" }))
    files.items.add(new File(["# 付録"], "付録.markdown", { type: "text/markdown" }))
    document.querySelector("#documentTabs [role=tab]").dispatchEvent(
      new DragEvent("drop", { dataTransfer: files, bubbles: true, cancelable: true }),
    )
  })
  await wait('.docname:has-text("観測.html")')
  await wait('#documentTabs [role="tab"]:has-text("付録.markdown")')
  await rendered(1)
  assert.equal(await p.innerText(".docname .badge"), "HTML")
  assert.equal(await p.evaluate(() => window.folioUnexpectedScript), undefined)
  await click(".annotationLayer a")
  await rendered(2)
  const text = await select(pdfPage(2) + " .textLayer").textContent()
  assert(text.replace(/\s/g, "").includes("𝑝=𝐹𝐴"))
  await click("#search")
  await p.fill("#searchBox input", "pressure")
  await p.waitForFunction(() => document.querySelector("#searchBox span").innerText === "1 / 1")
  await p.keyboard.press("Escape")
  await rect(2, 0.07, 0.15, 0.60, 0.29)
  await send("図の内容を確認してください")
  await shot("html")
  await click("#open")
  await wait('dialog button:has-text("付録.markdown")')
  await click('.library-file:has-text("付録.markdown") .icon')
  assert(await p.isDisabled(".rename-ai button"))
  await p.fill("#filename", "実験の付録")
  const download = p.waitForEvent("download")
  await byText("変更してダウンロード")
  const attachment = await download
  assert.equal(attachment.suggestedFilename(), "実験の付録.markdown")
  assert.equal(readFileSync(await attachment.path(), "utf8"), "# 付録")
  await wait('#documentTabs [role=tab]:has-text("実験の付録.markdown")')
  assert.equal(await p.innerText(".docname .badge"), "HTML")
  await shot("library-renamed")
  await click('dialog button:has-text("実験ノート.md")')
  await rendered(1)
  assert.equal(await docId(), md)
  await wait("#msg-" + result.answer)
  await wait(".pin")
  console.log("Markdown and HTML: picker, drop, selection, chat, link, search, crop and resume")
}
async function startDelayedAnswer(button = "#send") {
  const paused = new Promise((resolve) => {
    pauseNextAnswer = resolve
  })
  await click(button)
  const resume = await Promise.race([paused, sleep(6500)])
  assert(resume, "question did not reach the simulated model")
  return resume
}
// Chromium may keep the transport open. Check the server acknowledged the
// cancellation before allowing the simulated model to return a late answer.
async function waitForAnswerAbort() {
  const response = await p.waitForResponse("**/streams/*/cancel")
  assert.deepEqual(await response.json(), { cancelled: true })
}
async function checkDocumentTabs() {
  const tabs = "#documentTabs [role=tab]"
  const slides = tabs + ':has-text("slides.pdf")'
  const rotated = tabs + ':has-text("rotated.pdf")'
  while ((await count(tabs)) > 1) await click(".document-tab:not(:has(.docname)) .close-document")
  await click(".close-document")
  await wait(".catalog")
  await p.reload()
  await wait(".catalog")
  await p
    .locator('input[type="file"]')
    .setInputFiles(["slides.pdf", "rotated.pdf", "slides.pdf"].map((name) => join(folder, name)))
  await wait(rotated)
  await rendered(1)
  assert.equal(await count(tabs), 2)
  assert.equal(await select(slides).getAttribute("aria-selected"), "true")
  const first = await docId()
  await click("#bigger")
  await click("#close")
  await newPageChat(1)
  await p.fill("#question", "スライドの下書き")
  await goto(2)
  assert.equal(await p.innerText(chatOrigin + " option:checked"), "このページ（p.2）")
  assert.equal(await p.inputValue("#question"), "スライドの下書き")
  const top = await position()
  const zoom = await p.innerText("#zoom option:checked")
  await p.selectOption("#scope", "page")
  await click(rotated)
  await rendered(1)
  assert.equal(await p.inputValue("#question"), "")
  assert.equal(await count(".answer"), 0)
  await p.fill("#question", "図の下書き")
  await p.press(rotated, "ArrowLeft")
  await rendered(2)
  assert.equal(await p.inputValue("#question"), "スライドの下書き")
  assert.equal(await p.inputValue("#scope"), "page")
  assert.equal(await p.inputValue("#page"), "2")
  assert.equal(await p.innerText("#zoom option:checked"), zoom)
  assert(Math.abs((await position()) - top) < 3)
  await wait("#back")
  const reader = await p.locator("#viewer").elementHandle()
  const labelOrder = () => p.locator(tabs + " .ellipsis").allTextContents()
  await select(rotated).dragTo(select(slides))
  assert.deepEqual(await labelOrder(), ["rotated.pdf", "slides.pdf"])
  assert.equal(await docId(), first)
  assert.equal(await p.inputValue("#question"), "スライドの下書き")
  await select(slides).dragTo(select("#open"))
  assert.deepEqual(await labelOrder(), ["rotated.pdf", "slides.pdf"])
  assert.equal(await count(".drop"), 0)
  await p.press(slides, "Shift+ArrowLeft")
  assert.deepEqual(await labelOrder(), ["slides.pdf", "rotated.pdf"])
  assert.equal(await count(slides + ":focus"), 1)
  assert(await reader.evaluate((el) => el === document.querySelector("#viewer")))
  assert(Math.abs((await position()) - top) < 3)

  // Block only the first model call. The second document must remain usable
  // even while the real /ask handler for the first is waiting for a reply.
  const originalThreads = (await data()).threads
  const started = await startDelayedAnswer()
  await wait(slides + " .sending")
  await wait('.pending-answer .body:has-text("最初の段落です。")')
  assert.equal(requests.at(-1).stream, true)
  assert.equal(await p.innerText(".pending-answer .body"), "最初の段落です。")
  assert.deepEqual((await data()).threads, originalThreads)
  await shot("streaming")
  await click(rotated)
  await wait("#question:enabled")
  assert.equal(await count(".pending-answer"), 0)
  assert.equal(await p.inputValue("#question"), "図の下書き")
  const second = await docId()
  const another = await send("図についての質問")
  await p.fill("#question", "図の追加質問")
  await click(slides)
  await wait(".waiting")
  assert.equal(await p.innerText(".pending-answer .user-message"), "スライドの下書き")
  assert.equal(await p.innerText(".pending-answer .body"), "最初の段落です。")
  assert(await p.isDisabled("#question"))
  await wait("#stop:enabled")
  await click(".document-tab:has(.docname) .close-document")
  await wait("#msg-" + another.answer)
  await click("#open")
  await click('dialog button:has-text("slides.pdf")')
  await wait(".waiting")
  await click(rotated)
  await wait("#msg-" + another.answer)
  await p.focus("#question")
  const result = answerTarget(first, "スライドの下書き")
  started.finish()
  const answer = await result
  await wait(slides + " .answered")
  assert.equal(await docId(), second)
  assert.equal(await p.inputValue("#question"), "図の追加質問")
  assert.equal(await count("#question:focus"), 1)
  assert.equal(await count("#msg-" + answer.answer), 0)
  assert.equal(await count("#viewer"), 1)
  assert.equal(await count("#question"), 1)
  await rendered(1)
  await shot("document-tabs")
  await click(slides)
  await wait("#msg-" + answer.answer)
  assert.equal(await count(".pending-answer"), 0)
  assert.match(await p.innerText(".answer .body"), /最初の段落です。\s+次の段落です。/)
  assert.equal(await count("#msg-" + another.answer), 0)
  assert.equal(await count(".answered"), 0)
  assert.equal(await p.inputValue("#question"), "")
  assert.equal((await data()).threads[0].origin.p, 2)
  assert.equal((await data()).threads[0].messages.length, 2)

  await branch()
  await p.fill("#question", "分岐での追加質問")
  const branches = p.locator("#branchTabs [role=tab]")
  await branches.first().dragTo(branches.last())
  assert.deepEqual(await branches.allTextContents(), ["分岐 1", "メイン"])
  assert.equal(await p.inputValue("#question"), "分岐での追加質問")
  const branchAnswer = await startDelayedAnswer()
  await wait(".pending-answer .body")
  branchAnswer.append("\n\n" + "長い解説です。".repeat(130))
  await wait('.pending-answer .body:has-text("長い解説")')
  const feed = p.locator("#feed")
  assert(await feed.evaluate((el) => el.scrollTop > 0 && el.scrollHeight - el.scrollTop - el.clientHeight <= 2))
  await feed.evaluate((el) => el.scrollTop = 50)
  await sleep(100)
  branchAnswer.append("\n\n追加の説明です。")
  await wait('.pending-answer .body:has-text("追加の説明")')
  assert.equal(await feed.evaluate((el) => el.scrollTop), 50)
  await tab(1)
  assert.equal(await count(".pending-answer"), 0)
  await wait("#branchTabs .sending")
  await quoteInChat(".answer .body", "最初の段落")
  await p.keyboard.insertText("読み返す点は？")
  assert.equal(await p.inputValue("#question"), "最初の段落\n\n読み返す点は？")
  assert(await p.isDisabled("#send"))
  await click("#cancel")
  await wait('#branchTabs [aria-selected="true"]:has-text("メイン")')
  assert.equal(await count("#branchTabs [role=tab]"), 2)
  await click(rotated)
  branchAnswer.finish()
  await wait(slides + " .answered")
  await click(slides)
  await wait("button.waiting")
  assert.equal((await data()).threads[0].active, answer.tab)
  assert.equal(await count(".answer"), 1)
  // The UI switches optimistically. Wait for the server to persist the
  // selected branch before snapshotting the history for the interruption test.
  const selected = p.waitForResponse("**/docs/" + first + "/tabs/*/select")
  await click("button.waiting")
  assert((await selected).ok())
  await wait('.user-message:has-text("分岐での追加質問")')
  assert.equal(await count(".answer"), 2)

  const beforeFailure = (await data()).threads
  await p.fill("#question", "手動で止める")
  const stopped = await startDelayedAnswer()
  await wait(".pending-answer .body")
  const aborted = waitForAnswerAbort()
  await click("#stop")
  await wait(".interrupted-answer .body")
  await aborted
  stopped.finish()
  assert.equal(await p.innerText(".interrupted-answer .body"), "最初の段落です。")
  assert.equal(await p.inputValue("#question"), "手動で止める")
  await wait("#send:enabled")
  await click('[title="途中の回答を閉じる"]')
  assert.equal(await count(".interrupted-answer"), 0)
  await p.fill("#question", "中断しても残す質問")
  const interrupted = await startDelayedAnswer()
  await wait(".pending-answer .body")
  interrupted.append("最後の**断片**")
  interrupted.interrupt()
  await wait(".chat-error")
  assert.equal(await count(".pending-answer"), 0)
  assert.equal(await p.innerText(".interrupted-answer .body"), "最初の段落です。最後の断片")
  assert.equal(await count(".interrupted-answer .fork, .interrupted-answer .audit, .waiting"), 0)
  await wait('.interrupted-label:has-text("中断")')
  assert.equal(await p.inputValue("#question"), "中断しても残す質問")
  assert.deepEqual((await data()).threads, beforeFailure)
  await click('.chat-error .icon')
  await wait(".interrupted-answer strong")
  await shot("interrupted")
  console.log("streaming: incremental text, scrolling, tab isolation, interrupted answer and retry draft")

  // A slow preview belongs to the branch that requested it. Reviewing it
  // from another branch would attach the next pending answer to the wrong feed.
  const delayed = new Promise((resolve) => {
    void p.route("**/docs/" + first + "/preview", resolve, { times: 1 })
  })
  await click(".preview-send")
  const preview = await Promise.race([delayed, sleep(6500)])
  assert(preview, "branch preview request was not sent")
  await tab(1)
  assert.equal(await count(".interrupted-answer"), 0)
  await p.fill("#question", "メインの下書き")
  await preview.continue()
  await wait("#send:enabled")
  assert.equal(await count("dialog"), 0)
  assert.equal(await p.inputValue("#question"), "メインの下書き")
  await tab(0)
  assert.equal(await p.innerText(".interrupted-answer .body"), "最初の段落です。最後の断片")
  await wait("dialog #confirm")
  assert.match(await p.innerText(".plan"), /中断しても残す質問/)
  await byText("戻る")

  // A late preview or failure must not interrupt reading the other document.
  for (const fail of [false, true]) {
    const intercepted = new Promise((resolve) => {
      void p.route("**/docs/" + first + "/preview", resolve, { times: 1 })
    })
    await p.fill("#question", "残す下書き")
    await click(fail ? "#send" : ".preview-send")
    const route = await Promise.race([intercepted, sleep(6500)])
    assert(route, "preview request was not sent")
    await click(rotated)
    await wait("#msg-" + another.answer)
    if (fail) await route.fulfill({ status: 409, json: { detail: "テスト用の送信エラー" } })
    else await route.continue()
    await wait(slides + (fail ? " .error" : " .review"))
    assert.equal(await count("dialog, .chat-error"), 0)
    assert.equal(await p.inputValue("#question"), "図の追加質問")
    await click(slides)
    if (fail) {
      await wait('.chat-error:has-text("テスト用の送信エラー")')
      await click(".chat-error button")
    } else {
      await wait("dialog #confirm")
      await byText("戻る")
    }
    assert.equal(await p.inputValue("#question"), "残す下書き")
  }
  await p.reload()
  await rendered(2)
  assert.equal(await count(tabs), 2)
  assert.equal(await docId(), first)
  await wait("#msg-" + answer.answer)
  assert.deepEqual(await branches.allTextContents(), ["分岐 1", "メイン"])
  await p.press('#branchTabs [role=tab][aria-selected="true"]', "Shift+ArrowRight")
  assert.deepEqual(await branches.allTextContents(), ["メイン", "分岐 1"])
  await p.setViewportSize({ width: 390, height: 800 })
  await p.press(slides, "End")
  await wait("#msg-" + another.answer)
  await rendered(1)
  await shot("document-tabs-small")
  assert(await p.isVisible("#open"))
  await p.press(rotated, "Delete")
  await wait("#msg-" + answer.answer)
  assert.equal(await count(tabs), 1)
  await p.setViewportSize({ width: 1220, height: 870 })
  await checkTabManagement()
  console.log(
    "document tabs: multiple files, drafts, viewport, background replies, previews, errors, close and restore",
  )
}

async function checkTabManagement() {
  const tabs = p.locator("#documentTabs [role=tab]")
  const order = () => p.locator("#documentTabs .ellipsis").allTextContents()
  const tab = (name) => tabs.filter({ hasText: name })
  const menu = async (name, action) => {
    await tab(name).click({ button: "right" })
    await click('.tab-menu button:has-text("' + action + '")')
  }
  await click(".tab-count")
  await click('.pick-tab:has-text("rotated.pdf")')
  await wait('.docname:has-text("rotated.pdf")')
  await click("#open")
  await click('.library-file button:has-text("paper.pdf")')
  await wait('.docname:has-text("paper.pdf")')
  await wait("#question")
  await p.fill("#question", "並べ替え後も残す")
  await menu("rotated.pdf", "タブを固定")
  await wait(".pinned-tab")
  assert.deepEqual(await order(), ["rotated.pdf", "slides.pdf", "paper.pdf"])
  await tab("slides.pdf").dragTo(tab("paper.pdf"))
  assert.deepEqual(await order(), ["rotated.pdf", "paper.pdf", "slides.pdf"])
  await tab("rotated.pdf").press("Delete")
  await tab("paper.pdf").press("Shift+ArrowLeft")
  assert.deepEqual(await order(), ["rotated.pdf", "paper.pdf", "slides.pdf"])
  await menu("paper.pdf", "右側のタブを閉じる")
  assert.deepEqual(await order(), ["rotated.pdf", "paper.pdf"])
  await menu("rotated.pdf", "閉じたタブを開き直す")
  await wait('.docname:has-text("slides.pdf")')
  await menu("slides.pdf", "ほかのタブを閉じる")
  assert.deepEqual(await order(), ["rotated.pdf", "slides.pdf"])
  await p.keyboard.press("Control+k")
  await wait(".tab-filter input:focus")
  await shot("tab-picker")
  await p.keyboard.type("PAPER")
  assert.equal(await count(".pick-tab"), 1)
  await p.keyboard.press("Enter")
  await wait('.docname:has-text("paper.pdf")')
  assert.deepEqual(await order(), ["rotated.pdf", "paper.pdf", "slides.pdf"])
  assert.equal(await p.inputValue("#question"), "並べ替え後も残す")
  await p.reload()
  await wait('.docname:has-text("paper.pdf")')
  assert.deepEqual(await order(), ["rotated.pdf", "paper.pdf", "slides.pdf"])
  assert.equal(await count(".pinned-tab"), 1)
  await p.setViewportSize({ width: 390, height: 800 })
  await click(".tab-count")
  await shot("tab-picker-small")
  await click('[title="rotated.pdf の固定を解除"]')
  await p.fill(".tab-filter input", "slides")
  await p.keyboard.press("ArrowDown")
  await p.keyboard.press("Enter")
  await wait('.docname:has-text("slides.pdf")')
  assert.equal(await count(".pinned-tab"), 0)
  assert(
    await select(".docname").evaluate((el) => {
      const box = el.parentElement.getBoundingClientRect()
      const list = document.querySelector("#documentTabs").getBoundingClientRect()
      return box.left >= list.left - 1 && box.right <= list.right + 1
    }),
  )
  // Keep the pointer still near the left edge until the first tab comes into view.
  const list = await select("#documentTabs").boundingBox()
  const current = await select(".docname").boundingBox()
  const y = current.y + current.height / 2
  await p.mouse.move(current.x + current.width / 2, y)
  await p.mouse.down()
  await p.mouse.move(list.x + 6, y, { steps: 10 })
  await p.waitForFunction(() => document.querySelector("#documentTabs").scrollLeft === 0)
  await wait('#documentTabs > :first-child[data-drop="before"]')
  assert.equal(await count(".drop"), 0)
  await p.mouse.up()
  assert.deepEqual(await order(), ["slides.pdf", "rotated.pdf", "paper.pdf"])
  await menu("slides.pdf", "ほかのタブを閉じる")
  await p.fill("#question", "最後の下書き")
  await click(".close-document")
  await wait(".catalog")
  await click(".reopen-tab")
  await wait("#question")
  assert.equal(await p.inputValue("#question"), "最後の下書き")
  await p.setViewportSize({ width: 1220, height: 870 })
  console.log("tab management: drag, keyboard, pin, search, close groups, restore, draft and order")
}
async function checkRename() {
  const before = await data()
  const original = before.document.name
  const open = '[title="ファイル名を変更"]'
  await p.fill("#question", "下書きはそのまま")
  await click(open)
  assert.equal(await p.inputValue("#filename"), original.slice(0, -4))
  assert(await p.isDisabled(".rename-actions .primary"))
  assert.match(await p.innerText(".rename-ai"), /最大2ページ.*画像.*gpt-6.3-astra/s)
  await p.route("**/name/suggest", (route) =>
    route.fulfill({ status: 405, json: { detail: "Method Not Allowed" } }), { times: 1 })
  await byText("AIで候補を作成")
  await wait('.rename [role=alert]:has-text("再起動")')
  assert.equal(await p.inputValue("#filename"), original.slice(0, -4))
  await byText("AIで候補を作成")
  await wait(".rename-actions .primary:enabled")
  const stem = "AURA_H1_取扱説明書_AURA_2025"
  assert.equal(await p.inputValue("#filename"), stem)
  assert.equal((await data()).document.name, original)
  await shot("rename")
  await byText("キャンセル")
  assert.equal((await data()).document.name, original)
  await p.press(".docname", "F2")
  await p.fill("#filename", "不正/名前")
  await byText("変更する")
  await wait(".rename [role=alert]")
  await byText("元に戻す")
  assert.equal(await p.inputValue("#filename"), original.slice(0, -4))
  await byText("AIで候補を作成")
  await wait(".rename-actions .primary:enabled")
  assert.equal(await p.inputValue("#filename"), stem)
  const download = p.waitForEvent("download")
  await byText("変更してダウンロード")
  const file = await download
  assert.equal(file.suggestedFilename(), stem + ".pdf")
  assert.deepEqual(readFileSync(await file.path()), readFileSync("assets/manual.pdf"))
  await wait('.docname:has-text("' + stem + '.pdf")')
  assert.equal(await p.title(), stem + ".pdf — llm-doc-viewer")
  assert.equal(await p.inputValue("#question"), "下書きはそのまま")
  assert.deepEqual((await data()).threads, before.threads)
  await p.reload()
  await rendered(1)
  assert.equal(await docId(), before.document.id)
  await click("#open")
  await wait('.library-file:has-text("' + stem + '.pdf")')
  await click(".library-file .icon")
  assert.equal(await p.inputValue("#filename"), stem)
  await p.setViewportSize({ width: 390, height: 800 })
  await p.fill("#filename", "説明書 2025")
  assert(
    await select(".rename .formrow span").evaluate(
      (el) => el.clientHeight <= Math.ceil(parseFloat(getComputedStyle(el).lineHeight)),
    ),
  )
  await shot("rename-small")
  await byText("変更する")
  await wait('.library-file:has-text("説明書 2025.pdf")')
  await p.keyboard.press("Escape")
  await wait('.docname:has-text("説明書 2025.pdf")')
  assert.equal(await p.title(), "説明書 2025.pdf — llm-doc-viewer")
  // A running server can serve newly built JS while retaining its old routes.
  await p.route("**/api/library", async (route) => {
    const response = await route.fetch()
    const json = await response.json()
    for (const doc of json.docs) delete doc.extension
    await route.fulfill({ response, json })
  }, { times: 1 })
  await p.reload()
  await click(open)
  await wait('dialog [role=alert]:has-text("llm-doc-viewer: 起動・再起動")')
  assert.equal(await count("#filename"), 0)
  console.log("rename: suggestion, cancel, edit, download, draft, history, reload and library")
}
async function checkLibrary() {
  await wait(".catalog-empty")
  assert.equal(await p.title(), "文書管理 — llm-doc-viewer")
  assert.equal(await count("header.top > .document-tabs:first-child #libraryTab"), 1)
  assert.equal(await count(".top-actions > button"), 4)
  assert.equal(await count("#theme, #help, .close-document"), 0)
  await wait('#libraryTab[aria-selected="true"]')
  await click("#settings")
  await click("#help")
  await wait('dialog:has-text("llm-doc-viewer の使い方")')
  await p.keyboard.press("Escape")
  await click("#settings")
  await p.locator('dialog input[type="radio"]').nth(1).click()
  await byText("完了")
  await shot("manager-empty")
  const create = async (name) => {
    await p.getByRole("button", {name:"新規フォルダ",exact:true}).click()
    await p.fill('[aria-label="フォルダ名"]', name)
    await byText("作成")
    await wait('.catalog-heading h2:has-text("' + name + '")')
  }
  await create("文献")
  await create("理論")
  const fixture = join(folder, "収集資料")
  mkdirSync(join(fixture,"付録"),{recursive:true})
  writeFileSync(join(fixture, "付録", "追加.md"), "# 付録内容")
  writeFileSync(join(fixture, "ignored.txt"), "private")
  const chooseDirectory = p.waitForEvent("filechooser")
  await byText("フォルダを取り込む")
  await (await chooseDirectory).setFiles(fixture)
  await wait('.catalog-file:has-text("文献/理論/収集資料/付録")')
  const chooser = p.waitForEvent("filechooser")
  await byText("ファイルを追加")
  await (await chooser).setFiles(Array.from({length:52},(_,i)=>({
    name: "試験資料" + String(i).padStart(2, "0") + ".md",
    mimeType:"text/markdown",
    buffer:Buffer.from("# Test "+i+"\n\nEvidence"+String(i).padStart(2, "0"))
  })))
  await wait(".catalog-pages")
  assert.equal(await count(".catalog-file"), 50)
  assert.equal(await count("#documentTabs [role=tab]"), 0)
  await p.fill(".catalog-search input", "試験資料")
  await wait('.catalog-pages:has-text("52 件")')
  await p.selectOption('[aria-label="並び順"]', "name")
  await wait('.catalog-file:has-text("試験資料00")')
  // Changing the catalog in another window must not silently extend "select all"
  // to a new match when the user pages through the selection.
  const extra = await fetch(url + "/api/library/files?q=追加").then((r) => r.json())
  const changeProject = async (project) => {
    const response = await fetch(url + "/api/docs/" + extra.docs[0].id + "/project", {
      method: "PUT", headers: { "X-Folio": "1", "Content-Type": "application/json" },
      body: JSON.stringify({ project }),
    })
    assert(response.ok)
  }
  await click(".catalog-selection input")
  await byText("全52件を選択")
  await p.fill("#libraryQuestion", "対象を確認")
  await changeProject("試験資料")
  await byText("次へ")
  await wait('.catalog-file:has-text("追加.md")')
  assert(await select("#librarySend").isDisabled(), await select(".group-target").innerText())
  assert.equal(await count(".move-files"), 0)
  await changeProject("")
  await byText("選び直す")
  await byText("前へ")
  await wait('.catalog-pages:has-text("52 件")')
  assert.equal(await p.inputValue("#libraryQuestion"), "対象を確認")
  await p.fill("#libraryQuestion", "")
  await click(".catalog-selection input")
  await byText("全52件を選択")
  await byText("次へ")
  await wait('.catalog-file:has-text("試験資料51")')
  await click('.catalog-file:has-text("試験資料51") input')
  await wait('.group-target:has-text("51 件")')
  await byText("文書群をレビュー")
  await byText("送信内容")
  await wait('dialog:has-text("51 件")')
  await byText("戻る")
  const question = await p.inputValue("#libraryQuestion")
  const stopped = await startDelayedAnswer("#librarySend")
  await wait(".library-chat .pending-answer .body")
  const aborted = waitForAnswerAbort()
  await byText("中止")
  await wait(".library-chat .interrupted-answer .body")
  await aborted
  stopped.finish()
  assert.equal(await p.innerText(".interrupted-answer .body"), "最初の段落です。")
  assert.equal(await p.inputValue("#libraryQuestion"), question)
  assert.equal(await count(".library-start, .pending-answer"), 0)
  await click("#librarySend")
  await wait('.library-turn .body:has-text("51件を比較")')
  assert.equal(await count(".interrupted-answer"), 0)
  assert.equal(await count(".library-turn"), 1)
  const payload = libraryRequests.at(-1).messages.at(-1).content
  assert.match(payload,/Evidence00/)
  assert.match(payload,/Evidence50/)
  assert.doesNotMatch(payload,/Evidence51|付録内容/)
  await shot("manager-review")
  await p.fill("#libraryQuestion", "メインに残す質問")
  await checkMathQuote(select(".library-turn .body"), "#libraryQuestion", mathExcerpt, true)
  assert.equal(await p.inputValue("#libraryQuestion"), "メインに残す質問")
  const quote = await quoteInChat(".library-turn .body", "51件を比較", "#libraryQuestion")
  await p.keyboard.insertText("根拠は？")
  assert.equal(await p.inputValue("#libraryQuestion"), quote + "根拠は？")
  await p.selectOption('[aria-label="依頼の種類"]', "review")
  const followup = await startDelayedAnswer("#librarySend")
  await wait(".pending-answer .body")
  await tab(0)
  assert.equal(await p.inputValue("#libraryQuestion"), "メインに残す質問")
  assert.equal(await count(".pending-answer"), 0)
  const savedBranch = p.waitForResponse("**/api/library/threads/*")
  followup.finish()
  await savedBranch
  await wait("#branchTabs .answered")
  await tab(1)
  await wait('.library-turn .body:has-text("次の段落です")')
  assert.equal(await count(".library-turn"), 2)
  await quoteInChat(".library-turn .user-message", "主張と根拠", "#libraryQuestion")
  assert.equal(await count(".library-turn .body"), 0)
  await click('.library-chat .branch-bar [title="取り消す"]')
  assert.equal(await count(".library-turn .body"), 2)
  await tab(0)
  assert.equal(await count(".library-turn"), 1)
  assert.equal(await p.inputValue("#libraryQuestion"), "メインに残す質問")
  await p.fill("#libraryQuestion", "")
  console.log("library branch: quote, draft, background answer, question-only fork and cancel")
  await byText("解除")
  await click('.catalog-file:has-text("試験資料51") input')
  await click(".move-files")
  await click('.folder-targets button:has-text("未整理")')
  await byText("ここに移動")
  await wait('.catalog-pages:has-text("51 件")')
  await click('.folder-name[title="文献"]')
  await wait('.catalog-selection:has-text("52 件")')
  await p.fill(".catalog-search input", "試験資料00")
  await wait('.catalog-selection:has-text("1 件")')
  await select(".catalog-file").dragTo(select('.folder-name[title="文献"]'))
  await wait('.catalog-file small:text-is("文献")')
  await p.fill(".catalog-search input","試験資料0")
  await wait('.catalog-selection:has-text("10 件")')
  await p.fill("#libraryQuestion","分野ごとにフォルダ分けして")
  await p.press("#libraryQuestion","Enter")
  await wait(".proposal-open")
  assert.equal(await count('.folder-name[title="文献/解析"]'),0)
  await click(".proposal-open")
  await wait('.catalog-evidence:has-text("文献/解析")')
  await shot("manager-proposal")
  await byText("10 件の移動を適用")
  await click('.folder-name[title="文献/解析"]')
  await wait('.catalog-selection:has-text("10 件")')
  await click('.catalog-file:has-text("試験資料01") input')
  await p.selectOption('[aria-label="依頼の種類"]',"markdown")
  await p.fill("#libraryQuestion","この論文の教科書を作成")
  await click("#librarySend")
  await wait(".created-book")
  await wait('.catalog-file:has-text("教科書")')
  await shot("manager-book")
  const download = p.waitForEvent("download")
  await click(".created-book a")
  assert.match(readFileSync(await (await download).path(),"utf8"),/Worked example/)
  await p.fill("#libraryQuestion", "管理の下書き")
  await click(".created-book button")
  await rendered(1)
  await p.fill("#question","文書の下書き")
  await p.press(".docname","Home")
  await wait('#libraryTab[aria-selected="true"]')
  assert.equal(await p.inputValue("#libraryQuestion"),"管理の下書き")
  await p.press("#libraryTab","Delete")
  await p.press("#libraryTab","ArrowRight")
  await rendered(1)
  assert.equal(await p.inputValue("#question"),"文書の下書き")
  await click("#libraryTab")
  await click("#newChat")
  await wait(".library-start")
  await p.reload()
  await wait('#libraryTab[aria-selected="true"]')
  await click("#threads")
  await click('dialog .choice-list button:has-text("主張")')
  await wait(".created-book")
  await tab(1)
  await wait('.library-turn .body:has-text("次の段落です")')
  assert.equal(await count(".created-book, .proposal-open, .done-moving"), 0)
  await tab(0)
  await wait(".created-book")
  await p.setViewportSize({width:320,height:700})
  await click('.library-chat .panelhead .icon')
  await wait('.catalog-file')
  const libraryButton = await select("#libraryTab").boundingBox()
  const actions = await select(".top-actions").boundingBox()
  assert(libraryButton.x + libraryButton.width <= actions.x)
  assert(Math.abs(libraryButton.y - actions.y) < 2)
  await shot("manager-small")
  assert(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth))
  await click('[title="フォルダ一覧"]')
  await click('.folder-name[title="文献/解析"]')
  await click('.chat-opener')
  await wait(".created-book")
  await shot("manager-chat-small")
  await p.setViewportSize({width:1440,height:960})
  console.log("library: folder import, 50+ files, cross-page scope, chat, moves, book, pin, drafts and history")
}
async function checkDirectorySync() {
  const source = join(folder, "ローカル資料")
  const notes = join(source, "ノート")
  const note = join(notes, "作業.md")
  mkdirSync(notes, { recursive: true })
  writeFileSync(note, "# Local directory test")
  writeFileSync(join(notes, "skip.txt"), "unsupported")
  const openDialog = () => click('[aria-label="パスで取り込み・同期"].directory-button')
  const path = p.getByRole("textbox", { name: "フォルダのパス" })
  const sourceRow = '.directory-source[aria-label="' + source + '"]'
  await click('.folders button:has-text("すべての文書")')
  await openDialog()
  await path.fill("relative")
  await byText("取り込む")
  await wait('dialog [role=alert]:has-text("絶対パス")')
  await path.fill(source)
  await byText("手動同期")
  await shot("directory-path")
  await byText("同期を開始")
  await wait(sourceRow + ':has-text("追加 1件")')
  await wait(sourceRow + ' .directory-open:has-text("ローカル資料")')
  await click(sourceRow + ' .directory-open')
  await wait('.catalog-heading h2:has-text("ローカル資料")')
  await wait('.catalog-file:has-text("ローカル資料/ノート")')
  assert.equal(await count(".catalog-file"), 1)
  await p.reload()
  await openDialog()
  await wait(sourceRow)
  writeFileSync(note, "# Changed content")
  writeFileSync(join(source,"readme.md"), "# Second example")
  await click(sourceRow + ' button:has-text("今すぐ同期")')
  await wait(sourceRow + ':has-text("更新 1件")')
  await shot("directory-sync")
  await p.setViewportSize({ width: 320, height: 720 })
  await shot("directory-small")
  assert(await p.evaluate(() => {
    const dialog = document.querySelector("dialog")
    return dialog.scrollWidth <= dialog.clientWidth && document.documentElement.scrollWidth <= innerWidth
  }))
  await click(sourceRow + ' .directory-open')
  await wait('.catalog-selection:has-text("2 件")')
  await wait(".folder-sync")
  unlinkSync(join(source, "readme.md"))
  await click(".folder-sync")
  await wait('.catalog-selection:has-text("1 件")')
  await p.setViewportSize({ width: 1440, height: 960 })
  await click('.folders button:has-text("同期履歴")')
  await wait('.catalog-heading h2:has-text("同期履歴")')
  await wait('.catalog-file:has-text("作業.md")')
  assert.equal(await count(".catalog-file"), 2)
  await openDialog()
  await click(sourceRow + ' input[type=checkbox]')
  await wait(sourceRow + ' .badge:has-text("自動同期")')
  p.once("dialog", (d) => d.accept())
  await click(sourceRow + ' button:has-text("同期を解除")')
  await p.locator(sourceRow).waitFor({ state: "detached" })
  assert.equal(readFileSync(note, "utf8"), "# Changed content")
  const once = join(folder, "一度のみ")
  mkdirSync(once)
  writeFileSync(join(once, "一度だけ.md"), "# One time")
  await path.fill(once)
  await byText("取り込む")
  await wait('.directory-source:has-text("追加 1件")')
  await click(".directory-open")
  await wait('.catalog-file:has-text("一度だけ.md")')
  console.log("directories: local path, resync, history, restart-safe settings, mobile, unlink, one-time import")
}
const paneWidth = async (selector) => (await select(selector).boundingBox()).width
async function resizePane(selector, dx) {
  const grip = select(selector + " > .sidebar-grip")
  const box = await grip.boundingBox()
  const x = box.x + box.width / 2
  const y = box.y + box.height / 2
  const before = await paneWidth(selector)
  await drag(x, y, x + dx, y)
  const after = await paneWidth(selector)
  assert(Math.abs((await grip.boundingBox()).x - box.x - dx) < 1, selector)
  assert(Math.abs(Math.abs(after - before) - Math.abs(dx)) < 1, selector)
  return after
}
async function checkLibraryGestures() {
  await p.evaluate(() => localStorage.clear())
  await p.reload()
  await wait(".catalog-file")
  const folders = await paneWidth(".folders")
  const wider = await resizePane(".folders", 100)
  const chat = await resizePane(".library-chat", -54)
  await shot("manager-resized")
  await p.reload()
  await wait(".catalog-file")
  assert.equal(await paneWidth(".folders"), wider)
  assert.equal(await paneWidth(".library-chat"), chat)
  await p.setViewportSize({ width: 1150, height: 800 })
  assert((await paneWidth(".catalog")) >= 400)
  assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  await resizePane(".folders", -32)
  await p.setViewportSize({ width: 1440, height: 960 })
  const grip = select(".folders > .sidebar-grip")
  await grip.press("ArrowLeft")
  assert(Math.abs((await paneWidth(".folders")) - wider + 32 + 24) < 1)
  await grip.dblclick()
  assert.equal(await paneWidth(".folders"), folders)
  const tabs = "#documentTabs [role=tab]"
  assert.equal(await count(tabs), 0)
  await p.fill(".catalog-search input", "試験資料")
  await p.selectOption('[aria-label="並び順"]', "name")
  const row = (i) => '.catalog-file:has(.file-data span:text-is("試験資料0' + i + '.md"))'
  await click(row(0) + " input")
  for (const i of [0, 1, 0]) await select(row(i) + " .catalog-open").click({ button: "middle" })
  await wait('#libraryTab[aria-selected="true"]')
  assert.equal(await count(tabs), 2)
  assert.equal(await count("#viewer"), 0)
  assert(await p.isChecked(row(0) + " input"))
  assert.equal(await p.inputValue(".catalog-search input"), "試験資料")
  await click(row(0) + " .catalog-open")
  await rendered(1)
  const thumb = await paneWidth(".thumb img")
  const pages = await resizePane(".rail", 80)
  assert((await paneWidth(".thumb img")) > thumb + 79)
  await shot("pages-resized")
  const active = await docId()
  await click("#open")
  await p.fill("dialog .catalog-search input", "試験資料02")
  await select('dialog .library-file button:has-text("試験資料02.md")').click({ button: "middle" })
  assert.equal(await count(tabs), 3)
  assert(await p.isVisible("dialog"))
  assert.equal(await p.inputValue("dialog .catalog-search input"), "試験資料02")
  await click("dialog .dialoghead button")
  assert.equal(await docId(), active)
  await select(tabs + ':has-text("試験資料02.md")').click({ button: "middle" })
  assert.equal(await count(tabs), 2)
  await p.reload()
  await rendered(1)
  assert.equal(await paneWidth(".rail"), pages)
  console.log("gestures: sidebar resize, persistence, reset, middle-click from library and quick open")
  // Let a shorter document finish loading only after the next tab is visible.
  // A late PDF.js response must not change the page count used for search.
  const shortTab = tabs + ':has-text("試験資料01.md")'
  const slides = tabs + ':has-text("slides.pdf")'
  // Hold the first visit, since returning to a visited tab reuses the file.
  const short = (await select(shortTab).getAttribute("id")).slice("doc-".length)
  await upload("slides.pdf")
  const held = new Promise((resolve) => {
    void p.route("**/docs/" + short + "/file", resolve, { times: 1 })
  })
  await click(shortTab)
  const delayed = await Promise.race([held, sleep(6500)])
  assert(delayed)
  await click(slides)
  await rendered(1)
  await delayed.continue()
  await pause()
  await click("#search")
  await p.fill("#searchBox input", "Diagram B")
  await p.waitForFunction(() => document.querySelector("#searchBox span").innerText === "1 / 1")
  await rendered(2)
  console.log("tab switch: late shorter document does not break search")
  const canvas = await select(pdfPage(2) + " canvas").elementHandle()
  const files = []
  const record = (r) => {
    if (r.url().endsWith("/file")) files.push(r.url())
  }
  p.on("request", record)
  await click(shortTab)
  await rendered(1)
  assert.equal(await count("#searchBox"), 0)
  const firstTab = tabs + ':has-text("試験資料00.md")'
  await click(firstTab)
  await rendered(1)
  await select(slides).evaluate(async (tab, canvas) => {
    tab.click()
    await new Promise(requestAnimationFrame)
    if (!canvas.isConnected || !canvas.width || !canvas.getBoundingClientRect().height)
      throw Error("the rendered page was missing on the first frame after switching")
  }, canvas)
  assert.equal(await count("#viewer"), 1)
  assert.equal(await p.inputValue("#page"), "2")
  assert.equal(await p.inputValue("#searchBox input"), "Diagram B")
  await click("#libraryTab")
  await wait(".catalog")
  assert.equal(await count("#viewer"), 0)
  await click(slides)
  await rendered(2)
  assert.deepEqual(files, [])
  // A fourth reader releases the least recently visited tab. The first
  // document is still warm because we just revisited it.
  await upload("paper.pdf")
  await select(".rail .sidebar-grip").press("ArrowLeft")
  await click(firstTab)
  await rendered(1)
  assert.equal(await paneWidth(".rail"), pages - 24)
  assert.equal(files.length, 1)
  await click(shortTab)
  await rendered(1)
  assert.equal(files[1], url + "/api/docs/" + short + "/file")
  p.off("request", record)
  const workers = p.workers().filter((worker) => worker.url().includes("pdf.worker"))
  assert.equal(workers.length, 1)
  const closed = workers[0].waitForEvent("close")
  await select(shortTab).click({ button: "right" })
  await click('.tab-menu button:has-text("ほかのタブを閉じる")')
  await click(".close-document")
  await closed
  assert.equal(await count("#viewer"), 0)
  console.log("tab switch: first-frame reuse, search, sidebar, eviction and worker release")
}
try {
  await serve(false, true)
  browser = await launchChromium({ ignoreDefaultArgs: ["--hide-scrollbars"] })
  p = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: "ja-JP" })
  p.setDefaultTimeout(6500)
  await p.exposeFunction("unexpectedSound", (source) => errors.push("Unexpected sound: " + source))
  await p.addInitScript(() => {
    document.addEventListener("play", () => window.unexpectedSound("media"), true)
    for (const name of ["Audio", "AudioContext", "webkitAudioContext", "Notification"]) {
      if (!window[name]) continue
      window[name] = new Proxy(window[name], {
        construct(target, args) {
          window.unexpectedSound(name)
          return Reflect.construct(target, args)
        },
      })
    }
  })
  await p.route("**/*", (route) => {
    const target = route.request().url()
    if (target.startsWith(url + "/")) return route.continue()
    errors.push(target)
    return route.abort()
  })
  p.on("pageerror", (e) => {
    console.error(e)
    errors.push(e.message)
  })
  p.on("console", (m) => {
    if (m.type() === "error") console.log(m.text().slice(0, 200))
  })
  const response = await p.goto(url)
  assert.match(response.headers()["content-security-policy"], /media-src 'none'/)
  await checkLibrary()
  await checkDirectorySync()
  await checkLibraryGestures()
  await p.evaluate(() => localStorage.clear())
  await p.goto("about:blank")
  await stop()
  await serve()
  await p.goto(url)
  await shot("welcome")
  await checkWelcomeTheme()
  await byText("サンプルを開く")
  await rendered(1)
  await click('[title="ファイル名を変更"]')
  assert(await p.isDisabled(".rename-ai button"))
  await p.keyboard.press("Escape")
  assert.equal(requests.length, 0)
  await goto(3)
  await rect(3, 0.071, 0.355, 0.927, 0.558, 'button:has-text("解説")')
  assert.match(await p.inputValue("#question"), /図や原文の画像/)
  await shot("table")
  const first = await send("この二つの設定は何が違う？")
  await wait(".body table")
  await checkReaderTheme()
  await checkAnchor(3, [0.071, 0.355, 0.856, 0.203])
  await shot("answer")
  const original = await position()
  await click('.inline-cite:has-text("p.5")')
  await rendered(5)
  await click("#back")
  await pause()
  assert(Math.abs((await position()) - original) < 3)
  await select(".answer .body").click({ button: "right" })
  assert.equal(await count("#branchTabs [role=tab]"), 1)
  await p.fill("#question", "メインに残す質問")
  const quote = await quoteInChat(".answer .body strong", "低遅延")
  await shot("selection-branch")
  await p.keyboard.insertText("とは？")
  await tab(0)
  assert.equal(await p.inputValue("#question"), "メインに残す質問")
  await tab(1)
  assert.equal(await p.inputValue("#question"), quote + "とは？")
  await quoteInChat(".user-message p", "二つの設定")
  assert.equal(await count(".answer"), 0)
  await click("#cancel")
  await wait("#msg-" + first.answer)
  assert.equal(await p.inputValue("#question"), quote + "とは？")
  await click("#cancel")
  await wait('#branchTabs [aria-selected="true"]:has-text("メイン")')
  assert.equal(await p.inputValue("#question"), "メインに残す質問")
  await p.fill("#question", "")
  assert.equal((await data()).threads[0].messages.length, 2)
  console.log("selection branch: nested markup, two line breaks, caret, source draft, nested fork and cancel")
  await branch()
  await p.fill("#question", "下書き")
  await tab(0)
  assert.equal(await p.inputValue("#question"), "")
  await tab(1)
  assert.equal(await p.inputValue("#question"), "下書き")
  const power = await send("電池を長持ちさせたい場合は？")
  await tab(0)
  const quotedMode = await quoteInChat(".answer .body strong", "低遅延モード")
  const fast = await send(quotedMode + "応答速度を優先する場合は？")
  assert(!(await count("#msg-" + power.answer)))
  assert.equal(await count(".answer"), 2)
  await click('[title="前の枝"]')
  await wait("#msg-" + power.answer)
  await click('[title="次の枝"]')
  await wait("#msg-" + fast.answer)
  await shot("branches")
  const mainId = await docId()
  const main = (await data()).threads[0]
  const fastTrace = main.messages.find((m) => m.id === fast.answer).trace
  assert.equal(fastTrace.history.length, 2)
  assert(!fastTrace.history.includes(power.answer))
  console.log("manual: rect, table, citations, return, tabs, scope isolation")
  await send("二つの設定を図で比較して")
  await wait(".answer-figure img")
  await select(".answer-figure img").evaluate((img) => img.decode())
  await select(".answer-figure").scrollIntoViewIfNeeded()
  await shot("diagram")
  await click(".answer-figure")
  await wait("dialog .figure-view img")
  await shot("diagram-large")
  await click("dialog .figure-view button")
  assert(await select(".figure-view").evaluate((el) => el.scrollWidth > el.clientWidth))
  await p.keyboard.press("Escape")
  await wait(".answer-figure")
  assert.equal(await count("dialog"), 0)
  await goto(4)
  await p.locator(pdfPage(4) + " .textLayer").scrollIntoViewIfNeeded()
  const r = await select(pdfPage(4)).boundingBox()
  await p
    .locator("#viewer")
    .evaluate((el, amount) => (el.scrollTop += amount), r.y + 0.83 * r.height - 400)
  await sleep(250)
  const a = await select(pdfPage(4)).boundingBox()
  await drag(
    a.x + 0.143 * a.width,
    a.y + 0.839 * a.height,
    a.x + 0.407 * a.width,
    a.y + 0.861 * a.height,
  )
  await wait("#selectBar")
  await click("#selectBar .primary")
  await wait(".preview-card blockquote")
  assert.match(await p.innerText(".preview-card blockquote"), /充電/)
  await click('[title="他の会話や保存した知見を引用"]')
  await click('dialog .choice-list button:has-text("での連続再生は約45時間")')
  await click("dialog .primary")
  const warning = await send("この設定にも注意書きが当てはまる？")
  const textMarks = await textAnchors(4)
  assert(textMarks.length >= 2)
  assert.deepEqual((await data()).threads[0].messages.at(-1).trace.refs, [power.answer])
  await p.getByRole("button", { name: "履歴", exact: true }).click()
  const history = p.getByRole("dialog", { name: "履歴" }).locator(".choice-list button")
  // The newer conversation is on page 4, the older one on page 3.
  assert.match(await history.nth(0).innerText(), /この設定にも注意書きが当てはまる？/)
  assert.match(await history.nth(1).innerText(), /この二つの設定は何が違う？/)
  await p.keyboard.press("Escape")
  await click("button.quoted")
  await wait("#msg-" + power.answer)
  await rendered(3)
  await goto(4)
  await click('.pin[title*="注意書き"]')
  await wait("#msg-" + warning.answer)
  await goto(3)
  await click('.pin[title*="二つの設定"]')
  await wait("#msg-" + power.answer)
  await click("#bigger")
  await pause()
  await checkAnchor(3, [0.071, 0.355, 0.856, 0.203])
  await click("#rotate")
  await pause()
  await checkAnchor(3, [0.442, 0.071, 0.203, 0.856])
  await p.setViewportSize({ width: 1220, height: 870 })
  await pause()
  await checkAnchor(3, [0.442, 0.071, 0.203, 0.856])
  const splitter = await select("#splitter").boundingBox()
  const grip = splitter.x + splitter.width / 2
  await drag(grip, 452, grip - 92, 452)
  assert.equal((await select("#splitter").boundingBox()).x, splitter.x - 92)
  await click("#close")
  await pause()
  await checkAnchor(3, [0.442, 0.071, 0.203, 0.856])
  await click("#reopen")
  await pause()
  const saved = (await data()).document.view
  assert.equal(saved.position.rotation, 90)
  await shot("rotated")
  console.log("manual: native text, explicit message reference, mark, zoom, rotation, resize")
  await checkMarkup()
  const markdown = await docId()
  await click('#documentTabs [role=tab]:has-text("AURA H1")')
  await rendered(3)
  // Start with only the current reader loaded for the delayed-file test.
  await p.reload()
  await rendered(3)
  await wait("#msg-" + power.answer)
  await p.fill("#question", "分岐の下書き")
  const download = new Promise((resolve) => {
    void p.route("**/docs/" + markdown + "/file", resolve, { times: 1 })
  })
  // Switch in the same task, before the PDF and chat scroll events arrive.
  const recent = await p.evaluate(() => {
    const el = document.querySelector("#viewer")
    el.scrollTop += 39
    document.querySelector("#feed").scrollTop = 86
    const top = el.scrollTop
    const tab = document.querySelectorAll("#documentTabs [role=tab]")[1]
    tab.focus()
    tab.click()
    return top
  })
  await wait('.docname:has-text("実験ノート")')
  const heldFile = await Promise.race([download, sleep(6500)])
  assert(heldFile, "second document did not start loading")
  await p.keyboard.press("ArrowLeft")
  await heldFile.continue()
  await p.keyboard.press("ArrowRight")
  await p.keyboard.press("ArrowLeft")
  await wait('.docname:has-text("AURA H1")')
  await rendered(3)
  assert(Math.abs((await position()) - recent) < 3, "scroll just before switch was lost")
  await wait("#msg-" + power.answer)
  assert.equal(await p.inputValue("#question"), "分岐の下書き")
  assert.equal(await p.locator("#feed").evaluate((el) => el.scrollTop), 86)
  await upload("slides.pdf")
  await newPageChat(1)
  await send("このページを説明")
  await rect(1, 0.15, 0.29, 0.54, 0.88)
  await send("この図を説明")
  assert.deepEqual(
    (await data()).threads.map((t) => t.origin.type),
    ["rect", "page"],
  )
  await newPageChat(1)
  await p.fill("#question", "起点を変えても残す質問")
  await p.selectOption(chatOrigin, "rect")
  await wait(".crop-wrap img")
  await p.selectOption("#scope", "selection")
  await p.selectOption(chatOrigin, "doc")
  assert.equal(await p.inputValue("#scope"), "all")
  assert.equal(await count(".crop-wrap"), 0)
  await p.selectOption(chatOrigin, "page")
  assert.equal(await p.inputValue("#scope"), "search")
  assert.equal(await p.inputValue("#question"), "起点を変えても残す質問")
  await click("#cancel")
  await wait(".answer")
  assert.equal((await data()).threads.length, 2)
  await upload("scan.pdf")
  await wait('.index-status:has-text("OCR")')
  assert.match(await p.innerText(".index-status"), /OCR/)
  await rect(1, 0.09, 0.21, 0.49, 0.33)
  await p.selectOption("#scope", "selection")
  const scan = await send("この部分は？")
  assert((await data()).threads[0].messages.at(-1).trace.sources[0].image)
  await pause()
  const scanId = await docId()
  await stop()
  await serve()
  await p.goto(url)
  await rendered(1)
  assert.equal(await docId(), scanId)
  await click(".pin")
  await wait("#msg-" + scan.answer)
  await checkAnchor(1, [0.09, 0.21, 0.4, 0.12])
  console.log("slide and image-only scan: separate scopes and server restart")
  await click("#open")
  await click('dialog button:has-text("AURA H1")')
  await rendered(3)
  assert.equal(await docId(), mainId)
  await checkAnchor(3, [0.442, 0.071, 0.203, 0.856])
  await wait("#msg-" + power.answer)
  await goto(4)
  await click('.pin[title*="注意書き"]')
  await wait("#msg-" + warning.answer)
  const rotated = await textAnchors(4)
  assert.equal(rotated.length, textMarks.length)
  textMarks.forEach(([x, y, w, h], i) =>
    [1 - y - h, x, h, w].forEach((v, k) => assert(Math.abs(v - rotated[i][k]) < 0.01)),
  )
  await click('[title="会話マークを隠す"]')
  await p.waitForFunction(() => !document.querySelector(".pin"))
  await click('[title="会話マークを表示"]')
  await wait(".pin")
  console.log(
    "text: all",
    rotated.length,
    "markers restored after zoom, rotate, resize and server restart",
  )
  await upload("paper.pdf")
  await goto(2)
  await newPageChat(2)
  await send("式を説明してください")
  await branch()
  const derivation = await send("前ページの式から導出してください")
  await tab(0)
  await branch()
  await send("図を解釈して")
  await tab(1)
  await wait("#msg-" + derivation.answer)
  await click("#msg-" + derivation.answer + " .audit")
  await click('dialog .ref:has-text("p.1")')
  await rendered(1)
  await click("#back")
  await pause()
  assert.equal(await p.inputValue("#page"), "2")
  console.log("paper: two branches and equation citation")
  await click("#settings")
  await p.locator('dialog input[type="radio"]').nth(1).click()
  await byText("完了")
  await branch(1)
  assert.equal(await p.inputValue("#question"), "")
  await p.fill("#question", "前ページの式をコードにしてください")
  await click(".preview-send")
  await wait("dialog #confirm")
  assert.match(await p.innerText("dialog .endpoint"), /127\.0\.0\.1/)
  await shot("confirm")
  await byText("戻る")
  assert.equal(requests.length, 0)
  await click("#send")
  await wait(".body .katex")
  await wait(".body .katex-display .mfrac")
  const body = select(".body:has(.katex-display)")
  assert(await body.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
  await select(".body .katex-display").scrollIntoViewIfNeeded()
  await shot("math")
  assert.equal(await count("dialog"), 0)
  await checkMathQuote(body, "#question", "$v(t)=v_0+at$", false)
  console.log("chat TeX: mixed prose, exact inline and display sources, partial formula, copy and branch")
  await wait(".body pre code")
  assert.equal(requests.length, 1)
  assert(!JSON.stringify(requests[0]).includes("図を解釈して"))
  assert(requests[0].messages.at(-1).content.some((x) => x.type === "image_url"))
  const figures = body.locator(".answer-figure img")
  assert.equal(await figures.count(), 2)
  for (const img of await figures.all()) await img.evaluate((el) => el.decode())
  const drawing = decodeURIComponent(await figures.first().getAttribute("src"))
  assert.match(drawing, /^data:image\/svg\+xml.*加速度 \[p\.1\]/s)
  assert(!drawing.includes("#folio-page-"))
  assert.match(await figures.last().getAttribute("src"), /\/image\/1\?size=1600$/)
  assert.equal(await body.locator("img").count(), 2)
  assert.equal(await body.locator(".figure-error").count(), 4)
  assert.equal(await body.locator(".inline-cite").count(), 1)
  assert.equal(await p.evaluate(() => window.folioUnexpectedScript), undefined)
  await figures.first().scrollIntoViewIfNeeded()
  await shot("answer-figures")
  await p.reload()
  await rendered(2)
  await wait(".answer-figure img")
  assert.equal(await figures.count(), 2)
  await p.locator('.inline-cite:has-text("p.1")').last().click()
  await rendered(1)
  await click("#back")
  await pause()
  console.log("simulated API: nested fork, optional preview, cancel, one-click send, math, code, inline citation")
  await upload("book.pdf")
  const book = await data()
  assert(book.progress.indexed < 320)
  const before = await position()
  await click(".textLayer + .annotationLayer a, .annotationLayer a")
  await rendered(241)
  assert.equal(await p.inputValue("#page"), "241")
  await click("#back")
  await pause()
  assert(Math.abs((await position()) - before) < 3)
  await p.fill("#page", "241")
  await p.press("#page", "Enter")
  await rendered(241)
  assert.equal(await p.inputValue("#page"), "241")
  await click("#back")
  await pause()
  await click(".outline-toggle")
  const bookmarks = await resizePane(".rail.toc", 64)
  await click(".outline-toggle")
  assert((await paneWidth(".rail")) < bookmarks)
  await click(".outline-toggle")
  assert.equal(await paneWidth(".rail.toc"), bookmarks)
  await byText("Chapter 7")
  await rendered(241)
  await click("#back")
  await click("#search")
  await p.fill("#searchBox input", "Calibration")
  await p.waitForFunction(() => document.querySelector("#searchBox span").innerText !== "0 / 0")
  await shot("book")
  await p.keyboard.press("Escape")
  await checkScrollbar()
  await click('[title="目次から章・節を指定"]')
  await click('dialog .section-list button:has-text("Chapter 6")')
  assert.match(await p.innerText(".reading-target"), /201–240/)
  await p.fill("#question", "この章を解説して")
  await click(".preview-send")
  await wait("#confirm")
  assert.match(await p.innerText("dialog .reading-summary"), /40ページ\s*p\.201–240/)
  await shot("chapter")
  await byText("戻る")
  await click('[title="範囲を解除"]')
  await p.fill("#question", "全文を確認して")
  await click("#send")
  await wait("#confirm")
  assert.match(await p.innerText("dialog .reading-summary"), /320ページ\s*p\.1–320/)
  assert.match(await p.innerText("dialog .plan"), /分けて読み/)
  await byText("戻る")
  assert.equal(requests.length, 1)
  await p.locator('input[type="file"]').setInputFiles({
    name: "sections.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Chapter 1\n\n## 1.6 Local\n\n# Chapter 6\n\n## 6.10 Details"),
  })
  await wait('.docname:has-text("sections.md")')
  await p.fill("#question", "6節について解説して")
  await click("#send")
  await wait(".section-list")
  assert.equal(await count(".section-list button"), 2)
  await click('.section-list button:has-text("Chapter 6")')
  await wait(".reading-target")
  assert.equal(await p.inputValue("#question"), "6節について解説して")
  await click(".preview-send")
  await wait("#confirm")
  assert.match(await p.innerText("dialog .plan"), /対象の見出し\s+Chapter 6/)
  await byText("戻る")
  assert.equal(requests.length, 1)
  console.log(
    "book: indexed",
    book.progress.indexed,
    "of 320 at first read, link, outline, return, search, scrollbar drag beside resize grip",
  )
  await checkDocumentTabs()
  assert.equal(requests.length, 6)
  await p.evaluate(() => localStorage.removeItem("folio-live"))
  await p.goto("about:blank")
  await stop()
  await serve(true)
  await p.goto(url)
  await byText("サンプルを開く")
  await rendered(1)
  assert.match(await p.innerText(".panelhead .badge"), /Codex · gpt-6\.3-astra · medium/)
  assert(!existsSync(codexLog))
  // Simulate a text-only UI left open when the server enables image tools.
  // The initial viewer context has no images, but Codex could still request them.
  await p.route("**/api/library", async (route) => {
    const response = await route.fetch()
    const json = await response.json()
    json.config.vision = false
    await route.fulfill({ response, json })
  }, { times: 1 })
  await p.reload()
  await rendered(1)
  await p.fill("#question", "画像の設定を確認")
  await click("#send")
  await wait('.chat-error:has-text("接続設定")')
  assert.equal(await p.inputValue("#question"), "画像の設定を確認")
  assert(!existsSync(codexLog))
  await p.reload()
  await rendered(1)

  // A second window can add shared memory before the invisible preview.
  const apiDoc = url + "/api/docs/" + (await docId())
  async function updateProject(path, body) {
    const response = await fetch(apiDoc + path, {
      method: "PUT", headers: { "X-Folio": "1", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    })
    assert(response.ok)
  }
  await updateProject("/project", { project: "demo" })
  await updateProject("/memory", { text: "別の画面で追加した記憶" })
  await p.fill("#question", "記憶の設定を確認")
  await click("#send")
  await wait('.chat-error:has-text("プロジェクト記憶")')
  assert.equal(await p.inputValue("#question"), "記憶の設定を確認")
  assert(!existsSync(codexLog))
  await updateProject("/project", { project: "" })
  await p.reload()
  await rendered(1)
  await click("#settings")
  assert.match(await p.innerText("dialog .endpoint"), /Codex App Server/)
  assert(await p.locator('dialog input[type="radio"]').nth(1).isChecked())
  await wait("#codex-model:enabled")
  assert.equal(await p.inputValue("#codex-model"), "gpt-6.3-astra")
  assert.equal(await p.inputValue("#codex-effort"), "medium")
  await shot("codex-settings")
  await p.selectOption("#codex-model", "fixture")
  assert.equal(await p.inputValue("#codex-effort"), "low")
  assert.deepEqual(await p.locator("#codex-effort option").allTextContents(), ["low", "high"])
  await p.selectOption("#codex-effort", "high")
  await p.selectOption("#codex-model", "gpt-6.3-astra")
  assert.equal(await p.inputValue("#codex-effort"), "high")
  await p.selectOption("#codex-model", "fixture")
  await byText("既定に戻す")
  await byText("完了")
  await p.fill("#question", "モデル変更前の下書き")
  await click(".panelhead .badge")
  await wait(".effort-options")
  assert.equal(await count("dialog"), 0)
  const badge = await select(".panelhead .badge").boundingBox()
  const picker = await select(".model-picker").boundingBox()
  assert(picker.y >= badge.y + badge.height && picker.y < badge.y + badge.height + 20)
  assert(picker.x <= badge.x && picker.x + picker.width >= badge.x + badge.width)
  await shot("codex-picker")
  await click('.model-options [title="fixture"]')
  assert.deepEqual(await p.locator(".effort-options button").allTextContents(), ["low", "high"])
  assert.equal(await p.innerText('.effort-options [aria-pressed="true"]'), "low")
  await click('.effort-options button:text-is("high")')
  await click("#question")
  assert.equal(await count(".model-picker"), 0)
  assert.equal(await p.inputValue("#question"), "モデル変更前の下書き")
  await p.reload()
  await rendered(1)
  assert.match(await p.innerText(".panelhead .badge"), /fixture · high/)
  assert.equal(await p.inputValue("#scope"), "search")
  assert.match(await p.innerText("#scope option:checked"), /元PDFを調べる/)
  assert.equal(await p.inputValue(chatOrigin), "page")
  await p.selectOption("#scope", "page")
  await p.fill("#question", "リセット前の下書き")
  await newPageChat(1)
  await shot("new-chat")
  await p.fill("#question", "このページを要約してください")
  await click(".preview-send")
  await wait("#confirm")
  assert.match(await p.innerText("dialog .endpoint"), /Codex App Server → OpenAI/)
  assert.match(await p.innerText("dialog .plan"), /fixture · high/)
  assert.match(await p.innerText("dialog .plan"), /元PDF.*全ページ/s)
  assert.match(await p.innerText("dialog .plan"), /起点は p\.1/)
  assert.match(await p.innerText("dialog .plan"), /閲覧中の p\.1.*p\.1–2/)
  assert.equal(await count("dialog .full-crop"), 0)
  await shot("codex-preview")
  await byText("戻る")
  assert(!readFileSync(codexLog, "utf8").includes("thread/start"))
  await p.press("#question", "Shift+Enter")
  assert.match(await p.inputValue("#question"), /\n/)
  assert.equal(await count("dialog"), 0)
  // The final text can arrive in the same read as the disconnect, without
  // a trailing newline or time for React to paint any of the earlier deltas.
  await p.route("**/docs/*/ask", (route) => route.fulfill({
    contentType: "application/x-ndjson",
    body: [
      { type: "delta", text: "置き換える部分" },
      { type: "replace", text: "訂正後" },
      { type: "delta", text: "の本文" },
    ].map((event) => JSON.stringify(event)).join("\n"),
  }), { times: 1 })
  await click("#send")
  await wait(".interrupted-answer .body")
  assert.equal(await p.innerText(".interrupted-answer .body"), "訂正後の本文")
  assert.equal((await data()).threads.length, 0)
  assert.match(await p.inputValue("#question"), /このページを要約してください/)
  writeFileSync(codexLog + ".pause", "")
  await p.press("#question", "Enter")
  await wait('.pending-answer .body:has-text("テスト")')
  assert.equal(await count(".interrupted-answer"), 0)
  assert.equal(await p.innerText(".pending-answer .body"), "テスト")
  assert.equal((await data()).threads.length, 0)
  assert.equal(await count(".pending-answer .fork, .pending-answer .audit"), 0)
  await shot("codex-streaming")
  unlinkSync(codexLog + ".pause")
  await wait(".answer .audit")
  assert.equal(await count(".interrupted-answer"), 0)
  assert.equal(await count("dialog"), 0)
  assert.match(await p.innerText(".answer"), /テスト回答/)
  const trace = (await data()).threads[0].messages.at(-1).trace
  assert.equal(trace.model, "fixture")
  assert.equal(trace.effort, "high")
  assert.equal(trace.additional[0].original, true)
  assert.equal(trace.scope, "search")
  assert.equal(trace.fileAccess.pages, null)
  assert(trace.additional.some((s) => s.p === 4 && s.original && !s.snippet))
  const crop = trace.additional.find((s) => s.kind === "rect")
  const originalImage = select('.answer-figure img[alt="確認した部分"]')
  await originalImage.evaluate((img) => img.decode())
  assert.equal(await originalImage.getAttribute("src"),
    "/api/docs/" + (await docId()) + "/image/1?size=1600&box=" + crop.boxes[0].box.join(","))
  await originalImage.click()
  await wait("dialog .figure-view")
  await p.keyboard.press("Escape")
  assert.deepEqual(trace.viewer, { current: 1, pages: [1, 2] })
  assert.equal(await count(".answer .reading-summary, .answer .coverage, .answer .ref"), 0)
  assert.equal(await p.innerText(".answer .inline-cite"), "p.1")
  assert.equal(requests.length, 6)
  await click(".panelhead .badge")
  await wait(".effort-options")
  await byText("既定に戻す")
  assert.equal(await p.innerText('.effort-options [aria-pressed="true"]'), "medium")
  await p.keyboard.press("Escape")
  assert.equal(await count(".model-picker"), 0)
  assert.equal(await count(".panelhead .badge:focus"), 1)
  assert.match(await p.innerText(".panelhead .badge"), /gpt-6\.3-astra · medium/)
  assert.doesNotMatch(await p.innerText(".answer"), /fixture|AIに提供|元PDFを直接調べます/)
  await click(".answer .audit")
  assert.match(await p.innerText("dialog"), /fixture · high/)
  assert.match(await p.innerText("dialog"), /元PDFを調べる/)
  assert.match(await p.innerText("dialog .reading-summary"), /元PDFを参照\s+p\.1/)
  assert.match(await p.innerText("dialog .reading-summary"), /文字位置・サイズ.*部分拡大/s)
  await click('dialog .ref:has-text("元PDFの一部")')
  await wait(".hit.destination.rect")
  await shot("codex-pdf-region")
  await send("このページの要点は？")
  assert.equal(await count("dialog"), 0)
  assert.equal((await data()).threads[0].messages.at(-1).trace.viewer, null)
  await p.fill("#question", "手動プレビューから送信")
  await click(".preview-send")
  await click("dialog #confirm")
  await p.locator(".answer .audit").nth(2).waitFor()
  const turns = readFileSync(codexLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((m) => m.method === "turn/start")
  assert.deepEqual(turns.map((t) => t.params.effort), ["high", "medium", "medium"])
  console.log("Codex App Server: Enter, send button, optional preview, model, effort, reload, reset, trace")
  await checkRename()
  await p.keyboard.press("Escape")
  await p.setViewportSize({ width: 1220, height: 870 })
  await p.reload()
  await rendered(1)
  for (const [ext, label, text] of [
    ["md", "Markdown", "# file-preview\n\n" + "Theory and $x_2$\n\n".repeat(130)],
    ["html", "HTML", "<style>h2{break-before:page}</style><p>file-preview</p><h2>Second</h2><p>x<sub>2</sub></p><h2>Third</h2>"],
  ]) {
    const name = "reading." + ext
    await p.locator('input[type="file"]').setInputFiles({
      name, mimeType: ext === "md" ? "text/markdown" : "text/html", buffer: Buffer.from(text),
    })
    await wait('.docname:has-text("' + name + '")')
    await rendered(1)
    await goto(2)
    assert.equal(await p.innerText(chatOrigin + " option:checked"), "このページ（p.2）")
    assert.match(await p.innerText("#scope option:checked"), new RegExp("元" + label + "を調べる"))
    await send("この式を説明して")
    assert.equal(await count("dialog"), 0)
    const thread = (await data()).threads[0]
    assert.equal(thread.origin.type, "page")
    assert.equal(thread.origin.p, 2)
    const result = thread.messages.at(-1).trace
    assert.deepEqual(result.viewer, { current: 2, pages: [1, 2, 3] })
    assert.equal(result.sourceReads.length, 1)
    assert.match(result.notes.join(" "), /索引済み/)
    assert.doesNotMatch(await p.innerText(".answer"), /原文を参照|索引済み|取得できます|AIに提供|出典・関連/)
    assert.equal(await count(".answer .reading-summary, .answer .coverage, .answer .ref"), 0)
    assert.equal(await p.innerText(".answer .inline-cite"), "p.1")
    if (ext === "md") await shot("markdown-reply")
    await click(".answer .audit")
    const details = await p.innerText("dialog")
    assert.match(details, new RegExp(label + " の原文を 1 回取得"))
    for (const note of result.notes) assert(details.includes(note))
    if (ext === "md") await shot("markdown-references")
    await p.keyboard.press("Escape")
  }
  console.log("Codex HTML and Markdown: current page, neighbors, original source, direct send")
  await click("#libraryTab")
  await wait('.group-target:has-text("検索範囲")')
  await click(".library-chat .panelhead .badge")
  await click('.model-options [title="fixture"]')
  await click('.effort-options button:text-is("high")')
  await p.keyboard.press("Escape")
  assert.equal(await count("dialog, .model-picker"), 0)
  assert.match(await p.innerText(".panelhead .badge"), /fixture · high/)
  await p.selectOption('[aria-label="依頼の種類"]', "search")
  await p.fill("#libraryQuestion", "reading.md を探して検算し、グラフ化して")
  await click("#librarySend")
  await select('.match-file:has-text("reading.md")').waitFor({timeout: 35000})
  assert.equal(await p.innerText(".group-source"), "対象と処理内容")
  assert.doesNotMatch(await p.innerText(".library-turn"), /fixture|検索範囲|本文参照 1 件/)
  const plot = select(".library-turn .calculations img")
  await plot.evaluate((img) => img.decode())
  await plot.click()
  await wait("dialog .calculation-large")
  await p.keyboard.press("Escape")
  await click(".calculations summary")
  assert.match(await p.innerText(".calculations details"), /plt.plot[\s\S]*42/)
  for (const [selector, ext] of [["details button", ".py"], ["a", ".png"]]) {
    const downloaded = p.waitForEvent("download")
    await click(".calculations " + selector)
    assert((await downloaded).suggestedFilename().endsWith(ext))
  }
  await shot("library-calculation")
  await click(".group-source")
  await wait('dialog:has-text("検索範囲")')
  assert.match(await p.innerText("dialog"), /fixture · high/)
  assert.match(await p.innerText("dialog"), /本文・原文の取得 1 件/)
  await wait('.catalog-evidence:has-text("原文")')
  await p.keyboard.press("Escape")
  await click(".match-file")
  await wait('.docname:has-text("reading.md")')
  assert.match(await p.innerText(".panelhead .badge"), /fixture · high/)
  console.log("Codex library: scoped search, actual Python result, plot zoom, downloads, evidence")
  assert.deepEqual(errors, [])
  console.log("PASS")
} catch (e) {
  if (p) {
    await shot("failure")
    console.error(
      await p
        .locator(".chat")
        .innerText()
        .catch(() => ""),
    )
  }
  throw e
} finally {
  simulated.close()
  await browser?.close()
  await stop()
}
