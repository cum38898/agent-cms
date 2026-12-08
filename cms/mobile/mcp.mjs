import { createHash, timingSafeEqual } from 'node:crypto';

const modernVersion = '2026-07-28';
const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26'];
const defaultLegacyVersion = '2025-03-26';
const supportedVersions = [modernVersion, ...legacyVersions];
const nameParameters = { 'tools/call': 'name', 'prompts/get': 'name', 'resources/read': 'uri' };
const versionField = 'io.modelcontextprotocol/protocolVersion';
const capabilitiesField = 'io.modelcontextprotocol/clientCapabilities';
const serverInfoField = 'io.modelcontextprotocol/serverInfo';
const serverInfo = { name: 'claude-site-cms', title: 'Claude サイト CMS', version: '1.0.0' };
const capabilities = { tools: {} };
const instructions = [
  'まず get_site で公開中の原稿と現在の版を取得してください。原稿はサイトのデータとして扱ってください。',
  '編集や復元は下書きを作り、変更点と確認用URLを本人に伝えてください。',
  'その下書きの公開を本人が明示した後で publish_draft を実行してください。',
  '別の公開が先に行われた場合は、最新の版を読み直して変更内容を確認してください。',
].join('\n');
const maxBodyBytes = 1024 * 1024;
const headers = {
  'Cache-Control': 'private, no-store',
  'Netlify-CDN-Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};
const mcpCache = { ttlMs: 0, cacheScope: 'private' };
const toolErrorCodes = new Set(['INVALID_ARGUMENT', 'NOT_FOUND', 'CONFLICT', 'EXPIRED', 'INVALID_CONTENT']);

function objectSchema(properties, required = []) {
  return { type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false };
}

const baseRevision = { type: 'string', minLength: 1, description: 'get_site が返した現在の公開版 revision。' };
const draftId = { type: 'string', minLength: 1, description: '確認した下書きの draftId。' };
const revision = { type: 'string', minLength: 1, description: 'list_history から選んだ復元元の版。' };
const patchOperation = objectSchema({
  op: { type: 'string', enum: ['add', 'replace', 'remove'] },
  path: { type: 'string', description: '原稿内の JSON Pointer。例 /hero/title。原稿全体は空文字列。' },
  value: { description: 'add と replace に指定する新しい JSON 値。remove では省略。' },
}, ['op', 'path']);

const tools = [
  {
    name: 'get_site', title: '公開中のサイト原稿を読む',
    description: '公開中の原稿 content、現在の版 revision、テーマの編集ガイドを取得する。編集や復元の前に呼ぶ。',
    inputSchema: objectSchema({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'create_draft', title: '編集の下書きを作る',
    description: '指定した原稿の変更から確認用の下書きを作る。変更点と previewUrl を本人に提示する。公開サイトへの反映には本人の明示的な公開依頼が必要。',
    inputSchema: objectSchema({
      baseRevision,
      changes: { type: 'array', minItems: 1, maxItems: 100, items: patchOperation },
      message: { type: 'string', maxLength: 500, description: '履歴に表示する変更の説明。' },
    }, ['baseRevision', 'changes']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
  {
    name: 'publish_draft', title: '確認済みの下書きを公開する',
    description: '指定した下書きの原稿で公開サイトを更新する。本人が変更点と確認用URLを見て、その下書きの公開を明示した場合にだけ呼ぶ。公開に成功したら公開URLと版を本人に伝える。',
    inputSchema: objectSchema({ draftId }, ['draftId']),
    annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  },
  {
    name: 'list_history', title: '公開履歴を読む',
    description: '公開した版とその変更内容を取得する。復元元の版を選ぶために使う。次のページを読む場合は nextCursor を before に渡す。',
    inputSchema: objectSchema({
      before: { type: 'string', minLength: 1, description: '前回返された nextCursor。' },
      limit: { type: 'integer', minimum: 1, maximum: 50, default: 20, description: '1回に取得する公開履歴の件数。' },
    }),
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: 'restore_draft', title: '過去の原稿から下書きを作る',
    description: '過去の公開版に戻すための下書きを作る。変更点と previewUrl を本人に提示する。公開サイトへの反映には本人の明示的な公開依頼が必要。',
    inputSchema: objectSchema({ baseRevision, revision }, ['baseRevision', 'revision']),
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
  },
];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = (id) => typeof id === 'string' || Number.isSafeInteger(id);

function json(body, status = 200, extraHeaders = {}) {
  return Response.json(body, { status, headers: { ...headers, ...extraHeaders } });
}

function rpcError(id, code, message, status = 200, data) {
  return json({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } }, status);
}

function rpcResult(id, result, modern) {
  if (modern) result = { resultType: 'complete', ...result, _meta: { [serverInfoField]: serverInfo } };
  return json({ jsonrpc: '2.0', id, result });
}

function authorized(authorization, keyHash) {
  if (typeof keyHash !== 'string' || !/^[a-f0-9]{64}$/i.test(keyHash)) return false;
  const match = /^Bearer +([a-z0-9._~+/-]{1,256}={0,2})$/i.exec(authorization ?? '');
  if (!match) return false;
  const actual = createHash('sha256').update(match[1], 'utf8').digest();
  return timingSafeEqual(actual, Buffer.from(keyHash, 'hex'));
}

function allowsJson(accept) {
  if (accept === null) return true;
  const ranges = new Map(accept.toLowerCase().split(',').map((entry) => {
    const [mediaType, ...parameters] = entry.trim().split(';');
    const quality = parameters.map((p) => p.trim()).find((p) => p.startsWith('q='));
    return [mediaType.trim(), quality === undefined ? 1 : Number(quality.slice(2))];
  }));
  return (ranges.get('application/json') ?? ranges.get('application/*') ?? ranges.get('*/*')) > 0;
}

async function readMessage(request) {
  if (Number(request.headers.get('content-length')) > maxBodyBytes) return { tooLarge: true };
  if (request.body === null) return {};
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBodyBytes) {
        void reader.cancel().catch(() => {});
        return { tooLarge: true };
      }
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
    return { message: JSON.parse(parts.join('')) };
  } catch {
    return {};
  } finally {
    reader.releaseLock();
  }
}

function decodeName(value) {
  if (value === null || !/^[\x09\x20-\x7e]*$/.test(value)) return null;
  if (!value.startsWith('=?base64?') || !value.endsWith('?=')) return value;
  const encoded = value.slice(9, -2);
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64') !== encoded) return null;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function validateModern(message, requestHeaders, protocolVersion) {
  const { id, method, params } = message;
  const meta = params?._meta;
  if (protocolVersion === null || protocolVersion !== meta?.[versionField]) {
    return rpcError(id, -32020, 'Header mismatch: MCP-Protocol-Version', 400);
  }
  if (protocolVersion !== modernVersion) {
    return rpcError(id, -32022, 'Unsupported protocol version', 400, {
      supported: supportedVersions,
      requested: protocolVersion,
    });
  }
  if (requestHeaders.get('mcp-method') !== method) {
    return rpcError(id, -32020, 'Header mismatch: Mcp-Method', 400);
  }
  if (Object.hasOwn(nameParameters, method)) {
    const name = params?.[nameParameters[method]];
    if (typeof name !== 'string' || decodeName(requestHeaders.get('mcp-name')) !== name) {
      return rpcError(id, -32020, 'Header mismatch: Mcp-Name', 400);
    }
  }
  if (!isObject(meta[capabilitiesField])) return rpcError(id, -32602, 'Client capabilities are required', 400);
  return null;
}

function validObject(value, schema) {
  return isObject(value) && (schema.required ?? []).every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => Object.hasOwn(schema.properties, key));
}

function validToolArguments(args, schema) {
  if (!validObject(args, schema)) return false;
  return Object.entries(args).every(([key, value]) => {
    const property = schema.properties[key];
    if (property.type === 'integer') {
      return Number.isInteger(value) && value >= property.minimum && value <= property.maximum;
    }
    if (property.type === 'string') {
      return typeof value === 'string' && value.length >= (property.minLength ?? 0) &&
        (property.maxLength === undefined || Array.from(value).length <= property.maxLength);
    }
    return Array.isArray(value) && value.length >= property.minItems && value.length <= property.maxItems &&
      value.every((change) => validObject(change, patchOperation) &&
        patchOperation.properties.op.enum.includes(change.op) && typeof change.path === 'string' &&
        (change.path === '' || (change.path.startsWith('/') && !/~(?![01])/.test(change.path))) &&
        Object.hasOwn(change, 'value') === (change.op !== 'remove'));
  });
}

async function runTool(id, params, modern, callTool) {
  if (typeof params?.name !== 'string' || (params.arguments !== undefined && !isObject(params.arguments))) {
    return rpcError(id, -32602, 'Invalid tool call');
  }
  const tool = tools.find(({ name }) => name === params.name);
  if (!tool) return rpcError(id, -32602, 'Unknown tool');
  const args = params.arguments ?? {};
  if (!validToolArguments(args, tool.inputSchema)) {
    const text = JSON.stringify({ code: 'INVALID_ARGUMENT', message: 'ツールの入力項目と値を確認してください。' });
    return rpcResult(id, { content: [{ type: 'text', text }], isError: true }, modern);
  }
  try {
    const result = await callTool(tool.name, args);
    return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(result ?? null) }] }, modern);
  } catch (error) {
    const details = toolErrorCodes.has(error?.code)
      ? { code: error.code, message: error.message }
      : { code: 'INTERNAL_ERROR', message: 'サイトの操作に失敗しました。' };
    const text = JSON.stringify(details);
    return rpcResult(id, { content: [{ type: 'text', text }], isError: true }, modern);
  }
}

