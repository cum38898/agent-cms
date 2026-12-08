import { spawn } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { linkedSite, readTheme } from './site.mjs';
import { readMobile } from './mobile-owner.mjs';
import { readMobileSource, stageMobile } from './mobile-release.mjs';
import { finishMobilePublish, mobileContentHash } from './mobile-sync.mjs';

function npm(args, cwd) {
  // Passing an argument array keeps site names, team names and Windows paths out of a command shell.
  const windows = process.platform === 'win32';
  const command = windows ? process.execPath : 'npm';
  const params = windows ? [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args] : args;
  return new Promise((resolve, reject) => {
    const child = spawn(command, params, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, PATH: dirname(process.execPath) + (windows ? ';' : ':') + process.env.PATH, NETLIFY_CLI_TELEMETRY_DISABLED: '1', NO_COLOR: '1' } });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
    child.stderr.pipe(process.stderr, { end: false });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(output.trim()) : reject(new Error(`npm / Netlify CLI が失敗しました (${code})。${output.slice(-800)}`)));
  });
}

export function netlify(args, root) { return npm(['exec', '--yes', '--package=netlify-cli@27.22.0', '--', 'netlify', ...args], root); }

export async function login(root, history, ticket, run = netlify) {
  const pending = JSON.parse(history.get('loginTicket') ?? 'null');
  const id = ticket ?? pending?.ticket_id;
  if (id) {
    const checked = JSON.parse(await run(['login', '--check', id, '--json'], root));
    if (pending?.ticket_id === id) {
      if (checked.status === 'pending') return { ...pending, status: 'pending' };
      history.set('loginTicket', 'null');
    }
    return checked;
  }
  const request = JSON.parse(await run(['login', '--request', 'このサイトを本人のNetlifyで公開するための接続', '--json'], root));
  if (!request.ticket_id || !request.url) throw new Error('Netlifyの認証リンクを取得できませんでした。');
  const next = { ticket_id: request.ticket_id, url: request.url, status: 'pending' };
  history.set('loginTicket', JSON.stringify(next));
  return next;
}

export async function connect(root, history, { id, name, team }, run = netlify) {
  if ((!id && (!name || !team)) || (id && (name || team))) throw new Error('connect --id <サイトID> または connect --new <サイト名> --team <チーム> を指定してください。');
  const previous = linkedSite(root);
  const destination = JSON.parse(history.get('destination') ?? 'null');
  if (previous && (previous === id || (!id && previous === destination?.id && destination.name === name && destination.team === team))) {
    return { siteId: previous, connected: true };
  }
  if (id) {
    await run(['link', '--id', id], root);
  } else {
    // Reuse an already-created project after an interrupted first connection.
    // This CLI emits no JSON when a new account has zero sites.
    const listing = await run(['sites:list', '--json'], root);
    const sites = listing.trim() ? JSON.parse(listing) : [];
    const same = sites.find(site => site.name === name && site.account_slug === team);
    if (previous && same?.id !== previous) throw new Error(`このフォルダは ${previous} に接続済みです。接続先を変更するときは connect --id で指定してください。`);
    if (same) {
      id = same.id;
      if (previous !== id) await run(['link', '--id', id], root);
    } else {
      const created = JSON.parse(await run(['sites:create', '--name', name, '--account-slug', team, '--json'], root));
      id = created.id;
    }
  }
  if (!id || linkedSite(root) !== id) throw new Error('Netlify の接続先を確認できませんでした。同じ指定で connect を再実行してください。');
  history.set('destination', JSON.stringify({ id, name, team }));
  return { siteId: id, connected: true };
}

async function installTheme(dir) {
  if (!existsSync(join(dir, 'package.json'))) return;
  const operation = existsSync(join(dir, 'package-lock.json')) ? 'ci' : 'install';
  await npm([operation, '--no-audit', '--no-fund'], dir);
}

export async function publish(root, history, revisionId, { run = netlify, install = installTheme, fetchUrl = fetch, mobilePlan = null, clientFactory } = {}) {
  const siteId = linkedSite(root);
  if (!siteId) throw new Error('購入者のNetlifyに connect してから公開してください。');
  if (history.head() !== revisionId) throw new Error('公開準備の間に版が変わりました。もう一度 publish してください。');
  const mobile = readMobile(history);
  if (Boolean(mobile?.enabled) !== Boolean(mobilePlan) || (mobilePlan && (mobilePlan.siteId !== siteId ||
      mobilePlan.keyHash !== (mobile.nextHash ?? mobile.keyHash)))) {
    throw new Error('スマホ接続の設定が変わりました。もう一度 publish してください。');
  }
  // An immutable copy ties the static files and server functions to the same source revision.
  const upload = join(history.work, 'upload');
  mkdirSync(upload, { recursive: true });
  history.extract(upload, history.revision(revisionId));
  cpSync(join(root, 'public'), join(upload, 'public'), { recursive: true });
  const themeConfig = join(upload, 'theme', 'netlify.toml');
  const config = existsSync(themeConfig) ? themeConfig : join(root, 'netlify.toml');
  if (existsSync(config)) copyFileSync(config, join(upload, 'netlify.toml'));
  const theme = readTheme(upload);
  if (mobilePlan && mobileContentHash(readMobileSource(upload)) !== mobilePlan.desiredHash) {
    throw new Error('公開準備の間に原稿が変わりました。もう一度 publish してください。');
  }
  const previous = JSON.parse(history.get('published') ?? 'null');
  const previousRevision = mobilePlan && previous?.siteId === siteId ? history.revision(previous.revision) : null;
  const functions = await stageMobile(upload, theme.functions, mobilePlan, siteId, name => history.fileFromRevision(previousRevision, name));
  const args = ['deploy', '--site', siteId, '--prod', '--no-build', '--dir', 'public', '--json'];
  if (functions) await install(join(upload, 'theme'));
  if (mobilePlan) await install(join(upload, 'cms', 'mobile'));
  if (functions) args.push('--functions', functions);
  const result = JSON.parse(await run(args, upload));
  if (result.site_id !== siteId || !result.deploy_id || !result.url) throw new Error('公開先または本番URLを確認できません。Netlifyのデプロイ履歴を確認してください。');
  const url = new URL(result.url);
  if (!['https:', 'http:'].includes(url.protocol)) throw new Error('Netlifyが返した本番URLを確認できません。');
  const record = { revision: revisionId, siteId, deployId: result.deploy_id, url: url.href, at: new Date().toISOString(), httpStatus: null };
  try {
    const response = await fetchUrl(url, { signal: AbortSignal.timeout(10000) });
    record.httpStatus = response.status;
    await response.body?.cancel();
  } catch { /* The deployment can succeed even when the public endpoint is unreachable. */ }
  history.set('published', JSON.stringify(record));
  if (mobilePlan) {
    record.mobile = await finishMobilePublish(root, history, mobilePlan, record, { clientFactory });
    history.set('published', JSON.stringify(record));
  }
  return record;
}
