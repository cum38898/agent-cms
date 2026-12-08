import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { changedFiles, checkedEntry, sources, walkFiles } from './files.mjs';
import { History } from './history.mjs';

export function readTheme(root) {
  const dir = join(root, 'theme');
  const manifest = JSON.parse(readFileSync(checkedEntry(dir, 'theme.json'), 'utf8').replace(/^\uFEFF/, ''));
  if (typeof manifest.name !== 'string' || !manifest.name.trim() || !manifest.build) throw new Error('theme/theme.json に name と build を指定してください。');
  return {
    name: manifest.name,
    build: checkedEntry(dir, manifest.build),
    preview: manifest.preview ? checkedEntry(dir, manifest.preview) : null,
    functions: manifest.functions ? checkedEntry(dir, manifest.functions, true) : null,
  };
}

export function linkedSite(root) {
  const file = join(root, '.netlify', 'state.json');
  if (!existsSync(file)) return null;
  const { siteId } = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  if (typeof siteId !== 'string' || !siteId.trim()) throw new Error('Netlify の接続情報にサイトIDがありません。connect で接続先を確認してください。');
  return siteId;
}

export async function render(root, output, theme = readTheme(root)) {
  const { default: build } = await import(pathToFileURL(theme.build).href);
  if (typeof build !== 'function') throw new Error('テーマの build は default 関数をエクスポートしてください。');
  await build({ root, output });
  let count = 0;
  walkFiles(output, () => count++);
  if (!count && !theme.functions) throw new Error('テーマが公開用ファイルを生成しませんでした。');
}

export function withHistory(root, action) {
  return new History(root).transaction(action);
}

export function status(root, history) {
  const revision = history.revision();
  return {
    project: root,
    theme: readTheme(root).name,
    revision: revision?.id ?? null,
    changed: changedFiles(revision?.files ?? {}, sources(root)),
    output: join(root, 'public'),
    siteId: linkedSite(root),
    published: JSON.parse(history.get('published') ?? 'null'),
  };
}

export async function buildSite(root, history, label, { initializeOnly = false } = {}) {
  const current = history.head();
  if (initializeOnly && current) return status(root, history);
  const output = join(root, 'public');
  if (!current && existsSync(output) && readdirSync(output).length) {
    throw new Error('初期化前から public にファイルがあります。元のファイルを保管してから初期化してください。');
  }
  const before = sources(root);
  const stage = history.startWork();
  await render(root, stage);
  if (changedFiles(before, sources(root)).length) throw new Error('作成中に編集元が変わりました。もう一度ビルドしてください。');
  history.capture(label);
  history.installOutput();
  return status(root, history);
}

export async function restore(root, history, id) {
  const current = history.revision();
  if (!current) throw new Error('復元する履歴がありません。先に init を実行してください。');
  const dirty = changedFiles(current.files, sources(root)).length > 0;
  const target = id ?? (dirty ? current.id : current.parent);
  if (!target) throw new Error('これが最初の版です。');
  const revision = history.revision(target);
  if (dirty) history.capture('復元直前の編集');
  const stage = history.startWork(true);
  history.apply(revision);
  await render(root, stage);
  if (changedFiles(revision.files, sources(root)).length) throw new Error('復元中に編集元が変わりました。');
  history.installOutput();
  return status(root, history);
}
