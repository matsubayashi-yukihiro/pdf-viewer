import { chromium } from "playwright"
import { strict as assert } from "node:assert"
import { execFileSync, spawn } from "node:child_process"
import { chmodSync, copyFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs"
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
const simulated = createHttpServer(async (req, res) => {
  let text = ""
  for await (const part of req) text += part.toString()
  requests.push(JSON.parse(text))
  const content =
    "式 $v(t)=v_0+at$ [p.1]\n\n" +
    "$$\nx(t)=x(0)+\\int_0^t v(\\tau)\\,d\\tau=x(0)+v_0t+\\frac{1}{2}at^2\n$$\n\n" +
    "~~~python\nv = v0 + a*t\n~~~"
  res.writeHead(200, { "Content-Type": "application/json" })
  res.end(JSON.stringify({ choices: [{ message: { content } }] }))
}).listen(0, "127.0.0.1")
await once(simulated, "listening")
const endpoint = "http://127.0.0.1:" + simulated.address().port + "/v1"
const sleep = (ms) => new Promise((done) => setTimeout(done, ms))
let server
async function serve(codex = false) {
  server = spawn(
    python,
    ["-m", "uvicorn", "folio.app:app", "--port", String(port), "--log-level", "warning"],
    {
      env: {
        ...process.env,
        FOLIO_HOME: join(folder, codex ? "codex-data" : "data"),
        FOLIO_PROVIDER: codex ? "codex" : "http",
        FOLIO_CODEX_BIN: codexStub,
        STUB_LOG: codexLog,
        STUB_MODE: "",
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
async function drag(x, y, u, v) {
  await p.mouse.move(x, y)
  await p.mouse.down()
  await p.mouse.move(u, v, { steps: 14 })
  await p.mouse.up()
  await sleep(130)
}
async function rect(n, x, y, u, v) {
  await click("#rect")
  const b = await select(pdfPage(n)).boundingBox()
  await drag(b.x + x * b.width, b.y + y * b.height, b.x + u * b.width, b.y + v * b.height)
  await wait("#selectBar")
  await click("#selectBar .primary")
  await wait(".crop-wrap img")
  await p.waitForFunction(() => document.querySelector(".crop-wrap img")?.naturalWidth > 0)
}
async function send(q) {
  await p.fill("#question", q)
  const result = p.waitForResponse((r) => r.url().endsWith("/ask"))
  await click("#send")
  const response = await result
  assert.equal(response.status(), 200, await response.text())
  const a = await response.json()
  await wait("#msg-" + a.answer)
  await sleep(100)
  assert.equal(await count(".suggestions"), 0)
  return a
}
async function branch(n = 0) {
  const start = await count("[role=tab]")
  await p.locator(".answer .fork").nth(n).click()
  await p.waitForFunction((n) => document.querySelectorAll('[role="tab"]').length === n, start + 1)
  await sleep(100)
  assert.equal(await count(".suggestions"), 0)
}
const tab = async (n) => {
  await p.locator("[role=tab]").nth(n).click()
  await sleep(130)
}
const position = async () => p.evaluate(() => document.getElementById("viewer").scrollTop)
const pause = () => sleep(410)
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
  const page = await select(pdfPage(n)).boundingBox()
  const mark = await select(".hit.rect.active").boundingBox()
  const ratios = [
    (mark.x - page.x) / page.width,
    (mark.y - page.y) / page.height,
    mark.width / page.width,
    mark.height / page.height,
  ]
  ratios.forEach((v, i) => assert.ok(Math.abs(v - box[i]) < 0.012, "drift: " + ratios + " vs " + box))
}
async function textAnchors(n) {
  // A jump can scroll between Playwright calls. Measure page and marks in the same frame.
  await wait(".hit.active:not(.rect)")
  return select(pdfPage(n)).evaluate((page) => {
    const p = page.getBoundingClientRect()
    return Array.from(document.querySelectorAll(".hit.active:not(.rect)"), (el) => {
      const b = el.getBoundingClientRect()
      return [(b.x - p.x) / p.width, (b.y - p.y) / p.height, b.width / p.width, b.height / p.height]
    })
  })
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
        "## 計算\n\n~~~python\ndifference = 42 - 38\n~~~\n\n> 速度の単位は mm/s です。",
    ),
  })
  await wait('.docname:has-text("実験ノート.md")')
  await rendered(1)
  assert.equal(await p.innerText(".docname .badge"), "Markdown")
  const md = await docId()
  const word = select('.textLayer span:has-text("Calibration")')
  await word.waitFor()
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
    document.querySelector(".app").dispatchEvent(
      new DragEvent("drop", { dataTransfer: files, bubbles: true, cancelable: true }),
    )
  })
  await wait('.docname:has-text("観測.html")')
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
  await click('dialog button:has-text("実験ノート.md")')
  await rendered(1)
  assert.equal(await docId(), md)
  await wait("#msg-" + result.answer)
  await wait(".pin")
  console.log("Markdown and HTML: picker, drop, selection, chat, link, search, crop and resume")
}
try {
  await serve()
  browser = await chromium.launch({ ignoreDefaultArgs: ["--hide-scrollbars"] })
  p = await browser.newPage({ viewport: { width: 1440, height: 960 }, locale: "ja-JP" })
  p.setDefaultTimeout(6500)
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
  await p.goto(url)
  await shot("welcome")
  await byText("サンプルを開く")
  await rendered(1)
  await goto(3)
  await rect(3, 0.071, 0.355, 0.927, 0.558)
  await shot("table")
  const first = await send("この二つの設定は何が違う？")
  await wait(".body table")
  await checkAnchor(3, [0.071, 0.355, 0.856, 0.203])
  await shot("answer")
  const original = await position()
  await click('.inline-cite:has-text("p.5")')
  await rendered(5)
  await click("#back")
  await pause()
  assert(Math.abs((await position()) - original) < 3)
  await branch()
  await p.fill("#question", "下書き")
  await tab(0)
  assert.equal(await p.inputValue("#question"), "")
  await tab(1)
  assert.equal(await p.inputValue("#question"), "下書き")
  const power = await send("電池を長持ちさせたい場合は？")
  await tab(0)
  await branch()
  const fast = await send("応答速度を優先する場合は？")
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
  await upload("slides.pdf")
  await click("#newChat")
  await byText("このページ（p.1）")
  await send("このページを説明")
  await rect(1, 0.15, 0.29, 0.54, 0.88)
  await send("この図を説明")
  assert.deepEqual(
    (await data()).threads.map((t) => t.origin.type),
    ["rect", "page"],
  )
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
  await click("#newChat")
  await byText("このページ（p.2）")
  await send("式を説明してください")
  await branch()
  const derivation = await send("前ページの式から導出してください")
  await tab(0)
  await branch()
  await send("図を解釈して")
  await tab(1)
  await wait("#msg-" + derivation.answer)
  await click("#msg-" + derivation.answer + ' .ref:has-text("p.1")')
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
  await shot("math")
  assert.equal(await count("dialog"), 0)
  await wait(".body pre code")
  assert.equal(requests.length, 1)
  assert(!JSON.stringify(requests[0]).includes("図を解釈して"))
  assert(requests[0].messages.at(-1).content.some((x) => x.type === "image_url"))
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
  await click(".outline-toggle")
  await byText("Chapter 7")
  await rendered(241)
  await click("#back")
  await click("#search")
  await p.fill("#searchBox input", "Calibration")
  await p.waitForFunction(() => document.querySelector("#searchBox span").innerText !== "0 / 0")
  await shot("book")
  await p.keyboard.press("Escape")
  await checkScrollbar()
  console.log(
    "book: indexed",
    book.progress.indexed,
    "of 320 at first read, link, outline, return, search, scrollbar drag beside resize grip",
  )
  await p.evaluate(() => localStorage.removeItem("folio-live"))
  await p.goto("about:blank")
  await stop()
  await serve(true)
  await p.goto(url)
  await byText("サンプルを開く")
  await rendered(1)
  assert.match(await p.innerText(".panelhead .badge"), /Codex · gpt-6\.3-astra · medium/)
  assert(!existsSync(codexLog))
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
  await byText("完了")
  await p.reload()
  await rendered(1)
  assert.match(await p.innerText(".panelhead .badge"), /fixture · high/)
  await click("#newChat")
  await byText("このページ（p.1）")
  await p.fill("#question", "このページを要約してください")
  await click(".preview-send")
  await wait("#confirm")
  assert.match(await p.innerText("dialog .endpoint"), /Codex App Server → OpenAI/)
  assert.match(await p.innerText("dialog .plan"), /fixture · high/)
  await shot("codex-preview")
  await byText("戻る")
  assert(!readFileSync(codexLog, "utf8").includes("thread/start"))
  await p.press("#question", "Shift+Enter")
  assert.match(await p.inputValue("#question"), /\n/)
  assert.equal(await count("dialog"), 0)
  await p.press("#question", "Enter")
  await wait(".answer .body")
  assert.equal(await count("dialog"), 0)
  assert.match(await p.innerText(".answer"), /テスト回答/)
  const trace = (await data()).threads[0].messages.at(-1).trace
  assert.equal(trace.model, "fixture")
  assert.equal(trace.effort, "high")
  assert.equal(requests.length, 1)
  await click(".panelhead .badge")
  await wait("#codex-model:enabled")
  await byText("既定に戻す")
  assert.equal(await p.inputValue("#codex-model"), "gpt-6.3-astra")
  assert.equal(await p.inputValue("#codex-effort"), "medium")
  await byText("完了")
  assert.match(await p.innerText(".panelhead .badge"), /gpt-6\.3-astra · medium/)
  assert.match(await p.innerText(".answer .badge"), /fixture · high/)
  await click(".answer .audit")
  assert.match(await p.innerText("dialog"), /fixture · high/)
  await p.keyboard.press("Escape")
  await send("このページの要点は？")
  assert.equal(await count("dialog"), 0)
  await p.fill("#question", "手動プレビューから送信")
  await click(".preview-send")
  await click("dialog #confirm")
  await p.locator(".answer").nth(2).waitFor()
  const turns = readFileSync(codexLog, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line))
    .filter((m) => m.method === "turn/start")
  assert.deepEqual(turns.map((t) => t.params.effort), ["high", "medium", "medium"])
  console.log("Codex App Server: Enter, send button, optional preview, model, effort, reload, reset, trace")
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
