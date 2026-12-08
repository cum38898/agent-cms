# テーマ制作仕様

38898 Agent CMS のテーマは、デザイン、原稿の形式、原稿からページを作る処理を定義します。CMS本体が、初期化、ローカルプレビュー、変更履歴、復元、利用者のNetlifyへの公開を担当します。テーマには、予約フォームなどの公開関数や、スマートフォンのClaudeから編集できるページも追加できます。

## ファイルの配置と配布

CMS本体を展開したサイトフォルダに、テーマ作者が用意した `theme/` と、テーマが使う初期原稿の `content/` を置きます。各パスはサイトフォルダを起点とします。

| 場所 | 内容 |
| --- | --- |
| `theme/theme.json` | 必須のマニフェスト |
| `theme/` | ビルドモジュール、テンプレート、CSS、テーマ独自の関数など |
| `content/` | 編集する初期原稿や画像。配置、形式、項目名はテーマが決めます |
| `theme/CLAUDE.md` | Claudeが利用者の依頼を反映するためのテーマ別手順。原稿の場所、変更できる項目、値の例、依存関係の準備、確認方法を記載できます |
| `public/` | CMSがビルドで生成する公開用ファイル |

テーマ単体の配布ZIPには `theme/` と必要な `content/` を収録すると、利用者がCMS本体の直下に展開できます。Node.js 24以上を使用します。ローカルのビルドやプレビューにnpm依存がある場合は、`theme/package.json` と必要に応じてロックファイルを同梱し、`npm ci` または `npm install` を `theme/` で実行する手順を案内します。CMS本体はローカルの `init`、`build`、`preview` でテーマの依存を自動インストールしません。

配布物は編集元と初期素材から作ります。`public/` は初期化時に生成します。`.cms/` の作業履歴・実行データ・接続キー、`.netlify/` のサイトの紐付け、`.cms-tools/` のローカルツール、`node_modules/`、`.env` などは作業環境側で管理します。`content/` と `theme/` は履歴の対象になるため、そこに秘密値や利用者の実データを埋め込まず、デモ用の素材で配布します。

CMS本体と、この仕様に掲載するオリジナルの例にはCC0 1.0を適用します。各テーマのコード、デザイン、原稿、画像等の利用条件は、そのテーマの配布者が採用する別のライセンスに従います。ライブラリや素材の持ち込みには、それぞれのライセンスが適用されます。

## `theme/theme.json`

UTF-8のJSONファイルに、次の項目を指定します。

| 項目 | 必須 | 値 |
| --- | --- | --- |
| `name` | はい | 空白だけではないテーマ名。`status` などに表示されます |
| `build` | はい | ビルド用ESモジュールへの相対パス |
| `preview` | 任意 | ローカルのリクエストを処理するESモジュールへの相対パス |
| `functions` | 任意 | 公開するNetlify Functionsのフォルダへの相対パス |
| `mobile` | 任意 | スマートフォンから編集する原稿と表示方法の指定 |

`build`、`preview`、`functions` は `theme/` を起点とし、区切り文字に `/` を使います。マニフェストとその参照先には、テーマ内に実在する通常のファイルまたはフォルダを指定します。絶対パス、`.`、`..`、シンボリックリンクは使用できません。

## ビルドと変更履歴

ビルド用ESモジュールは、`export default async function build({ root, output })` のように関数をデフォルトエクスポートします。`root` はサイトフォルダ、`output` は呼び出しごとにCMSが用意する空の一時フォルダです。`await` が完了するまでに、HTMLや画像など、公開してよいファイルを `output` に書き出します。公開関数を持たないテーマは最低1ファイルを生成します。出力には通常のファイルとフォルダを使います。

ビルドは `root` 下の編集元を読み、`output` に出力する処理として作ります。ビルド中に追跡対象の編集元が変わると処理が失敗します。CMSは正常に生成できた出力を `public/` へ入れ替えます。原稿の形式はテーマの自由です。たとえばテキスト、Markdown、JSON、またはテーマが読み取れる複数のファイルを使えます。

`init` は初期原稿とテーマから見本を生成し、最初の版を保存します。新規サイトの `public/` は未作成か空の状態にします。初期化済みのサイトで `init` を再実行すると、現在の状態を返します。`build`、`preview`、`publish` で編集元が変わっていれば、ビルドの成功時に新しい版を保存します。

`history` は版の一覧を、`status` は現在の版と未記録の変更を返します。`restore <版番号>` はその版の `content/` と `theme/` を戻し、ページを再生成します。`undo` は、未記録の変更がある場合は現在の保存済みの版を、変更がない場合は親の版を復元します。復元の直前に未記録の編集があれば、別の版に保存します。

