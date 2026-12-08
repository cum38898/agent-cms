"""Generate the storefront's theme specification from the root THEME-SPEC.md.

Install: python -m pip install -r tools/requirements-pages.txt
Generate: python tools/build-pages.py
"""

from html import escape
from pathlib import Path
import posixpath
import re
from urllib.parse import quote, unquote, urlsplit, urlunsplit

from markdown_it import MarkdownIt


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "THEME-SPEC.md"
OUTPUT = ROOT / "docs" / "theme-spec" / "index.html"
GITHUB = "https://github.com/cum38898/agent-cms"
DISTRIBUTION_SITE = "https://themes.cum38898.info/agent-cms/"


def inline_text(tokens):
    """Extract readable text from inline markup for the title and contents."""
    parts = []
    for token in tokens:
        if token.type in {"text", "code_inline", "image"}:
            parts.append(token.content)
        elif token.type in {"softbreak", "hardbreak"}:
            parts.append(" ")
    return "".join(parts)


def repo_url(value):
    """Point Markdown links to repository files outside the published site."""
    target = urlsplit(value)
    if target.scheme or target.netloc or not target.path or target.path.startswith("/"):
        return value
    path = posixpath.normpath(unquote(target.path))
    if path == SOURCE.name:
        return urlunsplit(("", "", "./", target.query, target.fragment))
    return urlunsplit(("https", "github.com", f"/cum38898/agent-cms/blob/main/{quote(path)}", target.query, target.fragment))


def build_page(source):
    markdown = MarkdownIt("commonmark", {"html": False}).enable("table")
    document = markdown.parse(source)
    if not document or document[0].type != "heading_open" or document[0].tag != "h1":
        raise ValueError("THEME-SPEC.md must begin with a level-one heading.")

    title = inline_text(document[1].children)
    document[0].attrSet("class", "spec-title")
    title_html = markdown.renderer.render(document[:3], markdown.options, {}).strip()
    body = document[3:]
    section_ids = {"main", "contents-label"}
    contents = []
    for index, token in enumerate(body):
        if token.type == "heading_open":
            label = inline_text(body[index + 1].children)
            base = re.sub(r"[^\w\- ]", "", label.lower()).replace(" ", "-").strip("-") or "section"
            anchor = base
            duplicate = 1
            while anchor in section_ids:
                anchor = f"{base}-{duplicate}"
                duplicate += 1
            token.attrSet("id", anchor)
            section_ids.add(anchor)
            if token.tag == "h2":
                contents.append(f'          <li><a href="#{escape(anchor)}">{escape(label)}</a></li>')
        if token.type == "th_open":
            token.attrSet("scope", "col")
        for child in token.children or []:
            if child.type == "link_open":
                child.attrSet("href", repo_url(child.attrGet("href")))

    if not contents:
        raise ValueError("THEME-SPEC.md must contain level-two headings for the table of contents.")

    toc = "\n".join(contents)
    article = markdown.renderer.render(body, markdown.options, {})
    return f'''<!doctype html>
<!-- Generated from THEME-SPEC.md by tools/build-pages.py. -->
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="description" content="38898 Agent CMSのテーマ仕様。テーマの構成、ビルド、ローカルプレビュー、Netlifyへの公開、スマートフォン編集の実装を説明します。">
  <link rel="canonical" href="{DISTRIBUTION_SITE}theme-spec/">
  <link rel="stylesheet" href="../site.css">
  <link rel="icon" href="data:,">
  <title>{escape(title)} | 38898 Agent CMS</title>
</head>
<body>
  <a class="skip-link" href="#main">本文へ移動</a>
  <header class="site-header">
    <div class="shell header-inner">
      <a class="wordmark" href="../">38898 Agent CMS</a>
      <nav aria-label="サイトの案内">
        <a href="../#start">使い方</a>
        <a href="./" aria-current="page">テーマ仕様</a>
        <a href="{GITHUB}">GitHub</a>
      </nav>
    </div>
  </header>
  <main class="shell spec-page" id="main" tabindex="-1">
    {title_html}
    <div class="spec-layout">
      <nav class="spec-toc" aria-labelledby="contents-label">
        <p id="contents-label">目次</p>
        <ul>
{toc}
        </ul>
      </nav>
      <article class="spec-content" aria-label="仕様本文">
{article}        <p class="spec-source"><a href="{GITHUB}/blob/main/THEME-SPEC.md">GitHubでMarkdown原文を読む</a></p>
      </article>
    </div>
  </main>
  <footer class="site-footer">
    <div class="shell footer-inner"><a href="../">38898 Agent CMSの配布ページ</a></div>
  </footer>
</body>
</html>
'''


def main():
    page = build_page(SOURCE.read_text(encoding="utf-8"))
    OUTPUT.parent.mkdir(parents=True, exist_ok=True)
    OUTPUT.write_text(page, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
