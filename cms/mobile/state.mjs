import { createHash, randomBytes, randomUUID } from 'node:crypto';

const draftLifetime = 7 * 24 * 60 * 60 * 1000;
const maxContentBytes = 512 * 1024;
const maxPatchOperations = 100;
const maxMessageLength = 500;
const defaultHistoryLimit = 20;
const maxHistoryLimit = 50;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const revisionPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const digest = value => createHash('sha256').update(value).digest('base64url');
const errorCodes = { 400: 'INVALID_ARGUMENT', 404: 'NOT_FOUND', 409: 'CONFLICT', 410: 'EXPIRED', 422: 'INVALID_CONTENT' };

function fail(status, message) {
  throw Object.assign(new Error(message), { status, code: errorCodes[status] });
}

export function checkContent(content) {
  if (!content || typeof content !== 'object' || Array.isArray(content)) {
    fail(422, 'サイトの内容には JSON オブジェクトを指定してください。');
  }
  if (Buffer.byteLength(JSON.stringify(content), 'utf8') > maxContentBytes) {
    fail(422, 'サイトの内容は JSON 全体で 512 KiB 以内にしてください。');
  }
}

function arrayIndex(array, key, allowAppend = false) {
  if (key === '-' && allowAppend) return array.length;
  if (!/^(?:0|[1-9][0-9]*)$/.test(key) || Number(key) > array.length - (allowAppend ? 0 : 1)) {
    fail(400, '配列の位置が正しくありません。');
  }
  return Number(key);
}

function applyChanges(original, changes) {
  if (!Array.isArray(changes) || !changes.length) fail(400, '変更を一つ以上指定してください。');
  if (changes.length > maxPatchOperations) fail(400, '一度の変更は 100 件以内にしてください。');
  let content = structuredClone(original);
  for (const change of changes) {
    if (!change || !['add', 'remove', 'replace'].includes(change.op) || typeof change.path !== 'string') {
      fail(400, '変更の種類またはパスが正しくありません。');
    }
    const { path, op, value } = change;
    if (op !== 'remove' && (!Object.hasOwn(change, 'value') || value === undefined)) fail(400, '変更後の値が必要です。');
    if (path === '') {
      if (op === 'remove') fail(400, 'サイト全体を削除することはできません。');
      content = structuredClone(value);
      continue;
    }
    if (!path.startsWith('/') || /~(?![01])/.test(path)) fail(400, 'JSON Pointer が正しくありません。');
    const keys = path.slice(1).split('/').map(key => key.replaceAll('~1', '/').replaceAll('~0', '~'));
    const key = keys.pop();
    let parent = content;
    for (const part of keys) {
      if (!parent || typeof parent !== 'object' || !Object.hasOwn(parent, part)) fail(400, '変更先の親項目がありません。');
      parent = parent[Array.isArray(parent) ? arrayIndex(parent, part) : part];
    }
    if (!parent || typeof parent !== 'object') fail(400, '変更先の親はオブジェクトか配列である必要があります。');
    if (Array.isArray(parent)) {
      const index = arrayIndex(parent, key, op === 'add');
      if (op === 'remove') parent.splice(index, 1);
      else parent.splice(index, op === 'add' ? 0 : 1, structuredClone(value));
    } else {
      if (op !== 'add' && !Object.hasOwn(parent, key)) fail(400, '変更対象の項目がありません。');
      if (op === 'remove') delete parent[key];
      else Object.defineProperty(parent, key, { value: structuredClone(value), enumerable: true, writable: true, configurable: true });
    }
  }
  return content;
}