履歴は `.cms/history.sqlite` に保存されます。追跡対象は `content/` と `theme/` の通常ファイルです。両フォルダ内の `.git`、`node_modules`、`.DS_Store`、`Thumbs.db`、`.env`、`.env.*` は除外されます。公開済みサイトへの反映には、復元後に改めて `publish` を実行します。予約の受付記録などの実行データは、テーマが原稿と別の保存先に持つことで復元の影響を受けずに保持できます。

## ローカルプレビューと公開関数

`preview` はビルドして `127.0.0.1` でプレビューを提供します。既定ポートは4173です。`preview --port 0` で空きポートを選びます。実行中のプレビューで静的ページを更新するには、別の端末で `build` を実行してから再読み込みします。プレビュー用モジュール自体を変更した場合は、サーバーを再起動します。

マニフェストの `preview` を使うと、静的配信の前にテーマ独自の処理を呼び出せます。`export default async function handle(request, { root, runtimeDir })` の形で、Web標準の `Request` を受け取ります。処理するURLには `Response` を返し、静的配信に渡す場合は `null` を返します。`runtimeDir` は `.cms/runtime` を指します。書き込みが必要な場合は、テーマ側でフォルダを用意し、予約のテストデータなどをここに保存できます。

本番にサーバー処理が必要なら、マニフェストの `functions` でNetlify Functionsのフォルダを指定します。たとえば `"functions": "functions"` を指定し、`theme/functions/` に関数を置きます。静的ページから使うAPIのURLを、Netlify Functionの `export const config = { path: '/api/example' }` と、ローカルの `preview` ハンドラーの両方で処理できます。

サイトは利用者本人のNetlifyアカウントに公開します。利用者本人が `login` で接続を許可し、`teams` で確認したチームに `connect --new <サイト名> --team <チーム>` でサイトを作成するか、`connect --id <サイトID>` で既存サイトに接続します。利用者の公開依頼を受けて `publish` を実行します。CMSは対象の版から公開作業用のコピーを作り、`public/` と指定されたFunctionsをデプロイします。公開関数を含む場合、CMSはコピー内の `theme/` にnpm依存をインストールします。`package-lock.json` があるときは `npm ci`、`package.json` だけの場合は `npm install` を使用します。`theme/netlify.toml` があればその版のファイルを公開作業時の設定に使い、省略時はサイト直下の共通設定を使います。[利用者とClaudeの操作手順](CLAUDE.md)

予約などの独自機能は、入力項目、受付条件、表示、API、データの保存先をテーマで決めます。たとえば、ローカルの受付デモは `runtimeDir` に保存し、本番の受付記録は利用者のNetlify Blobsに保存できます。定員を原稿に持たせる場合は、画面と受付APIが同じ公開版の原稿を使うように実装します。

## スマートフォンのClaudeからの編集

対応するテーマでは `theme/theme.json` に `mobile` を追加します。利用者は同じNetlifyサイトで `mobile enable`、`publish` を実行し、同期を確認してから `mobile setup` で接続案内を生成します。利用者本人がClaudeに登録する `/mcp` はHTTPSで到達できる必要があります。公開原稿、下書き、公開履歴は利用者のNetlify Blobsに保存されます。[接続とPCとの同期手順](MOBILE.md)

| `mobile` の項目 | 必須 | 値 |
| --- | --- | --- |
| `content` | はい | `content/` を起点とするUTF-8のJSONファイル。トップレベルはオブジェクトで、JSONにしたときUTF-8で512 KiB以内です |
| `render` | はい | `theme/` を起点とするHTMLレンダラーのESモジュール |
| `pages` | はい | 動的に配信するURLパスの配列。1件以上で重複なし。例 `["/", "/index.html"]` |
| `guide` | 任意 | Claudeが参照する原稿の編集案内。項目のJSON Pointer、値の形式、入力例などを文字列で記載します |

`mobile.content` と `mobile.render` は通常のファイルを指す相対パスです。`pages` は `/` で始め、続けて半角英数字、`_`、`.`、`/`、`~`、`-` が使えます。`//` や `.`・`..` の区間を含むパスは使えません。CMSは `/mcp`、`/cms-preview`、`/.netlify` と配下を予約しています。スマホ編集を有効にした公開では `claude-site-mobile.mjs` もCMSが使用します。トップを `/` と `/index.html` の両方で動的に表示するなら、両方を `pages` に含めます。

レンダラーは `export default async function render(content, { path, preview, assets })` の形で、指定された `path` の空でないHTML文字列を返します。同期関数でも動作します。`preview` は下書きを表示するときに `true` になります。`assets` は配信済みの静的ファイルのルート相対URLパスの配列です。原稿に配信済み画像を指定できる場合は、パスが `assets` に含まれることをテーマで確認します。

PCでの静的ビルドとスマホ対応ページで、同じ原稿を使って同じ内容が表示されるようにします。原稿をHTMLに埋め込むときは、その箇所に合ったエスケープを行います。テーマの条件に合わない原稿は、レンダラーで項目と直し方が分かるエラーにします。配信前は初期原稿を検証し、下書きの作成時と公開時には、各 `pages` のHTMLを現在のレンダラーで検証します。

