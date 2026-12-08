#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { buildSite, linkedSite, restore, status, withHistory } from './site.mjs';
import { connect, login, netlify, publish } from './netlify.mjs';
import { preview } from './preview.mjs';
import { enableMobile, mobileStatus, rotateMobile, setupMobile } from './mobile-owner.mjs';
import { compareMobile, prepareMobilePublish, pullMobile, resumeMobilePublish } from './mobile-sync.mjs';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const usage = `node cms/cli.mjs <操作>
  init                         初回の見本を作り、最初の版を保存
  status                       サイト・公開先・未記録の変更を確認
  build [--message 説明]       編集元から公開用ファイルを作って履歴に保存
  preview [--port 4173]        ローカルで更新後のサイトを表示
  history                      版の一覧と現在の版を確認
  restore <版番号> / undo       編集元と見本を復元
  login [--check チケット]     本人名義のNetlifyへの接続許可を取得・確認
  teams                        接続できるNetlifyチームを確認
  connect --id サイトID        既存のNetlifyサイトに接続
  connect --new 名前 --team チーム  指定チームでサイトを作成して接続
  publish [--message 説明]     接続済みサイトに最新版を公開し、本番URLを確認
  mobile enable / status       スマホ編集を準備する・接続状態を確認する
  mobile setup / rotate        本人用の接続案内を生成する・接続キーを交換する
  mobile compare / pull        クラウドの原稿と比較する・PCに取り込む
  mobile pull --save-local     PCの編集を履歴に保管してクラウド版を取り込む
  mobile resume                公開後の接続・原稿の同期を再確認する`;

function mobile([command, ...args]) {
  const { values } = parseArgs({ args, options: command === 'pull' ? { 'save-local': { type: 'boolean' } } : {} });
  switch (command) {
    case 'enable': return withHistory(root, h => enableMobile(root, h));
    case 'status': return withHistory(root, mobileStatus);
    case 'setup': return withHistory(root, h => setupMobile(root, h));
    case 'rotate': return withHistory(root, h => rotateMobile(root, h));
    case 'compare': return withHistory(root, h => compareMobile(root, h));
    case 'pull': return withHistory(root, h => pullMobile(root, h, { saveLocal: values['save-local'] }));
    case 'resume': return withHistory(root, h => resumeMobilePublish(root, h));
    default: throw new Error('mobile の操作を指定してください。\n' + usage);
  }
}

async function main([command, ...args]) {
  if (!command || ['help', '--help', '-h'].includes(command)) { console.log(usage); return; }
  if (command === 'mobile') return mobile(args);
  const flags = { build: ['message'], publish: ['message'], preview: ['port'], connect: ['id', 'new', 'team'], login: ['check'] };
  const options = Object.fromEntries((flags[command] ?? []).map(name => [name, { type: 'string' }]));
  const { values, positionals } = parseArgs({ args, options, allowPositionals: command === 'restore' });
  switch (command) {
    case 'init': return withHistory(root, h => buildSite(root, h, '最初の見本', { initializeOnly: true }));
    case 'status': return withHistory(root, h => ({ ...status(root, h), mobile: mobileStatus(h) }));
    case 'history': return withHistory(root, h => ({ current: h.head(), versions: h.list() }));
    case 'build': return withHistory(root, h => buildSite(root, h, values.message ?? 'サイトの編集'));
    case 'restore': {
      if (positionals.length !== 1 || !/^[1-9]\d*$/.test(positionals[0])) throw new Error('restore <版番号> を指定してください。');
      return withHistory(root, h => restore(root, h, Number(positionals[0])));
    }
    case 'undo': return withHistory(root, h => restore(root, h));
    case 'preview': {
      const port = Number(values.port ?? 4173);
      if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('ポート番号は0～65535で指定してください。');
      const site = await withHistory(root, h => buildSite(root, h, 'プレビューした変更'));
      const { url } = await preview(root, port);
      return { url, revision: site.revision };
    }
    case 'login': return withHistory(root, h => login(root, h, values.check));
    case 'teams': return JSON.parse(await netlify(['teams:list', '--json'], root));
    case 'connect': return withHistory(root, h => connect(root, h, { id: values.id, name: values.new, team: values.team }));
    case 'publish': {
      if (!linkedSite(root)) throw new Error('公開先が未接続です。先に connect を実行してください。');
      const mobilePlan = await withHistory(root, h => prepareMobilePublish(root, h));
      const site = await withHistory(root, h => buildSite(root, h, values.message ?? '公開する変更'));
      return withHistory(root, h => publish(root, h, site.revision, { mobilePlan }));
    }
    default: throw new Error(`不明な操作「${command}」です。\n${usage}`);
  }
}

try {
  const result = await main(process.argv.slice(2));
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(`CMS: ${error.message}`);
  process.exitCode = 1;
}