export function createMobileService({ store, seed, origin, validate, now = Date.now }) {
  const siteUrl = new URL('/', origin).href;
  const { theme, guide = '' } = seed;
  const currentTime = () => new Date(now());

  async function head() {
    let row = await store.read('live');
    if (row) return row;
    checkContent(seed.content);
    await store.write('live', {
      revision: randomUUID(), parentRevision: null, createdAt: currentTime().toISOString(),
      message: '初期公開', content: seed.content,
    }, null);
    row = await store.read('live');
    if (!row) throw new Error('初期公開を読み込めませんでした。');
    return row;
  }

  function assertBase(baseRevision, current) {
    if (typeof baseRevision !== 'string' || !revisionPattern.test(baseRevision)) fail(400, '基準となる公開版を指定してください。');
    if (baseRevision !== current.revision) fail(409, '公開版が更新されています。最新の内容を取得して下書きを作り直してください。');
  }

  async function checkDraft(content) {
    checkContent(content);
    if (validate) {
      try {
        await validate(content);
      } catch (error) {
        fail(422, error.message || 'テーマの入力条件を満たしていません。');
      }
    }
  }

  async function saveDraft(baseRevision, content, message = 'サイトを更新') {
    if (typeof message !== 'string') fail(400, '変更メモには文字列を指定してください。');
    if ([...message].length > maxMessageLength) fail(400, '変更メモは 500 文字以内にしてください。');
    await checkDraft(content);
    const draftId = randomBytes(32).toString('base64url');
    // The preview token can locate the draft but cannot be converted into its publish handle.
    const token = digest(draftId);
    const expiresAt = new Date(currentTime().getTime() + draftLifetime).toISOString();
    const draft = { baseRevision, revision: randomUUID(), content, message, expiresAt };
    if (!await store.write('draft/' + digest(token), draft, null)) throw new Error('下書きを保存できませんでした。');
    return { draftId, previewUrl: new URL('/cms-preview/' + token, siteUrl).href, baseRevision, expiresAt };
  }

  async function createReplacement(baseRevision, content, message) {
    assertBase(baseRevision, (await head()).value);
    return saveDraft(baseRevision, content, message);
  }

  async function findPublished(revision, current) {
    if (!revisionPattern.test(revision)) return null;
    if (revision === current.revision) return current;
    return (await store.read('revision/' + revision))?.value ?? null;
  }

  async function publish(draftId) {
    if (typeof draftId !== 'string' || !tokenPattern.test(draftId)) fail(404, '下書きが見つかりません。');
    const draft = (await store.read('draft/' + digest(digest(draftId))))?.value;
    if (!draft) fail(404, '下書きが見つかりません。');
    const { revision, baseRevision, content, message, expiresAt } = draft;
    const result = { revision, url: siteUrl };
    const { value: current, version } = await head();
    if (baseRevision !== current.revision) {
      if (await findPublished(revision, current)) return result;
      assertBase(baseRevision, current);
    }
    if (Date.parse(expiresAt) <= currentTime().getTime()) fail(410, '下書きの有効期限が切れました。');
    await checkDraft(content);
    // Archive only a previously *live* revision. A failed or interrupted CAS cannot add a losing draft to history.
    await store.write('revision/' + current.revision, current, null);
    const next = { revision, parentRevision: current.revision, content, message, createdAt: currentTime().toISOString() };
    if (!await store.write('live', next, version)) {
      const latest = (await head()).value;
      if (!await findPublished(revision, latest)) fail(409, 'ほかの変更が先に公開されました。最新の内容を取得してください。');
    }
    return result;
  }

  async function readArchive(revision) {
    const row = await store.read('revision/' + revision);
    if (!row) throw new Error('公開履歴を読み込めませんでした。');
    return row.value;
  }

  async function listHistory({ before, limit = defaultHistoryLimit }) {
    if (!Number.isInteger(limit) || limit < 1 || limit > maxHistoryLimit) fail(400, '履歴の件数は 1～50 の整数を指定してください。');
    if (before !== undefined && (typeof before !== 'string' || !revisionPattern.test(before))) fail(400, '履歴のカーソルが正しくありません。');
    let current = (await head()).value;
    if (before !== undefined) {
      const cursor = await findPublished(before, current);
      if (!cursor) fail(404, '指定された履歴のカーソルが見つかりません。');
      current = cursor.parentRevision === null ? null : await readArchive(cursor.parentRevision);
    }
    const history = [];
    while (current) {
      const { revision, parentRevision, message, createdAt } = current;
      history.push({ revision, parentRevision, message, createdAt });
      if (parentRevision === null) break;
      if (history.length === limit) return { history, nextCursor: revision };
      current = await readArchive(parentRevision);
    }
    return { history, nextCursor: null };
  }

  async function getLive() {
    const { revision, content } = (await head()).value;
    return { revision, content, theme, guide };
  }

  async function getPreview(token) {
    if (typeof token !== 'string' || !tokenPattern.test(token)) return null;
    const draft = (await store.read('draft/' + digest(token)))?.value;
    if (!draft || Date.parse(draft.expiresAt) <= currentTime().getTime()) return null;
    return { content: draft.content, baseRevision: draft.baseRevision, expiresAt: draft.expiresAt, theme, guide };
  }

  async function callTool(name, args = {}) {
    if (!args || typeof args !== 'object' || Array.isArray(args)) fail(400, '操作の引数が正しくありません。');
    switch (name) {
      case 'get_site': return getLive();
      case 'create_draft': {
        const { value: current } = await head();
        assertBase(args.baseRevision, current);
        return saveDraft(current.revision, applyChanges(current.content, args.changes), args.message);
      }
      case 'publish_draft': return publish(args.draftId);
      case 'list_history': return listHistory(args);
      case 'restore_draft': {
        const { value: current } = await head();
        assertBase(args.baseRevision, current);
        if (typeof args.revision !== 'string') fail(400, '復元する公開版を指定してください。');
        const source = await findPublished(args.revision, current);
        if (!source) fail(404, '指定された公開版が見つかりません。');
        return saveDraft(current.revision, source.content, args.message ?? ('公開版 ' + source.revision + ' を復元'));
      }
      default: fail(400, '不明な操作です。');
    }
  }

  return { callTool, getLive, getPreview, createReplacement };
}