下書きプレビューはリンクを知っている人が作成から7日間閲覧でき、スクリプト実行とフォーム送信は無効です。必要な情報はHTMLに出力し、画像やスタイルは `/assets/site.css` のようにルート相対パスで参照します。`preview` が `true` の場合は、たとえば予約フォームの代わりに受付条件だけを表示できます。スマホから変更できるのは指定したJSON原稿です。新しい画像の追加、テーマコードやレイアウトの変更はPCの作業フォルダで行います。

テーマを更新してデプロイするとき、新しいレンダラーは切り替え前の公開中の原稿も描画できる必要があります。その原稿が使う素材を切り替え時の配信に補うには、レンダラーのモジュールから `contentAssets(content)` を名前付きエクスポートし、`[{ source: 'images/banner.webp', output: 'assets/banner.webp' }]` のような配列を返します。`source` は `content/`、`output` は `public/` を起点とします。前の版への復元にも、現在のレンダラーでその原稿を扱えて、参照する素材が利用できることが必要です。

スマホ編集で予約条件も変える場合は、公開関数から `cms/mobile/content.mjs` の `publishedContent(context, fallback, { getStore, getDeployStore })` を呼ぶと、現在公開中の原稿を取得できます。`theme/functions/` 直下の関数からのインポート先は `../../cms/mobile/content.mjs` です。`context` はNetlifyから渡される関数コンテキスト、`fallback` は公開時に同梱する原稿、`getStore` と `getDeployStore` はテーマの依存に含めた `@netlify/blobs` から取得します。スマホ編集が有効なデプロイでは公開版を読み、有効化していない場合は `fallback` を返します。スマホ側の復元は過去の公開原稿を下書きにし、利用者が公開を依頼してから反映します。

## 動かせる最小例

CMS本体を新しいサイトフォルダに展開し、以下のファイルをUTF-8で作ります。追加のnpmパッケージは不要です。

### `theme/theme.json`

```json
{
  "name": "まちの掲示板",
  "build": "build.mjs"
}
```

### `content/notice.json`

```json
{
  "title": "まちの掲示板",
  "message": "次回の公園清掃は日曜日の朝9時からです。"
}
```

### `theme/page.mjs`

```js
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;' };

function escapeText(text) {
  return text.replace(/[&<>]/g, character => entities[character]);
}

export default function render(content) {
  for (const key of ['title', 'message']) {
    if (typeof content?.[key] !== 'string' || !content[key].trim()) {
      throw new Error(`${key} に空白以外の文字を入力してください。`);
    }
  }
  const title = escapeText(content.title);
  const message = escapeText(content.message);
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title}</title>
</head>
<body>
  <main>
    <h1>${title}</h1>
    <p>${message}</p>
  </main>
</body>
</html>`;
}
```

### `theme/build.mjs`

```js
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import render from './page.mjs';

export default async function build({ root, output }) {
  const text = await readFile(join(root, 'content', 'notice.json'), 'utf8');
  const content = JSON.parse(text.replace(/^\uFEFF/, ''));
  await writeFile(join(output, 'index.html'), render(content), 'utf8');
}
```

### `theme/CLAUDE.md`

```markdown
# まちの掲示板の編集

サイト名は `content/notice.json` の `title`、お知らせは `message` を編集します。どちらも空白以外の文字を含む文字列です。編集後はサイト直下の `CLAUDE.md` に沿ってプレビューし、表示を確認します。
```

サイトフォルダで操作します。Windowsなら以下の `node cms/cli.mjs` を `./cms.ps1` に置き換えられます。

1. `node cms/cli.mjs init` で最初の版を作成します。
2. `node cms/cli.mjs preview --port 0` で表示されたURLを開き、お知らせを確認します。
3. `message` の朝9時を朝10時に変更し、別の端末で `node cms/cli.mjs build --message "集合時刻を変更"` を実行します。ページを再読み込みすると朝10時に変わります。
4. `node cms/cli.mjs history` で初期版の番号が `1` であることを確認し、`node cms/cli.mjs restore 1` を実行します。ページを再読み込みすると朝9時に戻ります。プレビューは Ctrl+C で終了できます。

この例をスマホ編集に対応させるには、`theme/theme.json` を以下に置き換えます。静的ビルドとスマホの公開ページで同じ `page.mjs` がHTMLを生成します。

```json
{
  "name": "まちの掲示板",
  "build": "build.mjs",
  "mobile": {
    "content": "notice.json",
    "render": "page.mjs",
    "pages": ["/", "/index.html"],
    "guide": "サイト名は /title、お知らせは /message。どちらも空白以外の文字を含む文字列です。"
  }
}
```
