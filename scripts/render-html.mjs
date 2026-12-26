// Print a single, isolated document. Only the initial HTML and data URLs are
// available to Chromium. No file:// origin, network, or document scripts.
import { readFileSync } from "node:fs"
import { launchChromium } from "./chromium.mjs"

const html = readFileSync(0, "utf8")
const latinModern = readFileSync(
  new URL("../assets/fonts/lm-math/latinmodern-math.otf", import.meta.url),
  "base64",
)
const stix = readFileSync(
  new URL(
    import.meta.resolve("@fontsource/stix-two-math/files/stix-two-math-latin-400-normal.woff2"),
  ),
  "base64",
)
const url = "https://folio.invalid/document"
const policy = [
  "sandbox",
  "default-src 'none'",
  "style-src 'unsafe-inline'",
  "font-src data:",
  "img-src data:",
  "base-uri 'none'",
  "form-action 'none'",
].join("; ")

const browser = await launchChromium({
  chromiumSandbox: true,
  args: ["--dns-prefetch-disable", "--host-resolver-rules=MAP * ~NOTFOUND"],
}).catch(() => process.exit(2))
try {
  const context = await browser.newContext({
    javaScriptEnabled: false,
    offline: true,
    serviceWorkers: "block",
    acceptDownloads: false,
    locale: "ja-JP",
    viewport: { width: 680, height: 1009 }, // A4 minus 15 mm margins
  })
  const page = await context.newPage()
  let served = false
  await context.route("**/*", (route) => {
    const request = route.request()
    if (served || request.url() !== url || !request.isNavigationRequest()) return route.abort()
    served = true
    return route.fulfill({
      contentType: "text/html; charset=utf-8",
      headers: { "Content-Security-Policy": policy },
      body: html,
    })
  })
  await page.emulateMedia({ media: "print" })
  await page.goto(url)
  const markdown = process.argv[3] === "--markdown" ? await import("./markdown-math.mjs") : null
  if (markdown) await markdown.typesetMarkdown(page)
  const css = `
      @font-face { font-family: "Latin Modern Math"; src: url(data:font/otf;base64,${latinModern}) format("opentype"); }
      @font-face { font-family: "STIX Two Math"; src: url(data:font/woff2;base64,${stix}) format("woff2"); }
      math { font-family: "Latin Modern Math", "STIX Two Math", math !important; font-size: 1.15em }
      math:where([display="block"]) { font-size: 1.2em }
      :where(math[display="block"], math[display="block"] > semantics) > mtable:not([displaystyle]) {
        math-style: normal;
      }
      :where(mtd[columnalign="right"]:has(+ mtd[columnalign="left"])) { padding-right: 0 }
      :where(mtd[columnalign="right"] + mtd[columnalign="left"]) { padding-left: 0 }
      :where(body) { overflow-wrap: break-word }
      :where(pre) { white-space: pre-wrap }
      :where(img, svg) { max-width: 100% }
      :where(h1,h2,h3,h4,h5,h6) { break-after: avoid }
      :where(tr,figure,math[display="block"]) { break-inside: avoid }
    `
  // These operations run through the automation channel, while scripts from
  // the imported page remain disabled.
  const valid = await page.evaluate(async (css) => {
    const style = document.createElement("style")
    style.textContent = css
    document.head.append(style)
    for (const el of document.querySelectorAll("details")) el.open = true
    // Japanese line breaking can detach the exponent from a short unit such as C/m².
    for (const cell of document.querySelectorAll("td, th")) {
      if (!cell.childElementCount && /^\S{1,7}[⁰¹²³⁴⁵⁶⁷⁸⁹]$/u.test(cell.textContent.trim()))
        cell.style.whiteSpace = "nowrap"
    }
    for (const el of document.querySelectorAll("img")) {
      if (!/^data:image\//i.test(el.getAttribute("src") || "")) {
        el.replaceWith(el.alt ? "〔" + el.alt + "〕" : "")
      } else {
        el.loading = "eager"
      }
    }
    for (const el of document.querySelectorAll("a, area")) {
      const href = el.getAttribute("href") || ""
      el.removeAttributeNS("http://www.w3.org/1999/xlink", "href")
      let target = ""
      try {
        if (href.startsWith("#")) target = decodeURIComponent(href.slice(1))
      } catch {
        // Invalid percent encoding is a broken anchor.
      }
      if (
        !target ||
        !(document.getElementById(target) || document.getElementsByName(target).length)
      )
        el.removeAttribute("href")
    }
    await Promise.all(Array.from(document.images, (img) => img.decode().catch(() => {})))
    const body = document.body
    if (!body.innerText.trim() && !body.querySelector("img, svg, math")) return false
    await document.fonts.ready
    // Chromium reserves the widest variant even for one-em stretchy parentheses.
    // Measure before changing layout so tall fractions and matrices keep their fences.
    const compact = []
    for (const el of body.querySelectorAll("*")) {
      const size = parseFloat(getComputedStyle(el).fontSize)
      if (size > innerHeight) return false
      if (
        el.localName === "mo" &&
        !el.hasAttribute("minsize") &&
        !el.hasAttribute("maxsize") &&
        /^[()\[\]{}⟨⟩⌈⌉⌊⌋]$/u.test(el.textContent.trim()) &&
        el.getBoundingClientRect().height <= Math.ceil(size)
      ) {
        compact.push(el)
      }
    }
    for (const op of compact) op.setAttribute("stretchy", "false")
    for (const el of body.querySelectorAll('math[display="block"]')) {
      const available = el.parentElement.clientWidth
      if (available && el.scrollWidth > available) {
        el.style.fontSize =
          (parseFloat(getComputedStyle(el).fontSize) * available) / el.scrollWidth + "px"
      }
    }
    return true
  }, css)
  if (valid && markdown) await page.evaluate(markdown.fitMarkdownMath)
  if (!valid) process.exitCode = 3
  else if (process.argv[3] === "--read") {
    // Preserve semantic markup, not raw attributes, scripts or embedded asset data.
    // Visibility is evaluated in the same isolated print environment as the viewer.
    const source = await page.evaluate(() => {
      const skip = new Set([
        "script", "style", "link", "template", "noscript", "iframe", "object", "embed",
        "annotation", "annotation-xml", "input", "textarea", "select",
      ])
      const blocks = new Set([
        "article", "section", "div", "p", "li", "ul", "ol", "blockquote", "figure",
        "figcaption", "tr", "table", "pre", "h1", "h2", "h3", "h4", "h5", "h6",
      ])
      const inline = new Set(["code", "sub", "sup", "td", "th", "caption", "em", "strong"])
      function read(node) {
        if (node.nodeType === Node.TEXT_NODE) return node.data
        if (node.nodeType !== Node.ELEMENT_NODE || skip.has(node.localName) || node.hidden) return ""
        const tag = node.localName
        if (getComputedStyle(node).display !== "contents" &&
            !node.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return ""
        if (tag === "br") return "\n"
        if (tag === "img") return "〔" + (node.alt || "画像") + "〕"
        if (tag === "math") {
          const tex = node.querySelector('annotation[encoding="application/x-tex"]')
          if (tex?.textContent.trim()) return "$" + tex.textContent.trim() + "$"
        }
        const content = Array.from(node.childNodes, read).join("")
        if (!content.trim()) return content
        if (tag === "div" || tag === "section" || tag === "article") return content + "\n"
        if (blocks.has(tag) || inline.has(tag) || node.namespaceURI?.endsWith("/MathML"))
          return "<" + tag + ">" + content + "</" + tag + ">" + (blocks.has(tag) ? "\n" : "")
        return content
      }
      return read(document.body).trim()
    })
    process.stdout.write(JSON.stringify(source))
  } else {
    // Only the disposable index copy gets links. Chromium resolves each
    // destination after pagination, including page breaks and print CSS.
    if (process.argv[3] === "--structure") {
      const entries = await page.evaluate(() => {
        const links = document.createElement("div")
        links.style.cssText = "position:absolute; left:1px; top:1px"
        const entries = []
        const visible = (el) =>
          el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
          el.getClientRects().length > 0
        const tex = (el) =>
          el.querySelector('annotation[encoding="application/x-tex"]')?.textContent.trim()
        for (const el of document.querySelectorAll("math, tr")) {
          if (!visible(el)) continue
          let data
          if (el.localName === "math") {
            const latex = tex(el)
            if (!latex) continue
            data = { latex, display: el.getAttribute("display") === "block" }
          } else {
            const cells = Array.from(el.cells, (cell) => {
              if (!visible(cell)) return ""
              // Keep cell boundaries and inline formulae in their source order.
              const read = (node) => {
                if (node.nodeType === Node.TEXT_NODE) return node.data
                if (node.nodeType !== Node.ELEMENT_NODE || !visible(node)) return ""
                if (node.localName === "math" && tex(node)) return "$" + tex(node) + "$"
                if (node.localName === "br") return " "
                return Array.from(node.childNodes, read).join("")
              }
              return read(cell).trim().replace(/\s+/g, " ")
            })
            data = { cells, table: el.closest("table")?.rows[0] === el }
          }
          if (!el.id) el.id = "folio-" + crypto.randomUUID()
          if (document.getElementById(el.id) !== el) continue
          const link = document.createElement("a")
          link.href = "#" + encodeURIComponent(el.id)
          link.style.cssText =
            "display:block; position:absolute; left:1px; top:1px; width:2px; height:2px; background:black"
          links.append(link)
          entries.push({ id: el.id, ...data })
        }
        document.body.append(links)
        return entries
      })
      process.stdout.write(JSON.stringify(entries))
    }
    await page.pdf({
      path: process.argv[2],
      format: "A4",
      margin: { top: "15mm", right: "15mm", bottom: "15mm", left: "15mm" },
      printBackground: true,
      tagged: true,
      outline: true,
    })
  }
} finally {
  await browser.close()
}
