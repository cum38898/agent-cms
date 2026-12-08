# 38898 Agent CMS

Claudeとの会話でサイトを作成・更新し、サイト所有者のNetlifyに公開するためのCMSです。CMS本体は無料で、デザイン、原稿の構成、予約受付などの機能をテーマごとに作れます。

[CMS本体をダウンロード](https://themes.cum38898.info/tools/agent-cms/agent-cms.zip) · [配布ページ](https://themes.cum38898.info/agent-cms/) · [GitHub Releases](https://github.com/cum38898/agent-cms/releases)

## サイトを始める

1. 配布ZIPを展開し、使いたいテーマの `theme/` と初期原稿の `content/` を `cms/` と同じ階層に置きます。自分でテーマを作る場合は、制作仕様の最小例から始められます。
2. Claude Desktopでそのフォルダを開き、「このサイトを手元でプレビューして」と頼みます。Windowsではランチャーが必要に応じてNode.jsを用意します。macOSとLinuxではNode.js 24以上を使います。
3. 変更を確認して「自分のNetlifyに公開して」と頼み、初回のNetlify認証を済ませます。公開後も原稿とデザインを同じフォルダで編集できます。

手動で試す場合は、Windowsでは `./cms.ps1 init`、続けて `./cms.ps1 preview` を実行します。macOS・Linuxでは `node cms/cli.mjs init`、`node cms/cli.mjs preview` を使います。公開を行うタイミングは店主が決めます。[運用手順](CLAUDE.md)

## テーマを作る

テーマ作者が画面・原稿・追加機能を決めます。ビルド用モジュールとマニフェストから始め、プレビュー用API、Netlify Functions、スマホのClaudeからの下書き・確認・公開を必要に応じて加えられます。配布サイトに仕様全文と動く最小例を掲載しています。[テーマ制作仕様](https://themes.cum38898.info/agent-cms/theme-spec/) · [仕様の原文](THEME-SPEC.md) · [スマートフォン接続](MOBILE.md)

## ソースからの検証と配布

ソースコードを取得した場合は、リポジトリのルートで `npm ci --prefix cms/mobile`、続けて `node --test` を実行してCMSを検証できます。テストにはNode.js 24以上を使います。配布ZIPは `python tools/package.py` で `dist/agent-cms.zip` に作成します。使用したソースは各リリースのタグから取得できます。[リリース一覧](https://github.com/cum38898/agent-cms/releases)

テーマ仕様の原文を更新したときは、初回に `python -m pip install -r tools/requirements-pages.txt`、続けて `python tools/build-pages.py` を実行します。販売サイトの `/agent-cms/` に設置する配布ページと仕様の原本は `docs/` にあります。

## ライセンス

38898 Agent CMSの独自コード、公開文書、仕様内の作例はCC0 1.0 Universalで配布します。テーマ作者は、ご自身が作成したテーマの配布条件や販売価格を決められます。[CC0全文](LICENSE) · [適用範囲と外部ソフトウェア](LICENSE-SCOPE.md)
