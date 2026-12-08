import { createHash } from 'node:crypto';
import { changedFiles, sources, writeAtomic } from './files.mjs';
import { mobileEndpoint, openClient, readMobile, setMobile } from './mobile-owner.mjs';
import { mobileTheme, readMobileSource } from './mobile-release.mjs';
import { linkedSite, render } from './site.mjs';

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export function mobileContentHash(content) {
  return createHash('sha256').update(canonical(content)).digest('hex');
}

const conflictMessage = 'PCとクラウドの原稿に差があります。mobile compare で両方を確認し、クラウド版を取り込むには mobile pull --save-local でPC版を履歴に保存してください。';

function conflict() {
  return Object.assign(new Error(conflictMessage), { code: 'CONFLICT' });
}

function binding(root, history) {
  const config = readMobile(history);
  if (!config?.enabled) throw new Error('スマホ編集を有効にしてください。');
  const siteId = linkedSite(root);
  if (!siteId) throw new Error('Netlify の公開先を接続してください。');
  if (config.siteId && config.siteId !== siteId) throw new Error('スマホ編集を登録したサイトと Netlify の接続先が違います。');
  return { ...config, siteId };
}

async function remoteSite(client, siteId) {
  const result = await client.call('get_site', {});
  if (result?.siteId !== siteId) throw new Error('スマホ編集の接続先サイトを確認できません。');
  if (typeof result.revision !== 'string' || !result.revision || !result.content || typeof result.content !== 'object' || Array.isArray(result.content)) {
    throw new Error('クラウドの原稿と公開版を確認できません。');
  }
  return { revision: result.revision, content: result.content, hash: mobileContentHash(result.content) };
}

async function connectCurrent(root, config, clientFactory) {
  if (!config.endpoint) throw new Error('スマホ編集の公開先がありません。先に publish してください。');
  const connect = async hash => {
    const client = await clientFactory(root, config, hash);
    return { hash, remote: await remoteSite(client, config.siteId) };
  };
  try {
    return await connect(config.keyHash);
  } catch (error) {
    if (error.status !== 401 || !config.nextHash) throw error;
    return connect(config.nextHash);
  }
}

function noteCredential(config, verifiedHash) {
  if (verifiedHash !== config.nextHash) return config;
  const updated = { ...config, keyHash: verifiedHash };
  delete updated.nextHash;
  return updated;
}

function baseline(remote) {
  return { revision: remote.revision, hash: remote.hash };
}

async function replaceLocal(root, history, content) {
  history.capture('クラウド原稿の取り込み前');
  const stage = history.startWork(true);
  writeAtomic(mobileTheme(root).source, JSON.stringify(content, null, 2) + '\n');
  const before = sources(root);
  await render(root, stage);
  if (changedFiles(before, sources(root)).length) throw new Error('取り込み中に編集元が変わりました。');
  const localRevision = history.capture('クラウド公開版を取り込み');
  history.installOutput();
  return localRevision;
}

export async function compareMobile(root, history, { clientFactory = openClient } = {}) {
  const config = binding(root, history);
  const { remote } = await connectCurrent(root, config, clientFactory);
  const content = readMobileSource(root);
  return { siteId: config.siteId, synced: config.synced ?? null, local: { revision: history.head(), hash: mobileContentHash(content), content }, remote };
}

export async function pullMobile(root, history, { saveLocal = false, clientFactory = openClient } = {}) {
  const config = binding(root, history);
  const { hash, remote } = await connectCurrent(root, config, clientFactory);
  let localHash;
  try {
    localHash = mobileContentHash(readMobileSource(root));
  } catch (error) {
    if (!(error instanceof SyntaxError) || !saveLocal) throw error;
    // The explicit checkpoint can also preserve unfinished JSON for later recovery.
  }
  let localRevision = history.head();
  if (localHash !== remote.hash) {
    if (!saveLocal && localHash !== config.synced?.hash) throw conflict();
    localRevision = await replaceLocal(root, history, remote.content);
  }
  const updated = { ...noteCredential(config, hash), synced: baseline(remote) };
  if (updated.pendingPublish?.keyHash === hash) delete updated.pendingPublish;
  setMobile(history, updated);
  return { status: 'synced', synced: true, siteId: config.siteId, endpoint: config.endpoint, revision: remote.revision, localRevision };
}

