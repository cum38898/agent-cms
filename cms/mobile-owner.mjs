import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mobileTheme } from './mobile-release.mjs';
import { linkedSite } from './site.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const guideName = 'スマホ接続.html';

export function readMobile(history) { return JSON.parse(history.get('mobile') ?? 'null'); }
export function setMobile(history, config) { history.set('mobile', JSON.stringify(config)); }

function checkedUrl(input) {
  const url = new URL(input);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(local && url.protocol === 'http:'))) {
    throw new Error('スマホ接続には公開サイトのHTTPS URLが必要です。');
  }
  return url;
}

export function mobileEndpoint(siteUrl) { return new URL('/mcp', checkedUrl(siteUrl)).href; }

function privateDirectory(root) {
  const dir = join(root, '.cms', 'credentials');
  if (!lstatSync(join(root, '.cms')).isDirectory()) throw new Error('サイト内の .cms フォルダを確認してください。');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error('接続キーを保管するフォルダを確認してください。');
  return dir;
}

function newKey(root) {
  const key = randomBytes(32).toString('base64url');
  const hash = digest(key);
  writeFileSync(join(privateDirectory(root), hash + '.key'), key, { flag: 'wx', mode: 0o600 });
  return hash;
}

function ownerKey(root, hash) {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error('スマホ接続キーの設定が不正です。');
  const file = join(privateDirectory(root), hash + '.key');
  if (!existsSync(file) || !lstatSync(file).isFile()) throw new Error('スマホ接続キーのファイルがありません。サイトの .cms バックアップを確認してください。');
  const key = readFileSync(file, 'utf8');
  if (!/^[A-Za-z0-9_-]{43}$/.test(key) || digest(key) !== hash) throw new Error('スマホ接続キーを読み込めません。');
  return key;
}

export function mobileStatus(history) {
  const config = readMobile(history);
  if (!config?.enabled) return { enabled: false };
  return { enabled: true, siteId: config.siteId, endpoint: config.endpoint, revision: config.synced?.revision ?? null,
    needsPublish: !config.endpoint || Boolean(config.nextHash), needsSync: Boolean(config.pendingPublish),
    rotationPending: Boolean(config.nextHash) };
}

function checkSite(root, config) {
  const siteId = linkedSite(root);
  if (config?.siteId && config.siteId !== siteId) throw new Error('このスマホ接続は別のNetlifyサイトに登録されています。');
  return siteId;
}

export function enableMobile(root, history) {
  mobileTheme(root);
  const config = readMobile(history);
  const siteId = checkSite(root, config);
  if (!config?.enabled) setMobile(history, { enabled: true, siteId, keyHash: newKey(root), endpoint: null, synced: null });
  return mobileStatus(history);
}

export function rotateMobile(root, history) {
  const config = readMobile(history);
  checkSite(root, config);
  if (!config?.endpoint || !config.synced || config.pendingPublish) throw new Error('最初の公開と同期の確認後にキーを交換できます。');
  if (!config.nextHash) setMobile(history, { ...config, nextHash: newKey(root) });
  return mobileStatus(history);
}

