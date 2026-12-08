import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mobileStore } from '../cms/mobile/blob-store.mjs';
import { createMobileService } from '../cms/mobile/state.mjs';

function memoryStore() {
  const rows = new Map();
  return {
    async read(key) {
      return structuredClone(rows.get(key) ?? null);
    },
    async write(key, value, expectedVersion) {
      if ((rows.get(key)?.version ?? null) !== expectedVersion) return false;
      rows.set(key, { value: structuredClone(value), version: randomUUID() });
      return true;
    },
  };
}

const origin = 'https://shop.example';
const seed = { content: { title: 'Tea', menu: ['tea', 'cake'] }, theme: 'test', guide: 'Edit title and menu.' };
const make = (store = memoryStore(), options = {}) => createMobileService({ store, seed, origin, ...options });
const previewToken = draft => new URL(draft.previewUrl).pathname.split('/').pop();
const retitle = (service, baseRevision, title) => service.callTool('create_draft', {
  baseRevision, changes: [{ op: 'replace', path: '/title', value: title }], message: title,
});
const publish = (service, { draftId }) => service.callTool('publish_draft', { draftId });

test('independent services bootstrap one seed, save distinct private draft handles, and expire previews', async () => {
  const store = memoryStore();
  let time = new Date('2026-11-01');
  const first = make(store, { now: () => time });
  const second = make(store, { seed: { ...seed, content: { title: 'different build' } }, now: () => time });
  const [one, two] = await Promise.all([first.callTool('get_site', {}), second.getLive()]);
  assert.deepEqual(one, two);
  assert.deepEqual(one.content, seed.content);
  const [draft, other] = await Promise.all([retitle(first, one.revision, 'Coffee'), retitle(second, one.revision, 'Coffee')]);
  assert.notEqual(draft.previewUrl, other.previewUrl);
  assert.equal(new URL(draft.previewUrl).origin, origin);
  assert.match(new URL(draft.previewUrl).pathname, /^\/cms-preview\/[A-Za-z0-9_-]{43}$/);
  const preview = await second.getPreview(previewToken(draft));
  assert.deepEqual(preview.content, { title: 'Coffee', menu: ['tea', 'cake'] });
  assert.equal(preview.draftId, undefined);
  assert.deepEqual(await second.getLive(), one);
  assert.equal(await first.getPreview(draft.draftId), null);
  await assert.rejects(publish(first, { draftId: previewToken(draft) }), { code: 'NOT_FOUND' });
  time = new Date(draft.expiresAt);
  assert.equal(await first.getPreview(previewToken(draft)), null);
  await assert.rejects(publish(second, draft), { code: 'EXPIRED' });
});

test('parallel writers, repeated publishes, retained history and confirmed restore', async () => {
  const store = memoryStore();
  const first = make(store), second = make(store);
  const initial = await first.getLive();
  const [a,b] = await Promise.all([retitle(first, initial.revision, 'A'), retitle(second, initial.revision, 'B')]);
  const results = await Promise.allSettled([publish(first, a), publish(second, b)]);
  assert.deepEqual(results.map(item => item.status).sort(), ['fulfilled', 'rejected']);
  assert.equal(results.find(item => item.status === 'rejected').reason.code, 'CONFLICT');
  const index = results.findIndex(item => item.status === 'fulfilled');
  const winner = [a,b][index];
  const result = results[index].value;
  assert.equal((await first.getLive()).content.title, ['A','B'][index]);
  assert.deepEqual(await publish(second, winner), result);
  await assert.rejects(retitle(first, initial.revision, 'Stale'), { code: 'CONFLICT' });
  const restore = await second.callTool('restore_draft', { revision: initial.revision, baseRevision: result.revision });
  assert.equal((await second.getLive()).revision, result.revision);
  assert.deepEqual((await second.getPreview(previewToken(restore))).content, initial.content);
  const [restored, repeated] = await Promise.all([publish(first, restore), publish(second, restore)]);
  assert.deepEqual(restored, repeated);
  assert.deepEqual(await publish(make(store), winner), result);
  assert.deepEqual((await second.getLive()).content, initial.content);
  const { history } = await first.callTool('list_history');
  assert.deepEqual(history.map(({ revision }) => revision), [restored.revision, result.revision, initial.revision]);
  assert.deepEqual(history.map(({ parentRevision }) => parentRevision), [result.revision, initial.revision, null]);
  assert.ok(history.every(entry => !('content' in entry) && !('draftId' in entry)));
});

test('interrupted archive and lost publication response both recover across instances', async () => {
  const store = memoryStore();
  const service = make(store), initial = await service.getLive();
  const draft = await retitle(service, initial.revision, 'Recovered');
  for (const afterCommit of [false, true]) {
    const failing = make({ ...store, async write(key, value, expectedVersion) {
      if (key !== 'live') return store.write(key, value, expectedVersion);
      if (afterCommit) await store.write(key, value, expectedVersion);
      throw new Error('lost connection');
    } });
    await assert.rejects(publish(failing, draft), /lost connection/);
    assert.equal((await service.callTool('list_history')).history.length, afterCommit ? 2 : 1);
  }
  assert.equal((await publish(make(store), draft)).revision, (await service.getLive()).revision);
});

