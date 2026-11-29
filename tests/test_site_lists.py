"""site/brain_lists.py: the brain's CommonMark-style lists, rendered by
Python-Markdown the way a CommonMark renderer would show them."""

import re
import sys
from pathlib import Path

import markdown
import pytest

SITE = Path(__file__).parent.parent / "site"
sys.path.insert(0, str(SITE))


def render(src: str) -> str:
    md = markdown.Markdown(extensions=["sane_lists", "brain_lists", "tables", "fenced_code"])
    html = md.convert(src)
    return re.sub(r"\s+", "", html.replace("<p>", "").replace("</p>", ""))


def flat(html: str) -> str:
    return re.sub(r"\s+", "", html)


def test_a_list_right_under_a_paragraph_is_a_list():
    assert render("**Where it runs.** Options:\n- one\n- two\n") == flat(
        "<strong>Whereitruns.</strong>Options:<ul><li>one</li><li>two</li></ul>"
    )


@pytest.mark.parametrize("step", [2, 3, 4])
def test_items_nest_at_any_indent_past_the_parent_text(step):
    pad = " " * step
    src = f"- parent\n{pad}- child\n{pad}{pad}- grandchild\n- sibling\n"
    assert render(src) == flat(
        "<ul><li>parent<ul><li>child<ul><li>grandchild</li></ul></li></ul></li>"
        "<li>sibling</li></ul>"
    )


def test_numbered_items_nest_under_their_text():
    src = "1. first\n   - a\n   - b\n2. second\n10. tenth\n    - c\n"
    assert render(src) == flat(
        "<ol><li>first<ul><li>a</li><li>b</li></ul></li><li>second</li>"
        "<li>tenth<ul><li>c</li></ul></li></ol>"
    )


def test_a_numbered_list_then_a_bulleted_one_are_two_lists():
    src = "- options:\n  1. one\n  2. two\n  - but avoid this\n- next\n"
    assert render(src) == flat(
        "<ul><li>options:<ol><li>one</li><li>two</li></ol><ul><li>butavoidthis</li></ul>"
        "</li><li>next</li></ul>"
    )


def test_a_paragraph_inside_an_item_keeps_the_items_after_it():
    src = "1. order:\n   1. journal\n\n   **On replay:**\n   - compare\n2. next\n"
    assert render(src) == flat(
        "<ol><li>order:<ol><li>journal</li></ol><strong>Onreplay:</strong>"
        "<ul><li>compare</li></ul></li><li>next</li></ol>"
    )


def test_a_wrapped_item_line_stays_part_of_the_item():
    assert render("- a long item\n  that wraps\n  - child\n") == flat(
        "<ul><li>alongitemthatwraps<ul><li>child</li></ul></li></ul>"
    )


def test_a_number_starting_a_wrapped_line_is_not_a_list():
    assert render("It shipped in\n2026. Then more.\n") == flat("Itshippedin2026.Thenmore.")


def test_lists_inside_a_blockquote():
    assert render("> Note:\n> - a\n>   - b\n") == flat(
        "<blockquote>Note:<ul><li>a<ul><li>b</li></ul></li></ul></blockquote>"
    )


def test_a_list_right_after_a_blockquote_is_outside_it():
    assert render("> a quote\n- item\n") == flat(
        "<blockquote>aquote</blockquote><ul><li>item</li></ul>"
    )


def test_a_list_right_after_a_table_is_not_a_table_row():
    html = render("| a | b |\n|---|---|\n| 1 | 2 |\n- item\n")
    assert html.endswith(flat("</table><ul><li>item</li></ul>"))


def test_code_tables_and_text_outside_lists_are_untouched():
    src = (
        "Text - with a dash.\n\n"
        "```python\n- not a list\n  - nor this\n```\n\n"
        "    indented code\n    - not a list\n\n"
        "| a | b |\n|---|---|\n| 1 | 2 |\n"
    )
    plain = markdown.Markdown(extensions=["tables", "fenced_code"]).convert(src)
    assert render(src) == flat(plain.replace("<p>", "").replace("</p>", ""))


def test_a_heading_after_a_list_ends_it():
    assert render("- a\n## Next\n") == flat("<ul><li>a</li></ul><h2>Next</h2>")