export function setupMobile(root, history) {
  const config = readMobile(history);
  checkSite(root, config);
  if (!config?.endpoint || !config.synced || config.pendingPublish) throw new Error('スマホ対応版を公開して接続を確認してから mobile setup を実行してください。');
  const endpoint = checkedUrl(config.endpoint).href.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  const key = ownerKey(root, config.keyHash);
  const nonce = randomBytes(18).toString('base64');
  const html = `<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; form-action 'none'; base-uri 'none'">
<title>スマホのClaudeにサイトを接続</title>
<style>body{font:1rem/1.75 system-ui,sans-serif;max-width:38rem;margin:3rem auto;padding:0 1rem;color:#232520} h1{font-size:1.6rem} input{box-sizing:border-box;width:100%;font:1rem monospace;padding:.65rem} li{margin:.8rem 0}</style>
<h1>スマホのClaudeにサイトを接続</h1>
<ol><li>PCかWeb版のClaudeの「カスタマイズ → コネクタ」でカスタムコネクタを追加します。名前はお店の名前にします。<p><label>サーバーURL<input id="url" readonly value="${endpoint}"></label> <button data-copy="url">URLをコピー</button></p></li>
<li>認証方法に「API key」、送信方法に「Authorization: Bearer」を選び、下のキーを認証欄に貼り付けます。「ヘッダーの値全体」を求められた場合は <code>Bearer </code>（半角スペースを含む）をキーの前に付けてください。
<p><label>このサイトの編集・公開キー<input id="key" readonly type="password" autocomplete="off" value="${key}"></label> <button data-copy="key">キーをコピー</button></p>
<p>このファイルとキーは店主用です。キーの貼り付け先は本人のClaudeの認証欄です。</p></li>
<li>設定を保存して接続し、同じアカウントのスマホ版Claudeで、お店のコネクタを有効にします。「いま公開中の営業時間を教えて」と頼んで確認できます。</li></ol>
<p id="feedback" role="status"></p>
<script nonce="${nonce}">
for (const button of document.querySelectorAll('[data-copy]')) {
  button.addEventListener('click', async () => {
    const field = document.getElementById(button.dataset.copy);
    const feedback = document.getElementById('feedback');
    try {
      await navigator.clipboard.writeText(field.value);
      feedback.textContent = button.dataset.copy === 'key' ? 'キーをコピーしました。' : 'URLをコピーしました。';
    } catch {
      field.type = 'text';
      field.focus();
      field.select();
      feedback.textContent = '選択した文字をコピーして、Claudeの設定欄に貼り付けてください。';
    }
  });
}
</script></html>`;
  const dir = join(root, '.cms');
  const file = join(dir, guideName);
  const temp = join(dir, '.setup-' + randomUUID());
  try {
    writeFileSync(temp, html, { flag: 'wx', mode: 0o600 });
    renameSync(temp, file);
  } finally { rmSync(temp, { force: true }); }
  return { endpoint: config.endpoint, localSetupFile: file };
}

// The desktop only contacts the exact endpoint recorded by a successful Netlify deployment.
export function createMcpClient(endpoint, key, fetchUrl = fetch) {
  const url = checkedUrl(endpoint);
  if (url.pathname !== '/mcp') throw new Error('サイトの /mcp 接続先を確認してください。');
  const version = '2025-11-25';
  let id = 0;
  let ready;
  async function send(method, params, notify = false) {
    const requestId = notify ? undefined : ++id;
    const response = await fetchUrl(url, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(20000),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: 'Bearer ' + key, 'MCP-Protocol-Version': version },
      body: JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) });
    if (!response.ok) {
      await response.body?.cancel();
      throw Object.assign(new Error(`スマホ接続先が HTTP ${response.status} を返しました。`), { status: response.status });
    }
    if (notify) { await response.body?.cancel(); return; }
    const body = await response.json();
    if (body.jsonrpc !== '2.0' || body.id !== requestId || body.error || !body.result) throw new Error('スマホ接続先のMCP応答を確認できません。');
    return body.result;
  }
  async function initialize() {
    const server = await send('initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'claude-site-cms-desktop', version: '1.0' } });
    if (server.protocolVersion !== version || !server.capabilities?.tools) throw new Error('スマホ編集のMCPバージョンまたはツールが一致しません。');
    await send('notifications/initialized', {}, true);
  }
  return { async call(name, args = {}) {
    ready ??= initialize();
    await ready;
    const result = await send('tools/call', { name, arguments: args });
    const data = JSON.parse(result.content?.find(item => item.type === 'text')?.text ?? 'null');
    if (result.isError) throw Object.assign(new Error(data?.message ?? 'スマホ編集に失敗しました。'), { code: data?.code });
    return data;
  } };
}

export function openClient(root, config, hash = config.keyHash) {
  return createMcpClient(config.endpoint, ownerKey(root, hash));
}
