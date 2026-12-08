import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkedEntry, childPath, walkFiles } from './files.mjs';
import { checkContent } from './mobile/state.mjs';

const runtime = fileURLToPath(new URL('./mobile/', import.meta.url));
const readJson = file => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

export function mobileTheme(root) {
  const themeDir = join(root, 'theme');
  const { name, mobile } = readJson(checkedEntry(themeDir, 'theme.json'));
  if (!mobile) throw new Error('このテーマにはスマホ用の編集元と表示方法が登録されていません。');
  const { pages, guide = '' } = mobile;
  if (typeof guide !== 'string' || !Array.isArray(pages) || !pages.length || new Set(pages).size !== pages.length ||
      pages.some(p => typeof p !== 'string' || !/^\/(?:[\w./~-]*)$/.test(p) || p.includes('//') || /(?:^|\/)\.{1,2}(?:\/|$)/.test(p) || /^\/(mcp|cms-preview|\.netlify)(\/|$)/.test(p))) {
    throw new Error('theme.json の mobile.pages に公開するページの絶対パスを指定してください。');
  }
  return { theme: name, pages, guide, render: checkedEntry(themeDir, mobile.render), source: checkedEntry(join(root, 'content'), mobile.content) };
}

export function readMobileSource(root) { return readJson(mobileTheme(root).source); }

function importPath(from, to) {
  const path = relative(dirname(from), to).split(sep).join('/');
  return JSON.stringify(path.startsWith('.') ? path : `./${path}`);
}

// Include only server modules, never the owner's credential or local history. The original theme files stay editable.
export async function stageMobile(upload, themeFunctions, activation, siteId, readPreviousAsset) {
  const dir = join(upload, 'cms', 'mobile');
  mkdirSync(dir, { recursive: true });
  for (const name of ['deployment.mjs', 'content.mjs', 'state.mjs', 'blob-store.mjs']) copyFileSync(join(runtime,name), join(dir,name));
  if (!activation) return themeFunctions;
  const descriptor = mobileTheme(upload);
  const { default: renderer, contentAssets } = await import(pathToFileURL(descriptor.render).href);
  const output = join(upload, 'public');
  // Existing live content can still be served between deploying a new design and committing its new text.
  if (activation.previousContent && contentAssets) {
    for (const asset of await contentAssets(activation.previousContent)) {
      const target = childPath(output, asset.output);
      if (existsSync(target)) continue;
      const sourceDir = join(upload, 'content');
      const source = childPath(sourceDir, asset.source);
      const bytes = existsSync(source) ? readFileSync(checkedEntry(sourceDir, asset.source)) : readPreviousAsset?.('content/' + asset.source);
      if (!bytes) throw new Error(`公開中の原稿が使うファイルを確認してください (${asset.source})。`);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
  }
  const assets = [];
  walkFiles(output, name => { if (!descriptor.pages.includes('/' + name)) assets.push('/' + name); });
  const seed = { content: readJson(descriptor.source), theme: descriptor.theme, guide: descriptor.guide };
  checkContent(seed.content);
  const config = { siteId, keyHash: activation.keyHash, pages: descriptor.pages, assets, seed };
  for (const path of descriptor.pages) {
    const html = await renderer(seed.content, { path, preview: false, assets });
    if (typeof html !== 'string' || !html.trim()) throw new Error(`スマホ用表示を生成できません (${path})`);
    // Validate the live content with the new design before replacing a previous deployment.
    if (activation.previousContent) await renderer(activation.previousContent, { path, preview: false, assets });
  }
  writeFileSync(join(dir,'deployment.mjs'), `export default JSON.parse(${JSON.stringify(JSON.stringify(config))});\n`);
  for (const name of ['http.mjs','mcp.mjs','provider.mjs','package.json','package-lock.json']) copyFileSync(join(runtime,name), join(dir,name));
  const functions = themeFunctions ?? join(upload, 'theme', 'cms-functions');
  mkdirSync(functions, { recursive: true });
  const entry = join(functions, 'claude-site-mobile.mjs');
  if (existsSync(entry)) throw new Error('claude-site-mobile.mjs はスマホ用公開関数の名前です。テーマの関数に別の名前を使用してください。');
  const paths = ['/mcp','/cms-preview/:token',...descriptor.pages];
  writeFileSync(entry, [
    `import configData from ${importPath(entry, join(dir,'deployment.mjs'))};`,
    `import { serveMobile } from ${importPath(entry, join(dir,'http.mjs'))};`,
    `import * as sdk from ${importPath(entry, join(dir,'provider.mjs'))};`,
    `import render from ${importPath(entry, descriptor.render)};`,
    'export default (request, context) => serveMobile(request, context, { config: configData, render, sdk });',
    `export const config = { path: ${JSON.stringify(paths)}, preferStatic: false };`,
    '',
  ].join('\n'));
  return functions;
}
