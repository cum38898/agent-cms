import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { handleMcp } from '../cms/mobile/mcp.mjs';

const origin = 'https://example.invalid';
const endpoint = `${origin}/mcp`;
const key = 'unit-test-credential';
const keyHash = createHash('sha256').update(key).digest('hex');
const auth = `Bearer ${key}`;
const version = '2026-07-28';
const legacyVersion = '2025-11-25';
const clientInfo = { name: 'cms-test', version: '1.0.0' };
const accept = 'application/json, text/event-stream';
const toolNames = ['get_site', 'create_draft', 'publish_draft', 'list_history', 'restore_draft'];
const site = { revision: 'published-1', content: { hero: { title: 'テストサイト' } }, theme: 'test-site' };

function rpc(method, params, id = 1) {
  return { jsonrpc: '2.0', id, method, params };
}

function call(name, args) {
  return rpc('tools/call', { name, arguments: args });
}

function harness() {
  const calls = [];
  async function callTool(name, args) {
    calls.push([name, args]);
    if (name === 'get_site') return site;
    if (name === 'create_draft' || name === 'restore_draft') {
      return { draftId: 'd1', baseRevision: args.baseRevision, previewUrl: `${origin}/cms-preview/d1` };
    }
    if (name === 'list_history') return { history: [{ revision: site.revision }], nextCursor: null };
    if (args.draftId === 'conflict') {
      throw Object.assign(new Error('現在の公開版を確認してください。'), { code: 'CONFLICT', status: 409 });
    }
    if (args.draftId === 'internal') throw Object.assign(new Error('private provider details'), { code: 'EIO' });
    return { revision: 'published-2', url: origin };
  }
  const send = (body, { headers = {}, method = 'POST', url = endpoint, verifier = keyHash } = {}) => {
    const streaming = body instanceof ReadableStream;
    return handleMcp(new Request(url, {
      method,
      headers: { authorization: auth, 'content-type': 'application/json', accept, ...headers },
      body: typeof body === 'string' || streaming ? body : JSON.stringify(body),
      ...(streaming ? { duplex: 'half' } : {}),
    }), { keyHash: verifier, callTool, origin });
  };
  return { calls, send, callTool };
}

