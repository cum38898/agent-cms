import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readMobile, setMobile } from '../cms/mobile-owner.mjs';
import { compareMobile, finishMobilePublish, mobileContentHash, prepareMobilePublish, pullMobile, resumeMobilePublish } from '../cms/mobile-sync.mjs';
import { withHistory } from '../cms/site.mjs';

const siteId = '00000000-0000-4000-8000-000000000001';
const oldKey = 'a'.repeat(64);
const newKey = 'b'.repeat(64);
const record = { siteId, url: 'https://cms.example', deployId: 'release-1' };
const initial = { name: 'Cafe', schedule: ['sat', 'sun'] };
const hash = mobileContentHash;

async function setup(t, { bound = true, rotating = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'cms-mobile-sync-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['theme', 'content', '.netlify']) mkdirSync(join(root, dir));
  const file = join(root, 'content', 'site.json');
  const write = content => writeFileSync(file, JSON.stringify(content));
  const read = () => JSON.parse(readFileSync(file));
  write(initial);
  writeFileSync(join(root, '.netlify/state.json'), JSON.stringify({ siteId }));
  writeFileSync(join(root, 'theme/theme.json'), JSON.stringify({
    name: 'sample', build: 'build.mjs', mobile: { content: 'site.json', render: 'build.mjs', pages: ['/'] },
  }));
  writeFileSync(join(root, 'theme/build.mjs'), [
    "import { readFileSync, writeFileSync } from 'node:fs';", "import { join } from 'node:path';",
    "export default ({root,output}) => {const data=JSON.parse(readFileSync(join(root,'content/site.json')));",
    "if (!data.name) throw new Error('name required'); writeFileSync(join(output,'index.html'), data.name);};",
  ].join('\n'));
  const transaction = fn => withHistory(root, h => fn(h));
  await transaction(h => {
    h.capture('original');
    setMobile(h, { enabled: true, keyHash: oldKey, ...(rotating ? { nextHash: newKey } : {}),
      endpoint: bound ? record.url + '/mcp' : null, siteId: bound ? siteId : null,
      synced: bound ? { revision: 'r1', hash: hash(initial) } : null });
  });
  const cloud = {
    content: structuredClone(initial), revision: 1, id: siteId, keyHash: oldKey, offline: false,
    createCount: 0, publishCount: 0, lostResponse: false, beforePublish: null,
    edit(content) { this.content = content; this.revision++; },
  };
  let draft, keyAttempts = [];
  const clientFactory = (targetRoot, config, keyHash) => {
    assert.equal(root, targetRoot);
    assert.equal(config.endpoint, record.url + '/mcp');
    keyAttempts.push(keyHash);
    return { async call(name, args) {
      if (cloud.offline) throw new Error('offline');
      if (keyHash !== cloud.keyHash) throw Object.assign(new Error('Unauthorized'), { status: 401 });
      if (name === 'get_site') return { content: structuredClone(cloud.content), revision: 'r' + cloud.revision, siteId: cloud.id };
      if (name === 'create_draft') {
        cloud.createCount++;
        assert.deepEqual(args.changes[0].path, '');
        assert.equal(args.changes[0].op, 'replace');
        draft = args;
        return { draftId: 'd' + cloud.createCount };
      }
      assert.equal(name, 'publish_draft');
      assert.equal(args.draftId, 'd' + cloud.createCount);
      if (cloud.beforePublish) cloud.beforePublish();
      if (draft.baseRevision !== 'r' + cloud.revision) throw Object.assign(new Error('conflict'), { code: 'CONFLICT' });
      cloud.edit(draft.changes[0].value);
      cloud.publishCount++;
      if (cloud.lostResponse) { cloud.lostResponse = false; throw new Error('response lost'); }
      return { revision: 'r' + cloud.revision };
    } };
  };
  const options = { clientFactory };
  return {
    root, read, write, file, cloud, keyAttempts, transaction,
    prepare: () => transaction(h => prepareMobilePublish(root, h, options)),
    finish: plan => transaction(h => finishMobilePublish(root, h, plan, record, options)),
    resume: () => transaction(h => resumeMobilePublish(root, h, options)),
    compare: () => transaction(h => compareMobile(root, h, options)),
    pull: (saveLocal = false) => transaction(h => pullMobile(root, h, { ...options, saveLocal })),
    config: () => transaction(h => readMobile(h)),
  };
}

test('preflight adopts a remote-only update atomically and compares JSON without dependence on key order', async t => {
  const s = await setup(t);
  s.write({ schedule: ['sat', 'sun'], name: 'Cafe' });
  s.cloud.edit({ name: 'Mobile', schedule: ['sun'] });
  const plan = await s.prepare();
  assert.deepEqual(s.read(), s.cloud.content);
  assert.deepEqual(plan.previousContent, s.cloud.content);
  assert.equal(plan.desiredHash, hash(s.cloud.content));
  assert.equal(plan.baseRevision, 'r2');
  assert.equal(readFileSync(join(s.root, 'public/index.html'), 'utf8'), 'Mobile');
  assert.equal((await s.config()).synced.revision, 'r2');
  const preview = await s.compare();
  assert.deepEqual(preview.remote.content, preview.local.content);
  assert.ok(!JSON.stringify(preview).includes(oldKey));
  const complete = await s.finish(plan);
  assert.equal(complete.status, 'synced');
  assert.equal(s.cloud.createCount, 0);
});

test('divergence stops deployment and ordinary pull, and explicit adoption retains a recoverable PC checkpoint', async t => {
  const s = await setup(t);
  s.write({ name: 'desktop draft' });
  s.cloud.edit({ name: 'mobile edit' });
  await assert.rejects(s.prepare(), { code: 'CONFLICT' });
  await assert.rejects(s.pull(), { code: 'CONFLICT' });
  assert.deepEqual((await s.compare()).local.content, { name: 'desktop draft' });
  await s.pull(true);
  assert.equal(s.read().name, 'mobile edit');
  const saved = await s.transaction(h => {
    const checkpoint = h.list().find(x => x.label === 'クラウド原稿の取り込み前');
    const archive = join(s.root, 'checkpoint');
    h.extract(archive, h.revision(checkpoint.id));
    return JSON.parse(readFileSync(join(archive, 'content/site.json')));
  });
  assert.equal(saved.name, 'desktop draft');
});

test('first enable keeps previously published cloud edits; failed render rolls back source and history', async t => {
  const s = await setup(t, { bound: false });
  const plan = await s.prepare();
  s.cloud.edit({ name: 'existing cloud' });
  const result = await s.finish(plan);
  assert.equal(result.status, 'conflict');
  assert.equal(s.cloud.createCount, 0);
  assert.equal((await s.config()).endpoint, record.url + '/mcp');
  await assert.rejects(s.prepare(), { code: 'CONFLICT' });
  await s.pull(true);
  assert.equal(s.read().name, 'existing cloud');
  s.cloud.edit({ invalid: true });
  await assert.rejects(s.prepare(), /name required/);
  assert.equal(s.read().name, 'existing cloud');
  assert.equal((await s.config()).synced.revision, 'r2');
});

test('accepted deployment persists endpoint, resumes staged credential and replays a lost content acknowledgement', async t => {
  const s = await setup(t, { rotating: true });
  s.write({ name: 'desktop publication' });
  const plan = await s.prepare();
  assert.equal(plan.keyHash, newKey);
  const waiting = await s.finish(plan); // Previous deployment still serves the old credential.
  assert.equal(waiting.status, 'pending');
  assert.equal((await s.config()).keyHash, oldKey);
  assert.equal((await s.config()).pendingPublish.deployId, record.deployId);
  s.cloud.keyHash = newKey;
  s.cloud.lostResponse = true;
  assert.equal((await s.resume()).status, 'pending');
  assert.equal(s.cloud.publishCount, 1);
  s.write({ name: 'newer unsubmitted desktop edits' });
  const result = await s.resume();
  assert.equal(result.status, 'synced');
  assert.ok(!JSON.stringify(result).includes(newKey));
  assert.equal((await s.config()).keyHash, newKey);
  assert.equal((await s.config()).pendingPublish, undefined);
  assert.equal(s.cloud.publishCount, 1);
  assert.deepEqual(s.read(), { name: 'newer unsubmitted desktop edits' });
});

test('preflight recovers staged credential after a lost deployment response and refuses wrong sites', async t => {
  const s = await setup(t, { rotating: true });
  await s.prepare();
  const desired = { name: 'same published update' };
  s.write(desired);
  s.cloud.keyHash = newKey;
  s.cloud.edit(desired);
  const retry = await s.prepare();
  assert.equal(retry.desiredHash, hash(desired));
  assert.deepEqual(s.keyAttempts.slice(-2), [oldKey, newKey]);
  assert.equal((await s.config()).keyHash, newKey);
  s.cloud.id = 'wrong site';
  await assert.rejects(s.prepare(), /接続先サイト/);
  writeFileSync(join(s.root, '.netlify/state.json'), JSON.stringify({ siteId: 'other' }));
  const attempts = s.keyAttempts.length;
  await assert.rejects(s.prepare(), /接続先が違います/);
  assert.equal(s.keyAttempts.length, attempts);
});

test('mobile publication racing a PC deployment wins; the PC records the conflict without changing either edit', async t => {
  const s = await setup(t);
  s.write({ name: 'PC edition' });
  const plan = await s.prepare();
  s.cloud.beforePublish = () => s.cloud.edit({ name: 'simultaneous mobile edition' });
  assert.equal((await s.finish(plan)).status, 'conflict');
  assert.equal(s.cloud.publishCount, 0);
  assert.equal(s.cloud.content.name, 'simultaneous mobile edition');
  assert.equal(s.read().name, 'PC edition');
  assert.equal((await s.config()).synced.revision, 'r1');
  assert.equal((await s.resume()).status, 'conflict');
  assert.equal(s.cloud.createCount, 1);
});

test('first deployment during an outage retains the verified endpoint and resumes without redeployment', async t => {
  const s = await setup(t, { bound: false });
  const plan = await s.prepare();
  s.cloud.offline = true;
  const waiting = await s.finish(plan);
  assert.equal(waiting.status, 'pending');
  assert.equal((await s.config()).endpoint, record.url + '/mcp');
  assert.equal((await s.config()).synced, null);
  s.cloud.offline = false;
  assert.equal((await s.resume()).status, 'synced');
  assert.equal(s.cloud.publishCount, 0);
});

test('an older saved plan cannot publish after another deployment has been recorded', async t => {
  const s = await setup(t);
  s.write({ name: 'old deployment' });
  const plan = await s.prepare();
  s.cloud.offline = true;
  await s.finish(plan);
  await s.transaction(h => h.set('published', JSON.stringify({ ...record, deployId: 'newer-deployment' })));
  s.cloud.offline = false;
  const attempts = s.keyAttempts.length;
  assert.equal((await s.resume()).status, 'conflict');
  assert.equal((await s.finish(plan)).status, 'conflict');
  assert.equal(s.keyAttempts.length, attempts);
  assert.deepEqual(s.cloud.content, initial);
});
