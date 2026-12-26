"""Recognize TeX before CommonMark consumes escapes, emphasis and line breaks."""

from __future__ import annotations

import re
from html import escape

from markdown_it import MarkdownIt
from markdown_it.rules_block import StateBlock, table
from markdown_it.rules_inline import StateInline


# A backslash consumes the following character, so e.g. \$ is not a closing
# delimiter. A single dollar cannot span lines or pair prices like "$5 and $10".
INLINE = re.compile(
    r"\$(?P<pad> ?)(?![\s$])(?:\\.|[^\\$`\n])+(?<!\s)(?P=pad)\$(?!\d)"
    r"|\\\((?:\\(?!\)).|[^\\\n])+\\\)"
    r"|\$\$(?:\\.|[^\\$\n])+\$\$"
    r"|\\\[(?:\\(?!\]).|[^\\\n])+\\\]"
)
DISPLAY = {"$$": "$$", r"\[": r"\]"}


def inline_math(state: StateInline, silent: bool) -> bool:
    match = INLINE.match(state.src, state.pos, state.posMax)
    if not match:
        return False
    if not silent:
        token = state.push("tex", "", 0)
        token.content = match[0]
        token.markup = "$" if match[0].startswith("$") and match[0][1] != "$" else match[0][:2]
    state.pos = match.end()
    return True


def block_math(state: StateBlock, start: int, end: int, silent: bool) -> bool:
    pos = state.bMarks[start] + state.tShift[start]
    marker = state.src[pos : pos + 2]
    if marker not in DISPLAY or state.is_code_block(start):
        return False
    # Use the block parser's line boundaries so quotes and lists work too.
    for line in range(start, end):
        if not state.isEmpty(line) and state.sCount[line] < state.blkIndent:
            break
        left = state.bMarks[line] + state.tShift[line] + (2 if line == start else 0)
        text = state.src[left : state.eMarks[line]].rstrip()
        if DISPLAY[marker] not in text:
            continue
        if text.index(DISPLAY[marker]) != len(text) - 2:
            return False
        if not silent:
            token = state.push("tex", "", 0)
            token.markup = marker
            token.map = [start, line + 1]
            token.content = state.getLines(start, line + 1, state.blkIndent, False).strip()
            state.line = line + 1
        return True
    return False


def math_table(state: StateBlock, start: int, end: int, silent: bool) -> bool:
    # GFM splits cells before inline parsing. Hide pipes inside TeX (|x| and
    # \|x\|) from just that rule. Normalization has already removed all NULs.
    source = state.src
    if "tex_table" not in state.env:
        state.env["tex_table"] = (
            INLINE.sub(lambda m: m[0].replace("|", "\0"), source) if "|" in source else source
        )
    before = len(state.tokens)
    try:
        state.src = state.env["tex_table"]
        return table(state, start, end, silent)
    finally:
        state.src = source
        for token in state.tokens[before:]:
            if token.type == "inline":
                token.content = token.content.replace("\0", "|")


def render_tex(tokens, idx, options, env):
    token = tokens[idx]
    env["has_math"] = True
    tag = "div" if token.block else "span"
    mode = "display" if token.markup in DISPLAY else "inline"
    if token.type == "fence":
        mode = "fence"
    # Keep the literal delimited source as the fallback for invalid expressions.
    return f'<{tag} data-folio-tex="{mode}">{escape(token.content)}</{tag}>'


def markdown_parser() -> MarkdownIt:
    md = MarkdownIt("commonmark").enable(["table", "strikethrough"])
    md.inline.ruler.before("escape", "tex", inline_math)
    md.block.ruler.before("fence", "tex", block_math, {"alt": ["paragraph"]})
    md.block.ruler.at("table", math_table, {"alt": ["paragraph", "reference"]})
    md.renderer.rules["tex"] = render_tex
    fence = md.renderer.rules["fence"]

    def render_fence(tokens, idx, options, env):
        rule = render_tex if tokens[idx].info.strip() == "math" else fence
        return rule(tokens, idx, options, env)

    md.renderer.rules["fence"] = render_fence
    return md