function modernBody(body, protocolVersion = version) {
  return {
    ...body,
    params: {
      ...body.params,
      _meta: {
        'io.modelcontextprotocol/protocolVersion': protocolVersion,
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  };
}

function modernHeaders(body, protocolVersion = version) {
  return {
    'mcp-protocol-version': protocolVersion,
    'mcp-method': body.method,
    ...(body.method === 'tools/call' ? { 'mcp-name': body.params.name } : {}),
  };
}

function jsonText(result) {
  assert.equal(result.content[0].type, 'text');
  return JSON.parse(result.content[0].text);
}

test('owner bearer is required before reading requests or exposing tools', async () => {
  const { send, calls } = harness();
  for (const authorization of ['', 'Basic test', 'Bearer incorrect', `${auth}, ${auth}`, keyHash]) {
    const response = await send('{malformed', { headers: { authorization } });
    assert.equal(response.status, 401);
    assert.match(response.headers.get('www-authenticate'), /^Bearer/);
    assert.match(response.headers.get('cache-control'), /no-store/);
    assert.deepEqual(await response.json(), { error: 'Unauthorized' });
  }
  for (const url of [`${endpoint}?token=${key}`, `${endpoint}/${key}`]) {
    assert.equal((await send(call('get_site'), { url, headers: { authorization: '' } })).status, 401);
  }
  assert.equal((await send(call('get_site'), { url: `${endpoint}?token=${key}` })).status, 400);
  assert.equal((await send(call('get_site'), { verifier: key })).status, 401);
  assert.equal((await send(call('get_site'), { headers: { origin: 'https://example.net' } })).status, 403);
  assert.deepEqual(calls, []);

  const response = await send(call('get_site'), { headers: { origin, authorization: `bearer ${key}` } });
  assert.deepEqual(jsonText((await response.json()).result), site);
});

test('legacy client initializes, lists, and calls tools over stateless Streamable HTTP', async () => {
  const { send, calls } = harness();
  for (const protocolVersion of [legacyVersion, '2025-06-18', '2025-03-26', '2024-11-05']) {
    const response = await send(rpc('initialize', { protocolVersion, capabilities: {}, clientInfo }, 'init'));
    const { id, result } = await response.json();
    assert.equal(id, 'init');
    assert.equal(result.protocolVersion, protocolVersion === '2024-11-05' ? legacyVersion : protocolVersion);
    assert.deepEqual(result.capabilities, { tools: {} });
    assert.match(result.instructions, /本人が明示/);
    assert.equal(response.headers.has('mcp-session-id'), false);
  }
  const options = { headers: { 'mcp-protocol-version': legacyVersion } };
  const initialized = await send({ jsonrpc: '2.0', method: 'notifications/initialized' }, options);
  assert.equal(initialized.status, 202);
  assert.equal(await initialized.text(), '');
  const cancelled = await send({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }, options);
  assert.equal(cancelled.status, 202);
  assert.deepEqual((await (await send(rpc('ping'), options)).json()).result, {});
  const { result: { tools } } = await (await send(rpc('tools/list'), options)).json();
  assert.deepEqual(tools.map((tool) => tool.name), toolNames);
  assert.equal(tools[1].inputSchema.properties.changes.maxItems, 100);
  assert.equal(tools[2].annotations.destructiveHint, true);
  assert.match(tools[2].description, /公開を明示/);
  assert.deepEqual(calls, []);

  const changes = [{ op: 'replace', path: '/hero/title', value: '朝の喫茶' }];
  const draft = jsonText((await (await send(call('create_draft', { baseRevision: site.revision, changes }), options)).json()).result);
  assert.equal(draft.previewUrl, `${origin}/cms-preview/d1`);
  assert.deepEqual(calls, [['create_draft', { baseRevision: site.revision, changes }]]);
  const published = jsonText((await (await send(call('publish_draft', { draftId: draft.draftId }), options)).json()).result);
  assert.equal(published.url, origin);
  await send(call('list_history', { before: 'published-2', limit: 5 }), options);
  await send(call('restore_draft', { baseRevision: 'published-2', revision: site.revision }), options);
  assert.deepEqual(calls.slice(1), [
    ['publish_draft', { draftId: 'd1' }],
    ['list_history', { before: 'published-2', limit: 5 }],
    ['restore_draft', { baseRevision: 'published-2', revision: site.revision }],
  ]);
});

test('modern clients discover tools and must mirror request metadata and targets', async () => {
  const { send, calls } = harness();
  const discover = modernBody(rpc('server/discover', {}, 'discovery'));
  const { result } = await (await send(discover, { headers: modernHeaders(discover) })).json();
  assert.equal(result.resultType, 'complete');
  assert.equal(result.supportedVersions[0], version);
  assert.equal(result._meta['io.modelcontextprotocol/serverInfo'].name, 'claude-site-cms');

  const list = modernBody(rpc('tools/list'));
  assert.equal((await (await send(list, { headers: modernHeaders(list) })).json()).result.tools.length, toolNames.length);
  const body = modernBody(call('get_site'));
  for (const overrides of [
    { 'mcp-protocol-version': '2025-11-25' },
    { 'mcp-method': 'tools/list' },
    { 'mcp-name': 'publish_draft' },
    { 'mcp-name': '' },
  ]) {
    const response = await send(body, { headers: { ...modernHeaders(body), ...overrides } });
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, -32020);
  }
  const missingCapabilities = modernBody(call('get_site'));
  delete missingCapabilities.params._meta['io.modelcontextprotocol/clientCapabilities'];
  const noCapabilities = await send(missingCapabilities, { headers: modernHeaders(missingCapabilities) });
  assert.equal(noCapabilities.status, 400);
  assert.equal((await noCapabilities.json()).error.code, -32602);
  const future = modernBody(rpc('server/discover'), '2099-01-01');
  const unsupported = await send(future, { headers: modernHeaders(future, '2099-01-01') });
  assert.equal(unsupported.status, 400);
  assert.deepEqual((await unsupported.json()).error, {
    code: -32022, message: 'Unsupported protocol version',
    data: { supported: [version, legacyVersion, '2025-06-18', '2025-03-26'], requested: '2099-01-01' },
  });
  const ping = modernBody(rpc('ping'));
  const unavailable = await send(ping, { headers: modernHeaders(ping) });
  assert.equal(unavailable.status, 404);
  assert.equal((await unavailable.json()).error.code, -32601);
  assert.deepEqual(calls, []);
  const encoded = `=?base64?${Buffer.from('get_site').toString('base64')}?=`;
  const response = await send(body, { headers: { ...modernHeaders(body), 'mcp-name': encoded } });
  assert.deepEqual(jsonText((await response.json()).result), site);
});

test('malformed HTTP and JSON-RPC requests cannot execute a tool', async () => {
  const { send, calls } = harness();
  for (const method of ['GET', 'DELETE', 'HEAD', 'OPTIONS']) {
    const response = await send(undefined, { method });
    assert.equal(response.status, 405);
    assert.equal(response.headers.get('allow'), 'POST');
  }
  assert.equal((await send(call('get_site'), { headers: { 'content-type': 'text/plain' } })).status, 415);
  assert.equal((await send(call('get_site'), { headers: { accept: '*/*, application/json;q=0' } })).status, 406);
  const parseError = await send('{');
  assert.equal(parseError.status, 400);
  assert.equal((await parseError.json()).error.code, -32700);
  for (const value of [null, [call('get_site')], { ...call('get_site'), id: null }, { ...call('get_site'), id: undefined }]) {
    const invalid = await send(value);
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).error.code, -32600);
  }
  const invalidVersion = await send(call('get_site'), { headers: { 'mcp-protocol-version': '2024-11-05' } });
  assert.equal(invalidVersion.status, 400);
  const unknown = await send(call('other_tool'));
  assert.equal((await unknown.json()).error.code, -32602);
  const unknownMethod = await send(rpc('methods/list'));
  assert.equal((await unknownMethod.json()).error.code, -32601);
  assert.deepEqual(calls, []);
});