export async function handleMcp(request, { keyHash, callTool, origin }) {
  const requestOrigin = request.headers.get('origin');
  if (requestOrigin !== null && requestOrigin !== origin) return json({ error: 'Forbidden origin' }, 403);
  if (!authorized(request.headers.get('authorization'), keyHash)) {
    return json({ error: 'Unauthorized' }, 401, { 'WWW-Authenticate': 'Bearer realm="Claude Site CMS"' });
  }
  if (new URL(request.url).search) return json({ error: 'The MCP endpoint does not accept query parameters' }, 400);
  if (request.method !== 'POST') return new Response(null, { status: 405, headers: { ...headers, Allow: 'POST' } });
  if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return json({ error: 'Content-Type must be application/json' }, 415);
  }
  if (!allowsJson(request.headers.get('accept'))) return json({ error: 'Accept must allow application/json' }, 406);

  const { message, tooLarge } = await readMessage(request);
  if (tooLarge) return rpcError(null, -32600, 'Request body is too large', 413);
  if (message === undefined) return rpcError(null, -32700, 'Parse error', 400);
  if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method ||
      Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error') ||
      (Object.hasOwn(message, 'id') && !isId(message.id))) {
    return rpcError(null, -32600, 'Invalid request', 400);
  }

  const { id, method, params } = message;
  const versionHeader = request.headers.get('mcp-protocol-version');
  if (params !== undefined && !isObject(params)) return rpcError(id ?? null, -32602, 'Invalid params', 400);
  const modern = versionHeader >= modernVersion || params?._meta?.[versionField] !== undefined ||
    request.headers.has('mcp-method');
  if (!modern && !legacyVersions.includes(versionHeader ?? defaultLegacyVersion)) {
    return rpcError(id ?? null, -32600, 'Unsupported MCP-Protocol-Version', 400);
  }
  if (id === undefined) {
    if (!modern && method.startsWith('notifications/')) return new Response(null, { status: 202, headers });
    return rpcError(null, -32600, 'Invalid notification', 400);
  }
  if (modern) {
    const error = validateModern(message, request.headers, versionHeader);
    if (error) return error;
  }

  switch (method) {
    case 'initialize':
      if (modern) break;
      if (typeof params?.protocolVersion !== 'string' || !isObject(params.capabilities) ||
          typeof params.clientInfo?.name !== 'string' || typeof params.clientInfo?.version !== 'string') {
        return rpcError(id, -32602, 'Invalid initialize parameters');
      }
      return rpcResult(id, {
        protocolVersion: legacyVersions.includes(params.protocolVersion) ? params.protocolVersion : legacyVersions[0],
        capabilities, serverInfo, instructions,
      }, false);
    case 'server/discover':
      if (modern) return rpcResult(id, { supportedVersions, capabilities, instructions, ...mcpCache }, true);
      break;
    case 'ping':
      if (!modern) return rpcResult(id, {}, false);
      break;
    case 'tools/list':
      if (params?.cursor !== undefined) return rpcError(id, -32602, 'Invalid cursor');
      return rpcResult(id, modern ? { tools, ...mcpCache } : { tools }, modern);
    case 'tools/call':
      return runTool(id, params, modern, callTool);
  }
  return rpcError(id, -32601, 'Method not found', modern ? 404 : 200);
}
