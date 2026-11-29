"""Read the brain's lists the way CommonMark does, for the site build.

The brain is written for CommonMark renderers: a list can start on the line
right after a paragraph, and an item is nested when it is indented at least as
far as its parent's text, so 2, 3 or 4 spaces all work. Python-Markdown, which
MkDocs uses, follows older rules: a list needs a blank line before it, and every
nesting level is exactly 4 spaces. Without help, a list under a paragraph shows
as literal "- " text, and 2-space nesting comes out flat.

This preprocessor rewrites only list lines and the lines that belong to them:
it works out each item's depth by CommonMark's rule, re-indents it to 4 spaces
per level, and adds the blank line Python-Markdown needs where a list starts
under a paragraph. Everything outside lists, and code fences anywhere, is left
as written. Notes themselves are never changed; this runs only in the build.
"""

from __future__ import annotations

import re

from markdown.extensions import Extension
from markdown.preprocessors import Preprocessor

TAB = 4  # Python-Markdown's nesting step

_MARKER = re.compile(r"^( *)([-*+]|(\d{1,9})[.)])( +|$)(.*)$")
_FENCE = re.compile(r"^ *(`{3,}|~{3,})")
_QUOTE = re.compile(r"^> ?")
_RULE = re.compile(r"^ {0,3}([-*_])( *\1){2,} *$")
# Lines that end a list instead of continuing its last item's paragraph.
_BLOCK = re.compile(r"^ {0,3}(#{1,6}( |$)|>|\||`{3,}|~{3,}|<)")


class _Item:
    __slots__ = ("src", "dst", "ordered")

    def __init__(self, src: int, dst: int, ordered: bool):
        self.src = src  # column where this item's text starts, as written
        self.dst = dst  # column its text must start at for Python-Markdown
        self.ordered = ordered


def _indent(line: str) -> int:
    return len(line) - len(line.lstrip(" "))


def _closes(line: str, chars: str) -> bool:
    text = line.strip()
    return text.startswith(chars) and set(text) == {chars[0]}


def normalize(lines: list[str]) -> list[str]:
    """Rewrite lists; a blockquote's lines (starting ">") are done on their own."""
    out: list[str] = []
    rest: list[str] = []
    quote: list[str] = []
    fence = None  # the open top-level fence's characters, if any

    def flush() -> None:
        out.extend(_lists(rest))
        if quote:
            inner = normalize([_QUOTE.sub("", q) for q in quote])
            out.extend(("> " + q).rstrip() for q in inner)
        rest.clear()
        quote.clear()

    for line in lines:
        if fence is None and line.startswith(">"):
            quote.append(line)
            continue
        if quote:
            flush()
            if _MARKER.match(line) or _BLOCK.match(line):
                out.append("")  # a list or heading ends the quote, not continues it
        rest.append(line)
        f = _FENCE.match(line)
        if fence is None and f:
            fence = f.group(1)
        elif fence is not None and _closes(line, fence):
            fence = None
    flush()
    return out


def _lists(lines: list[str]) -> list[str]:
    out: list[str] = []
    stack: list[_Item] = []
    fence: tuple[str, int, int] | None = None  # (fence chars, src col, dst col)
    prev = "blank"  # blank | item | text (item's own paragraph) | para (other block)
    # Python-Markdown hands a run of lines that follows a blank line, and starts
    # indented, wholly to the item at that indent; a less indented line inside
    # the run would be swallowed by it. So such a line gets a blank line first.
    run: int | None = None  # output indent of the run's first line in a list

    def emit(text: str) -> None:
        nonlocal run
        col = _indent(text)
        if run is None:
            run = col
        elif col < run:
            if out and out[-1]:
                out.append("")
            run = col
        out.append(text)

    for line in lines:
        if fence is not None:
            chars, src, dst = fence
            have = min(_indent(line), src)
            out.append(" " * dst + line[have:] if line.strip() else "")
            run = run if run is not None else dst
            if _closes(line, chars):
                fence = None
            prev = "para"
            continue

        if not line.strip():
            out.append("")
            prev = "blank"
            run = None
            continue

        indent = _indent(line)
        m = None if _RULE.match(line) else _MARKER.match(line)
        if m and not m.group(5) and prev not in ("blank", "item"):
            m = None  # an empty item can't interrupt a paragraph
        if m and not stack:
            if indent >= TAB:
                m = None  # indented code, or a paragraph's continuation
            elif prev != "blank" and m.group(3) and int(m.group(3)) != 1:
                m = None  # "2026. Then ..." wrapped mid-paragraph is not a list

        if stack and not m and prev == "blank" and indent < stack[0].src:
            stack = []  # unindented text after a blank line ends the list

        if m:
            sibling = None
            while stack and indent < stack[-1].src:
                sibling = stack.pop()
            ordered = m.group(3) is not None
            if prev != "blank" and (
                prev == "para"
                or not stack
                and sibling is None
                or sibling is not None
                and sibling.ordered != ordered
            ):
                # Python-Markdown needs a blank line before a list, including
                # where a numbered list follows a bulleted one or the reverse.
                out.append("")
                run = None
            marker, gap, text = m.group(2), m.group(4), m.group(5)
            width = len(gap) if 0 < len(gap) <= 4 and text else 1
            depth = len(stack)
            emit(" " * (TAB * depth) + marker + " " + text)
            stack.append(_Item(indent + len(marker) + width, TAB * (depth + 1), ordered))
            prev = "item"
            continue

        if not stack:
            run = None
            out.append(line)
            f = _FENCE.match(line)
            if f:
                fence = (f.group(1), indent, indent)
            prev = "para"
            continue

        owner = None
        for i in range(len(stack) - 1, -1, -1):
            if indent >= stack[i].src:
                owner = i
                break

        if owner is None:
            if _BLOCK.match(line):
                # A heading, quote, table or fence under an item ends the list.
                stack = []
                run = None
                out.append("")
                out.append(line)
                f = _FENCE.match(line)
                if f:
                    fence = (f.group(1), indent, indent)
                prev = "para"
                continue
            # A lazy continuation line of the last item's paragraph.
            emit(" " * stack[-1].dst + line.lstrip(" "))
            prev = "text" if prev in ("item", "text") else "para"
            continue

        if prev == "blank":
            del stack[owner + 1 :]
        item = stack[owner]
        emit(" " * (item.dst + indent - item.src) + line.lstrip(" "))
        f = _FENCE.match(line)
        if f:
            fence = (f.group(1), item.src, item.dst)
        prev = "text" if prev in ("item", "text") and owner == len(stack) - 1 else "para"

    return out


class _BrainLists(Preprocessor):
    def run(self, lines: list[str]) -> list[str]:
        return normalize(lines)


class BrainListsExtension(Extension):
    def extendMarkdown(self, md):  # noqa: N802 (Python-Markdown's name)
        # After whitespace normalisation (30) has expanded tabs, and before
        # fenced_code (25) has taken the top-level fences out.
        md.preprocessors.register(_BrainLists(md), "brain_lists", 27)


def makeExtension(**kwargs):  # noqa: N802 (Python-Markdown's entry point)
    return BrainListsExtension(**kwargs)