test('body limits apply to declared lengths and streamed UTF-8 bytes', async () => {
  const { calls, send } = harness();
  const response = await send(call('get_site'), { headers: { 'content-length': String(2 * 1024 * 1024) } });
  assert.equal(response.status, 413);
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(new TextEncoder().encode('日'.repeat(200_000))); },
    cancel() { cancelled = true; },
  });
  assert.equal((await send(stream)).status, 413);
  assert.equal(cancelled, true);
  assert.deepEqual(calls, []);
});

test('tool inputs are checked and tool errors preserve safe details', async () => {
  const { send, calls } = harness();
  const args = { baseRevision: site.revision, changes: [{ op: 'replace', path: '', value: null }] };
  for (const request of [
    call('get_site', { extra: true }),
    call('list_history', { limit: 50.5 }),
    call('list_history', { limit: 51 }),
    call('restore_draft', { revision: site.revision }),
    call('create_draft', { ...args, changes: [{ op: 'replace', path: '/hero' }] }),
    call('create_draft', { ...args, changes: [{ op: 'remove', path: '/hero', value: null }] }),
    call('create_draft', { ...args, changes: [{ op: 'replace', path: '/~2', value: null }] }),
    call('create_draft', { ...args, message: '字'.repeat(501) }),
    call('create_draft', { ...args, changes: Array(101).fill(args.changes[0]) }),
  ]) {
    const response = await send(request);
    const { result } = await response.json();
    assert.equal(result.isError, true);
    assert.equal(jsonText(result).code, 'INVALID_ARGUMENT');
  }
  assert.deepEqual(calls, []);
  const largeArgs = {
    ...args,
    changes: [{ op: 'replace', path: '', value: { headline: '珈琲'.repeat(60_000) } }],
    message: '☕️'.repeat(250),
  };
  const rootDraft = await (await send(call('create_draft', largeArgs))).json();
  assert.equal(jsonText(rootDraft.result).draftId, 'd1');
  assert.deepEqual(calls, [['create_draft', largeArgs]]);
  const conflict = await (await send(call('publish_draft', { draftId: 'conflict' }))).json();
  assert.equal(conflict.result.isError, true);
  assert.deepEqual(jsonText(conflict.result), { code: 'CONFLICT', message: '現在の公開版を確認してください。' });
  const internal = await (await send(call('publish_draft', { draftId: 'internal' }))).json();
  assert.equal(internal.result.isError, true);
  assert.equal(jsonText(internal.result).code, 'INTERNAL_ERROR');
  assert.doesNotMatch(JSON.stringify(internal), /private provider details/);
});

