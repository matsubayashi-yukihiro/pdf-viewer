import type { ClipboardEvent } from "react"
import type rehypeKatex from "rehype-katex"

// KaTeX replaces the Markdown nodes with separate MathML and visual trees.
// Keep the exact source, including delimiters and whitespace, outside both.
export function keepMathSource(): ReturnType<typeof rehypeKatex> {
  return (tree, file) => {
    const source = String(file)
    function visit(children: typeof tree.children) {
      children.forEach((node, index) => {
        if (node.type !== "element") return
        const block = node.tagName === "pre"
        const code = block ? node.children[0] : node
        if (
          code?.type === "element" &&
          code.tagName === "code" &&
          Array.isArray(code.properties.className) &&
          code.properties.className.includes("language-math") &&
          node.position?.start.offset != null &&
          node.position.end.offset != null
        ) {
          const { start, end } = node.position
          children[index] = {
            type: "element",
            tagName: block ? "div" : "span",
            properties: { dataTex: source.slice(start.offset, end.offset) },
            children: [node],
          }
        } else visit(node.children)
      })
    }
    visit(tree.children)
  }
}

function formulaAt(node: Node) {
  return (node instanceof Element ? node : node.parentElement)?.closest("[data-tex]")
}

// A selection may begin or end inside a glyph, subscript or fraction. Work on
// a clone so copying never changes the user's selection or the rendered reply.
export function selectedMathText(range: Range) {
  const start = formulaAt(range.startContainer)
  const end = formulaAt(range.endContainer)
  const common = range.commonAncestorContainer
  if (!start && !end && !(common instanceof Element && common.querySelector("[data-tex]"))) return
  const expanded = range.cloneRange()
  if (start) expanded.setStartBefore(start)
  if (end) expanded.setEndAfter(end)
  const fragment = expanded.cloneContents()
  const formulas = fragment.querySelectorAll<HTMLElement>("[data-tex]")
  if (!formulas.length) return

  // Markdown already separates blocks with a newline. Restore paragraph
  // breaks and hard breaks that would otherwise disappear in textContent.
  for (const block of fragment.querySelectorAll("p, div[data-tex]")) {
    if (block.nextSibling?.nodeValue === "\n") block.after("\n")
  }
  for (const math of formulas) math.replaceWith(math.dataset.tex!)
  for (const br of fragment.querySelectorAll("br")) {
    if (!br.nextSibling?.nodeValue?.startsWith("\n")) br.replaceWith("\n")
  }
  return fragment.textContent
}

export function copyMathSelection(event: ClipboardEvent<HTMLElement>) {
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return
  const range = selection.getRangeAt(0)
  if (!event.currentTarget.contains(range.commonAncestorContainer)) return
  const text = selectedMathText(range)
  if (text == null) return
  event.clipboardData.setData("text/plain", text)
  event.preventDefault()
}
