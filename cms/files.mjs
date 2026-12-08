import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

export const sourceDirs = ['content', 'theme'];
const ignored = new Set(['.git', 'node_modules', '.DS_Store', 'Thumbs.db', '.env']);

function localOnly(name) {
  return ignored.has(name) || name.startsWith('.env.');
}

export function childPath(base, relative) {
  if (typeof relative !== 'string' || relative.split('/').some(p => !p || p === '.' || p === '..' || /[\\:\0]/.test(p))) {
    throw new Error(`フォルダ内の相対パスを指定してください (${relative})`);
  }
  return join(base, ...relative.split('/'));
}

export function checkedEntry(base, relative, directory = false) {
  const file = childPath(base, relative);
  const realBase = realpathSync(base);
  const actual = realpathSync(file);
  if (!actual.startsWith(realBase + sep) || actual !== resolve(realBase, relative) ||
      !(directory ? lstatSync(actual).isDirectory() : lstatSync(actual).isFile())) {
    throw new Error(`テーマ内の${directory ? 'フォルダ' : 'ファイル'}を指定してください (${relative})`);
  }
  return actual;
}

export function walkFiles(directory, visit, prefix = '', editable = false) {
  if (!lstatSync(directory).isDirectory()) throw new Error(`通常のフォルダが必要です (${directory})`);
  const entries = readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  for (const entry of entries) {
    if (editable && localOnly(entry.name)) continue;
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    const file = childPath(directory, entry.name);
    if (entry.isDirectory()) walkFiles(file, visit, relative, editable);
    else if (entry.isFile()) visit(relative, file);
    else throw new Error(`通常のファイルを使用してください (${relative})`);
  }
}

export function sources(root, onFile) {
  const result = Object.create(null);
  for (const dir of sourceDirs) {
    const base = join(root, dir);
    if (!existsSync(base)) continue;
    walkFiles(base, (relative, file) => {
      const bytes = readFileSync(file);
      const hash = createHash('sha256').update(bytes).digest('hex');
      result[relative] = hash;
      onFile?.(relative, hash, bytes);
    }, dir, true);
  }
  return result;
}

export function changedFiles(before, after) {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(file => before[file] !== after[file]).sort();
}

export function writeAtomic(target, bytes) {
  mkdirSync(dirname(target), { recursive: true });
  const temp = join(dirname(target), `.cms-writing-${randomUUID()}`);
  try {
    writeFileSync(temp, bytes, { flag: 'wx' });
    renameSync(temp, target);
  } finally {
    if (existsSync(temp)) unlinkSync(temp);
  }
}

// Only tracked source files are reconciled. Dependencies, credentials and runtime records keep their own lifecycle.
export function applySources(root, desired, read) {
  const current = sources(root);
  for (const relative of Object.keys(desired)) {
    if (!sourceDirs.includes(relative.split('/')[0]) || relative.split('/').some(localOnly)) throw new Error(`無効な履歴パス (${relative})`);
    childPath(root, relative);
  }
  for (const relative of Object.keys(current).filter(name => !(name in desired)).reverse()) {
    const file = childPath(root, relative);
    unlinkSync(file);
    let parent = dirname(file);
    const base = join(root, relative.split('/')[0]);
    while (parent !== base && !readdirSync(parent).length) {
      rmdirSync(parent);
      parent = dirname(parent);
    }
  }
  for (const [relative, hash] of Object.entries(desired)) {
    if (current[relative] === hash) continue;
    const file = childPath(root, relative);
    if (existsSync(file) && lstatSync(file).isDirectory()) rmdirSync(file);
    writeAtomic(file, read(relative, hash));
  }
}
