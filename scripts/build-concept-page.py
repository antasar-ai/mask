"""Render docs/CONCEPT.md into a shareable page: dist/concept/index.html plus the clickdummy.

Usage: python3 scripts/build-concept-page.py   (needs pandoc on PATH)
"""
import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "dist" / "concept"


def replace_exactly(text: str, pattern: str, repl: str, expected: int) -> str:
    new, count = re.subn(pattern, repl, text)
    if count != expected:
        raise SystemExit(f"expected {expected} match(es) for {pattern!r}, found {count}")
    return new


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    html = subprocess.run(
        ["pandoc", str(ROOT / "docs/CONCEPT.md"), "-f", "gfm", "--standalone",
         "--template", str(ROOT / "docs/page-template.html"),
         "--toc", "--toc-depth=2", "-M", "title=antasar Mask concept"],
        check=True, capture_output=True, text=True,
    ).stdout

    # Inline the diagram so it follows the page's light and dark theme
    svg = (ROOT / "docs/architecture.svg").read_text()
    html = replace_exactly(html, r'<img src="architecture\.svg"[^>]*>', lambda _m: svg, 1)
    # The prototype sits next to index.html in the published page
    html = replace_exactly(html, r'href="\.\./prototype/clickdummy\.html"', 'href="clickdummy.html"', 1)
    # Wide tables scroll on their own instead of widening the page
    html = html.replace("<table>", '<div class="tw"><table>').replace("</table>", "</table></div>")

    (OUT / "index.html").write_text(html)
    shutil.copy(ROOT / "prototype/clickdummy.html", OUT / "clickdummy.html")
    print(f"wrote {OUT / 'index.html'} and clickdummy.html")


if __name__ == "__main__":
    main()