export async function prepareMobilePublish(root, history, { clientFactory = openClient } = {}) {
  if (!readMobile(history)?.enabled) return null;
  let config = binding(root, history);
  let remote;
  if (config.endpoint) {
    const connected = await connectCurrent(root, config, clientFactory);
    config = noteCredential(config, connected.hash);
    remote = connected.remote;
  }
  let desiredContent = readMobileSource(root);
  let desiredHash = mobileContentHash(desiredContent);
  if (remote) {
    if (desiredHash !== remote.hash && config.synced?.hash !== remote.hash) {
      if (desiredHash !== config.synced?.hash) throw conflict();
      await replaceLocal(root, history, remote.content);
      desiredContent = remote.content;
      desiredHash = remote.hash;
    }
    if (remote.hash === desiredHash) config = { ...config, synced: baseline(remote) };
  }
  setMobile(history, config);
  return {
    siteId: config.siteId, keyHash: config.nextHash ?? config.keyHash, desiredContent, desiredHash,
    baseRevision: remote?.revision ?? null, previousContent: remote?.content,
  };
}

async function synchronize(root, history, config, clientFactory) {
  const plan = config.pendingPublish;
  const { siteId, endpoint } = config;
  const status = { siteId, endpoint };
  try {
    const client = await clientFactory(root, config, plan.keyHash);
    let remote = await remoteSite(client, siteId);
    // Promote a rotated credential only after a successful read of the bound site.
    config = noteCredential(config, plan.keyHash);
    setMobile(history, config);
    if (remote.hash !== plan.desiredHash) {
      if (!plan.baseRevision || remote.revision !== plan.baseRevision) throw conflict();
      const { draftId } = await client.call('create_draft', {
        baseRevision: remote.revision, changes: [{ op: 'replace', path: '', value: plan.desiredContent }], message: 'PCから原稿を公開',
      });
      if (typeof draftId !== 'string' || !draftId) throw new Error('下書きを確認できません。');
      await client.call('publish_draft', { draftId });
      remote = await remoteSite(client, siteId);
      if (remote.hash !== plan.desiredHash) throw conflict();
    }
    const synced = { ...config, synced: baseline(remote) };
    delete synced.pendingPublish;
    setMobile(history, synced);
    return { ...status, status: 'synced', synced: true, revision: remote.revision };
  } catch (error) {
    if (error.code === 'CONFLICT' || error.status === 409) return { ...status, status: 'conflict', synced: false, message: conflictMessage };
    if (error.code === 'INVALID_CONTENT' || error.code === 'INVALID_ARGUMENT') {
      return { ...status, status: 'pending', synced: false, message: 'Netlify のデプロイは完了しましたが、クラウドがPC原稿を受け付けませんでした。mobile compare で確認し、PCの原稿を修正して publish してください。' };
    }
    return { ...status, status: 'pending', synced: false, message: 'Netlify のデプロイは完了しました。スマホ編集の認証・原稿同期は未確認です。mobile resume で再確認してください。' };
  }
}

function superseded(history, deployId) {
  const latest = JSON.parse(history.get('published') ?? 'null');
  return Boolean(latest?.deployId && latest.deployId !== deployId);
}

const supersededStatus = () => ({
  status: 'conflict', synced: false, message: 'この公開の後に別のデプロイが記録されました。mobile compare で現在の公開版を確認してください。',
});

export async function finishMobilePublish(root, history, plan, record, { clientFactory = openClient } = {}) {
  if (!plan) return null;
  if (superseded(history, record?.deployId)) return supersededStatus();
  let config;
  let endpoint;
  try {
    config = binding(root, history);
    if (record?.siteId !== config.siteId || plan.siteId !== config.siteId || ![config.keyHash, config.nextHash].includes(plan.keyHash)) {
      throw new Error('公開先またはアクセスキーの設定が変わりました。');
    }
    endpoint = mobileEndpoint(record.url);
  } catch {
    return { status: 'pending', synced: false, message: 'Netlify のデプロイは完了しました。公開先とPCのスマホ編集設定の対応を確認してください。' };
  }
  const pendingPublish = {
    deployId: record.deployId, keyHash: plan.keyHash, desiredHash: plan.desiredHash,
    desiredContent: plan.desiredContent, baseRevision: plan.baseRevision,
  };
  const pending = { ...config, endpoint, pendingPublish };
  setMobile(history, pending);
  return synchronize(root, history, pending, clientFactory);
}

export async function resumeMobilePublish(root, history, { clientFactory = openClient } = {}) {
  const config = binding(root, history);
  if (!config.pendingPublish || !config.endpoint) throw new Error('再確認待ちのスマホ公開はありません。');
  if (superseded(history, config.pendingPublish.deployId)) return supersededStatus();
  if (![config.keyHash, config.nextHash].includes(config.pendingPublish.keyHash)) throw new Error('公開待ちのアクセスキーと設定が一致しません。');
  return synchronize(root, history, config, clientFactory);
}
