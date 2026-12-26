import { readFileSync } from "node:fs"
import katex from "katex"

// The print context has neither network nor filesystem access. Supply the
// actual KaTeX typefaces, including the size variants for stretchy delimiters.
function mathStyles() {
  const sheet = new URL(import.meta.resolve("katex/dist/katex.css"))
  const css = readFileSync(sheet, "utf8").replace(
    /url\((fonts\/KaTeX_[\w-]+\.woff2)\)[^;]+;/g,
    (_, path) => {
      const font = readFileSync(new URL(path, sheet), "base64")
      return 'url(data:font/woff2;base64,' + font + ') format("woff2");'
    },
  )
  return css + `
    .katex { font-size: 1.14em; overflow-wrap: normal; }
    .katex svg { max-width: none; }
    /* The one-pixel zero-width spacer skews PDF text spacing and selection. */
    .katex .vlist-s { visibility: hidden; }
    .katex-display { break-inside: avoid; margin: 1em 0; }
    .katex-display > .katex { font-size: 1.2em; }
    [data-folio-tex="inline"] > .katex { display: inline-block; white-space: nowrap; }
    [data-folio-tex]:has(> .katex-display) { display: block; break-inside: avoid; }
    :where(body > *, p, li, th, td, .folio-math-line > *) { isolation: isolate; }
  `
}

export async function typesetMarkdown(page) {
  const expressions = await page.evaluate(() => {
    // Match the heading anchors of the MuPDF Markdown layout before replacing TeX.
    for (const h of document.querySelectorAll("h1,h2,h3,h4,h5,h6")) {
      if (h.id) continue
      const slug = h.textContent.toLowerCase()
        .replace(/[^\p{L}\p{N}_\s-]/gu, "").trim().replaceAll(" ", "-")
      let id = slug
      for (let i = 1; document.getElementById(id); i++) id = slug + "-" + i
      h.id = id
    }
    // Chromium otherwise paints positioned KaTeX spans after all the prose,
    // moving the equations to the end of a copied paragraph or table.
    for (const line of document.querySelectorAll(":has(> span[data-folio-tex])")) {
      line.classList.add("folio-math-line")
      for (const node of Array.from(line.childNodes)) {
        if (node.nodeType !== Node.TEXT_NODE || !node.data.trim()) continue
        const span = document.createElement("span")
        node.replaceWith(span)
        span.append(node)
      }
    }
    return Array.from(document.querySelectorAll("[data-folio-tex]"), (el) => {
      if (el.closest("pre,code,script,style")) return null
      const mode = el.dataset.folioTex
      const source = el.textContent
      const size = source.startsWith("$$") || source.startsWith("\\") ? 2 : 1
      const tex = mode === "fence" ? source : source.slice(size, -size)
      return { tex, displayMode: mode !== "inline" }
    })
  })
  if (!expressions.length) return
  // Only Node runs KaTeX. Scripts in the document stay disabled throughout.
  const rendered = expressions.map((expr) => {
    if (!expr?.tex.trim()) return null
    try {
      return katex.renderToString(expr.tex, {
        output: "html",
        displayMode: expr.displayMode,
        trust: false,
        maxSize: 30,
        strict: "ignore",
      })
    } catch (error) {
      if (error instanceof katex.ParseError) return null
      throw error
    }
  })
  await page.evaluate(({ css, rendered }) => {
    const style = document.createElement("style")
    style.textContent = css
    document.head.append(style)
    document.querySelectorAll("[data-folio-tex]").forEach((el, i) => {
      if (rendered[i]) el.innerHTML = rendered[i]
    })
  }, { css: mathStyles(), rendered })
}

// Run after the fonts have loaded. Only scale math that would run past its
// column. A right-aligned equation number needs clearance on both sides of
// a centered display equation.
export function fitMarkdownMath() {
  function width(el) {
    const css = getComputedStyle(el)
    return el.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)
  }
  for (const table of document.querySelectorAll("table")) {
    if (table.clientWidth > width(table.parentElement)) table.style.tableLayout = "fixed"
  }
  const changes = []
  for (const eq of document.querySelectorAll("[data-folio-tex] .katex")) {
    const display = eq.parentElement.classList.contains("katex-display")
    const container = display ? eq.parentElement : eq.closest("p,td,th,li,h1,h2,h3,h4,h5,h6,body")
    const available = width(container)
    const size = parseFloat(getComputedStyle(eq).fontSize)
    let needed = eq.getBoundingClientRect().width
    if (display) {
      needed = 0
      for (const item of eq.querySelectorAll(":scope > .katex-html > *")) {
        const w = item.getBoundingClientRect().width
        needed += item.classList.contains("tag") ? 2 * (w + size) : w
      }
    }
    if (available > 2 && needed > available) changes.push([eq, size * (available - 2) / needed])
  }
  for (const [eq, size] of changes) eq.style.fontSize = size + "px"
}