// For a real wire test, install @modelcontextprotocol/client and @modelcontextprotocol/sdk
// in a temporary npm directory and set CMS_MCP_SDK_TEST_DIR to that directory.
const sdkDir = process.env.CMS_MCP_SDK_TEST_DIR;
test('current and legacy MCP SDK clients connect and use the CMS over loopback', { skip: !sdkDir }, async (t) => {
  const requireSdk = createRequire(join(sdkDir, 'package.json'));
  const modern = requireSdk('@modelcontextprotocol/client');
  const legacy = {
    ...requireSdk('@modelcontextprotocol/sdk/client/index.js'),
    ...requireSdk('@modelcontextprotocol/sdk/client/streamableHttp.js'),
  };
  const { callTool, calls } = harness();
  const requests = [];
  const server = createServer(async (incoming, outgoing) => {
    const serverOrigin = `http://127.0.0.1:${server.address().port}`;
    requests.push({ method: incoming.headers['mcp-method'], version: incoming.headers['mcp-protocol-version'] });
    const hasBody = incoming.method === 'POST';
    const request = new Request(`${serverOrigin}${incoming.url}`, {
      method: incoming.method,
      headers: incoming.headers,
      ...(hasBody ? { body: Readable.toWeb(incoming), duplex: 'half' } : {}),
    });
    const response = await handleMcp(request, { keyHash, origin: serverOrigin, callTool });
    outgoing.writeHead(response.status, Object.fromEntries(response.headers));
    outgoing.end(Buffer.from(await response.arrayBuffer()));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);

  for (const [label, sdk] of [['modern', modern], ['legacy', legacy]]) {
    await t.test(label, async (subtest) => {
      const client = new sdk.Client(clientInfo, label === 'modern' ? { versionNegotiation: { mode: 'auto' } } : undefined);
      subtest.after(() => client.close());
      await client.connect(new sdk.StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: auth } } }));
      assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name), toolNames);
      assert.deepEqual(jsonText(await client.callTool({ name: 'get_site' })), site);
      const created = jsonText(await client.callTool({ name: 'create_draft', arguments: {
        baseRevision: site.revision, changes: [{ op: 'replace', path: '/hero/title', value: '夕方の喫茶' }],
      } }));
      assert.equal(calls.at(-1)[0], 'create_draft');
      assert.equal(jsonText(await client.callTool({ name: 'publish_draft', arguments: { draftId: created.draftId } })).url, origin);
    });
  }
  assert.ok(requests.some((request) => request.version === version && request.method === 'tools/call'));
  assert.ok(requests.some((request) => request.version === legacyVersion && request.method === undefined));
});