test('JSON pointers cover escaped keys, arrays, root replacement, atomic failures and own properties', async () => {
  const service = make();
  const { revision: baseRevision } = await service.getLive();
  const change = changes => service.callTool('create_draft', { baseRevision, changes });
  const draft = await change([
    { op: 'add', path: '/menu/1', value: 'scone' }, { op: 'remove', path: '/menu/0' },
    { op: 'replace', path: '/menu/1', value: 'beans' }, { op: 'add', path: '/menu/-', value: 'jam' },
    { op: 'add', path: '/a~1b~0c', value: {} }, { op: 'add', path: '/a~1b~0c/__proto__', value: 'literal' },
  ]);
  const { content } = await service.getPreview(previewToken(draft));
  assert.deepEqual(content.menu, ['scone', 'beans', 'jam']);
  assert.equal(content['a/b~c'].__proto__, 'literal');
  for (const path of ['/missing', '/menu/03', '/menu/-', '/menu/length', '/__proto__/x', '/a~3b', 'title']) {
    await assert.rejects(change([{ op: 'replace', path: '/title', value: 'temporary' }, { op: 'remove', path }]), { code: 'INVALID_ARGUMENT' });
  }
  assert.deepEqual((await service.getLive()).content, seed.content);
  const replacement = await change([{ op: 'replace', path: '', value: { anything: [1] } }]);
  assert.deepEqual((await service.getPreview(previewToken(replacement))).content, { anything: [1] });
  await assert.rejects(change([{ op: 'replace', path: '', value: [] }]), { code: 'INVALID_CONTENT' });
});

test('current theme validates both a saved draft and its later publication', async () => {
  const store = memoryStore();
  const editor = make(store, { validate: async ({title}) => { if (!title) throw new Error('タイトルが必要です'); } });
  const { revision } = await editor.getLive();
  await assert.rejects(editor.createReplacement(revision, { title: '' }), { code: 'INVALID_CONTENT', message: 'タイトルが必要です' });
  const draft = await retitle(editor, revision, 'Accepted');
  const updated = make(store, { validate: () => { throw new Error('別の入力条件'); } });
  await assert.rejects(publish(updated, draft), { code: 'INVALID_CONTENT' });
  assert.equal((await editor.getLive()).revision, revision);
});

test('resulting content is limited by UTF-8 bytes, messages by Unicode characters and patches by count', async () => {
  const service = make();
  const { revision: baseRevision } = await service.getLive();
  const budget = 512 * 1024 - Buffer.byteLength(JSON.stringify({ title: '' }));
  const title = '茶'.repeat(Math.floor(budget / 3)) + 'x'.repeat(budget % 3);
  const message = '🫖'.repeat(500);
  const draft = await service.createReplacement(baseRevision, { title }, message);
  const { revision } = await publish(service, draft);
  const append = () => service.callTool('create_draft', {
    baseRevision: revision, changes: [{ op: 'add', path: '/n', value: 0 }],
  });
  await assert.rejects(append(), { code: 'INVALID_CONTENT' });
  await assert.rejects(service.createReplacement(revision, { title: title + 'x' }), { code: 'INVALID_CONTENT' });
  await assert.rejects(service.createReplacement(revision, {}, message + 'a'), { code: 'INVALID_ARGUMENT' });
  const op = { op: 'replace', path: '/title', value: 'x' };
  const changes = Array(100).fill(op);
  await service.callTool('create_draft', { baseRevision: revision, changes });
  await assert.rejects(service.callTool('create_draft', { baseRevision: revision, changes: [...changes, op] }), { code: 'INVALID_ARGUMENT' });
  assert.equal((await service.getLive()).revision, revision);
});

test('history cursors are exclusive and stable when newer revisions are published between pages', async () => {
  const service = make();
  const revisions = [(await service.getLive()).revision];
  for (let i = 1; i <= 21; i++) {
    const draft = await retitle(service, revisions[0], String(i));
    revisions.unshift((await publish(service, draft)).revision);
  }
  const first = await service.callTool('list_history');
  assert.deepEqual(first.history.map(x => x.revision), revisions.slice(0, 20));
  assert.equal(first.nextCursor, revisions[19]);
  await publish(service, await retitle(service, revisions[0], 'newer'));
  const second = await service.callTool('list_history', { before: first.nextCursor, limit: 1 });
  assert.equal(second.history[0].revision, revisions[20]);
  assert.equal(second.nextCursor, revisions[20]);
  const last = await service.callTool('list_history', { before: second.nextCursor, limit: 50 });
  assert.equal(last.history[0].revision, revisions[21]);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(await service.callTool('list_history', { before: revisions[21] }), { history: [], nextCursor: null });
  for (const limit of [null, 0, 51, 1.5, '2']) {
    await assert.rejects(service.callTool('list_history', { limit }), { code: 'INVALID_ARGUMENT' });
  }
  await assert.rejects(service.callTool('list_history', { before: '' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(service.callTool('list_history', { before: randomUUID() }), { code: 'NOT_FOUND' });
});

test('Netlify Blobs SDK persists updates across separate services and rejects stale conditional writes', async () => {
  const requireStorage = createRequire(new URL('../cms/mobile/package.json', import.meta.url));
  const { BlobsServer } = requireStorage('@netlify/blobs/server');
  const { getStore } = requireStorage('@netlify/blobs');
  const directory = await mkdtemp(join(tmpdir(), 'mobile-blobs-test-'));
  const token = randomUUID();
  const server = new BlobsServer({ directory, token, port: 0 });
  try {
    const { address } = await server.start();
    const open = () => mobileStore(getStore({ name: 'mobile-content', siteID: 'test-site', token, apiURL: address }));
    const first = make(open()), second = make(open());
    const { revision } = await first.getLive();
    const stale = await open().read('live');
    assert.equal(await open().write('live', { wrong: true }, null), false);
    const draft = await retitle(first, revision, 'Cloud');
    const result = await publish(second, draft);
    assert.equal(await open().write('live', { wrong: true }, stale.version), false);
    assert.deepEqual(await publish(make(open()), draft), result);
    assert.equal((await make(open()).getLive()).content.title, 'Cloud');
  } finally {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  }
});
