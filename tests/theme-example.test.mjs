import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../', import.meta.url));

test('the five files in the published specification make a working theme', async t => {
  const site = await mkdtemp(join(tmpdir(), 'agent-cms-spec-'));
  t.after(() => rm(site, { recursive: true, force: true }));
  await cp(join(root, 'cms'), join(site, 'cms'), { recursive: true, filter: path => basename(path) !== 'node_modules' });
  const spec = await readFile(join(root, 'THEME-SPEC.md'), 'utf8');
  const sources = new Map();
  const sections = /^### `((?:theme|content)\/[\w.-]+)`\r?\n\s*```\w*\r?\n([\s\S]*?)^```\s*$/gm;
  for (const match of spec.matchAll(sections)) sources.set(match[1], match[2]);
  assert.deepEqual([...sources.keys()].sort(),
    ['content/notice.json', 'theme/CLAUDE.md', 'theme/build.mjs', 'theme/page.mjs', 'theme/theme.json']);
  for (const [relative, bytes] of sources) {
    const file = join(site, relative);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  async function cli(...args) {
    const { stdout } = await run(process.execPath, [join(site, 'cms/cli.mjs'), ...args], { cwd: site });
    return JSON.parse(stdout);
  }
  assert.equal((await cli('init')).revision, 1);
  const source = join(site, 'content/notice.json');
  const output = join(site, 'public/index.html');
  const original = await readFile(output, 'utf8');
  const data = JSON.parse(await readFile(source, 'utf8'));
  assert.ok(original.includes(data.message));
  await writeFile(source, JSON.stringify({ ...data, message: 'Open <today>' }));
  assert.equal((await cli('build')).revision, 2);
  assert.ok((await readFile(output, 'utf8')).includes('Open &lt;today&gt;'));
  assert.equal((await cli('restore', '1')).revision, 1);
  assert.equal(await readFile(output, 'utf8'), original);
});
