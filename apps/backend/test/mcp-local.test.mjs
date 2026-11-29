import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough, Writable } from 'node:stream';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { directLoopbackGet, handleRpcMessage, runStdio } from '../scripts/mcp-local.mjs';
import { createDashboardHandler } from '../lib/dashboard-backend/service.mjs';
import { DashboardStore } from '../lib/dashboard-backend/store.mjs';

const serverPath = fileURLToPath(new URL('../scripts/mcp-local.mjs', import.meta.url));

function fixtureFetch(payloadByPath, calls = []) {
  return async (url) => {
    calls.push({ url: String(url), options: { hostname: '127.0.0.1', port: 4187, method: 'GET', agent: false, headers: { accept: 'application/json', 'x-site-health-read-mode': 'non-persisting-v1' } } });
    const payload = payloadByPath[new URL(url).pathname];
    return { status: 200, headers: { 'x-site-health-projection-persistence': 'disabled' }, text: JSON.stringify(payload ?? {}) };
  };
}

test('stdio transport performs the MCP handshake and lists read-only tools via the documented launch command', async (t) => {
  const child = spawn('pnpm', ['--silent', 'mcp:local'], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => child.kill());
  let buffered = '';
  const messages = new Map();
  const waiters = new Map();
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffered += chunk;
    let newline = buffered.indexOf('\n');
    while (newline >= 0) {
      const line = buffered.slice(0, newline);
      buffered = buffered.slice(newline + 1);
      const response = JSON.parse(line);
      if (waiters.has(response.id)) waiters.get(response.id)(response);
      else messages.set(response.id, response);
      newline = buffered.indexOf('\n');
    }
  });
  const request = (id, method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return new Promise((resolve) => {
      if (messages.has(id)) resolve(messages.get(id));
      else waiters.set(id, resolve);
    });
  };

  const initialized = await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(initialized.result.protocolVersion, '2025-06-18');
  assert.deepEqual(initialized.result.capabilities.tools, { listChanged: false });
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  const listed = await request(2, 'tools/list');
  assert.deepEqual(listed.result.tools.map((tool) => tool.name).sort(), [
    'get_project_readiness', 'list_domain_outcomes', 'list_project_collections', 'list_project_readiness',
  ]);
  assert.ok(listed.result.tools.every((tool) => tool.annotations.readOnlyHint === true));
  assert.equal(buffered, '');
  const exited = once(child, 'exit');
  child.stdin.end();
  await exited;
});

test('project readiness lookup returns allowlisted aggregates over credential-free fixed loopback GET', async () => {
  const calls = [];
  const payload = {
    generatedAt: '2026-11-30T00:00:00.000Z', schemaVersion: 1,
    projects: [{
      id: 'anchor', name: 'Anchor', form: 'Native app', platforms: ['macOS'], priority: 'P0',
      revision: 3, updatedAt: '2026-11-29T12:00:00.000Z',
      scores: {
        product: { effort: { level: 2, status: 'assessed', score: 4, total: 5, verified: 3, notes: 'private note' }, results: { score: 1, total: 4, qualified: 1 } },
        growth: { effort: { level: 1, status: 'unknown', score: 2, total: 5 }, results: { score: 0, total: 4 } },
      },
      measurementCoverage: { current: 3, missing: 1, owner_private: 55 },
      state: { ownerNotes: 'private owner note' }, evidence: [{ path: '/private/owner/path' }], coverageGaps: ['private details'],
    }],
  };
  const response = await handleRpcMessage({
    jsonrpc: '2.0', id: 9, method: 'tools/call',
    params: { name: 'get_project_readiness', arguments: { project_id: 'anchor' } },
  }, fixtureFetch({ '/v1/readiness': payload }, calls));
  const project = response.result.structuredContent.project;
  assert.equal(response.id, 9);
  assert.equal(project.id, 'anchor');
  assert.equal(project.scores.product.effort.score, 4);
  assert.deepEqual(project.measurementCoverage, { current: 3, missing: 1 });
  assert.equal('state' in project, false);
  assert.equal('evidence' in project, false);
  assert.equal('coverageGaps' in project, false);
  assert.equal(JSON.stringify(project).includes('private'), false);
  assert.deepEqual(calls.map((call) => call.url), ['http://127.0.0.1:4187/health', 'http://127.0.0.1:4187/v1/readiness']);
  assert.equal(calls[1].options.method, 'GET');
  assert.equal(calls[1].options.hostname, '127.0.0.1');
  assert.equal(calls[1].options.port, 4187);
  assert.equal(calls[1].options.agent, false);
  assert.deepEqual(calls[1].options.headers, { accept: 'application/json', 'x-site-health-read-mode': 'non-persisting-v1' });
  assert.deepEqual(JSON.parse(response.result.content[0].text), response.result.structuredContent);
});

test('domain outcomes omit provenance and bound result rows and history', async () => {
  const payload = {
    family: 'domains', generatedAt: '2026-11-30T00:00:00.000Z', schemaVersion: 'dashboard.owner-outcome.v1',
    source: { state: 'fresh', cadence: 'daily', resultCount: 1, provenance: ['/private/path'] },
    rows: [{
      domain: 'example.com', provider: 'ahrefs', status: 'fresh', observedAt: '2026-11-30T00:00:00.000Z',
      projects: [{ projectId: 'anchor', name: 'Anchor', ownerNote: 'not exported' }],
      signal: {
        label: 'Domain Rating', value: 42, observedAt: '2026-11-30T00:00:00.000Z',
        series: Array.from({ length: 20 }, (_, index) => ({ observedAt: `2026-11-${String(index + 1).padStart(2, '0')}`, value: index })),
      },
      provenance: { path: '/private/path' },
    }],
  };
  const response = await handleRpcMessage({
    jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'list_domain_outcomes', arguments: { project_id: 'anchor', limit: 1 } },
  }, fixtureFetch({ '/v1/outcomes/domains': payload }));
  const result = response.result.structuredContent;
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].signal.series.length, 12);
  assert.equal(result.items[0].status, 'fresh');
  assert.equal(result.sourceStatus.state, 'fresh');
  assert.equal('provenance' in result.items[0], false);
  assert.equal('provenance' in result, false);
  assert.equal(JSON.stringify(result).includes('/private/path'), false);
  assert.equal(JSON.stringify(result).includes('ownerNote'), false);
});

test('project collections expose only bounded canonical identifiers', async () => {
  const response = await handleRpcMessage({
    jsonrpc: '2.0', id: 11, method: 'tools/call',
    params: { name: 'list_project_collections', arguments: { project_id: 'site-health', limit: 3 } },
  }, fixtureFetch({ '/v1/project-collections': [
    { id: 'fleet', name: 'Fleet', rootDomain: 'sassmaker.com', priority: 'P1', projectIds: ['site-health', 'saas-maker'], description: 'omitted', path: '/private/path' },
    { id: 'p3', name: 'P3 collection', priority: 'P3', projectIds: ['site-health'] },
    { id: 'p4', name: 'P4 collection', priority: 'P4', projectIds: ['site-health'] },
  ] }));
  assert.deepEqual(response.result.structuredContent.items[0], {
    id: 'fleet', name: 'Fleet', rootDomain: 'sassmaker.com', priority: 'P1',
    projectIds: ['site-health', 'saas-maker'],
  });
  assert.deepEqual(response.result.structuredContent.items.slice(1).map(({ priority }) => priority), ['P3', 'P4']);
  assert.equal(JSON.stringify(response.result.structuredContent).includes('/private/path'), false);
});

test('projection dates are normalized and missing measurements stay explicit', async () => {
  const response = await handleRpcMessage({
    jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'list_domain_outcomes' },
  }, fixtureFetch({ '/v1/outcomes/domains': {
    generatedAt: '2026-02-31T00:00:00.000Z',
    source: { state: 'fresh', resultCount: 9, observedAt: 'opaque source field' },
    rows: [{ domain: 'archive.example', status: 'not-measured', observedAt: 'untrusted legacy archive text', signal: { observedAt: 'not-a-date', value: null } }],
  } }));
  const result = response.result.structuredContent;
  assert.equal(result.generatedAt, null);
  assert.equal(result.sourceStatus.observedAt, null);
  assert.equal(result.sourceStatus.resultCount, 0);
  assert.equal(result.items[0].status, 'not-measured');
  assert.equal(result.items[0].observedAt, null);
  assert.equal(result.items[0].signal.observedAt, null);
  assert.deepEqual(JSON.parse(response.result.content[0].text), result);
});

test('invalid tool arguments are bounded and unknown tool names use JSON-RPC invalid params', async () => {
  const invalid = await handleRpcMessage({
    jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'list_project_readiness', arguments: { '': 1, ['x'.repeat(1200)]: 2 } },
  }, fixtureFetch({}));
  assert.equal(invalid.result.isError, true);
  assert.ok(invalid.result.content[0].text.length < 100);
  const unknown = await handleRpcMessage({
    jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'not_a_tool' },
  });
  assert.equal(unknown.error.code, -32602);
  assert.equal('result' in unknown, false);
});

test('initialization negotiates only the implemented protocol version', async () => {
  const supported = await handleRpcMessage({ jsonrpc: '2.0', id: 19, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
  const unsupported = await handleRpcMessage({ jsonrpc: '2.0', id: 20, method: 'initialize', params: { protocolVersion: '2099-01-01' } });
  assert.equal(supported.result.protocolVersion, '2025-06-18');
  assert.equal(unsupported.result.protocolVersion, '2025-06-18');
});

test('direct transport pins the socket destination even when proxy variables are inherited', async () => {
  const original = Object.fromEntries(['HTTP_PROXY', 'HTTPS_PROXY', 'NODE_USE_ENV_PROXY'].map((key) => [key, process.env[key]]));
  process.env.HTTP_PROXY = 'http://127.0.0.1:49999';
  process.env.HTTPS_PROXY = 'http://127.0.0.1:49999';
  process.env.NODE_USE_ENV_PROXY = '1';
  let options;
  const response = new EventEmitter();
  response.statusCode = 200;
  response.headers = {};
  const request = new EventEmitter();
  request.setTimeout = () => {};
  request.end = () => { queueMicrotask(() => { response.emit('end'); }); };
  request.destroy = (error) => request.emit('error', error);
  try {
    const result = await directLoopbackGet(new URL('http://127.0.0.1:4187/v1/readiness'), (value, callback) => {
      options = value;
      queueMicrotask(() => callback(response));
      return request;
    });
    assert.equal(result.status, 200);
    assert.equal(options.hostname, '127.0.0.1');
    assert.equal(options.port, 4187);
    assert.equal(options.agent, false);
    assert.equal(options.method, 'GET');
    assert.equal(options.path, '/v1/readiness');
  } finally {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('stdio discards an entire oversized frame and recovers on the next frame', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const errors = new PassThrough();
  let stdout = '';
  output.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
  const served = runStdio({ input, output, error: errors });
  const embedded = JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'ping' });
  const next = JSON.stringify({ jsonrpc: '2.0', id: 23, method: 'ping' });
  input.end(`${'x'.repeat(1024 * 1024 + 1)}${embedded}\n${next}\n`);
  await served;
  assert.deepEqual(stdout.trim().split('\n').map((line) => JSON.parse(line).id), [23]);
});

test('stdio waits for output drain before processing the next request', async () => {
  const input = new PassThrough();
  let writes = 0;
  const output = new Writable({
    highWaterMark: 1,
    write(_chunk, _encoding, callback) {
      writes += 1;
      setTimeout(callback, writes === 1 ? 40 : 0);
    },
  });
  let calls = 0;
  const served = runStdio({ input, output, rpc: async (message) => { calls += 1; return { jsonrpc: '2.0', id: message.id, result: {} }; } });
  input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\n{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls, 1);
  input.end();
  await served;
  assert.equal(calls, 2);
});

test('all MCP dashboard GET routes advertise non-persisting reads and leave checkpoints untouched', async (t) => {
  const store = new DashboardStore({ databasePath: ':memory:', projects: [] });
  t.after(() => store.close());
  const handler = createDashboardHandler({
    store,
    visibilityPortfolio: { eligible: [], scheduleIntent: {} },
    clarityRegistryProvider: () => ({}),
    projectCollectionsProvider: () => [],
    projectionProvider: ({ now }) => ({
      generatedAt: now,
      outcomes: { domains: [], search: [], performance: [], seoAudit: [], geoAwareness: [], aiAwareness: [] },
    }),
  });
  const read = async (path) => {
    const response = {
      headers: {},
      setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
      writeHead(status, headers) { this.status = status; Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))); },
      end(body) { this.body = body; },
    };
    await handler({
      url: path, method: 'GET', headers: { host: '127.0.0.1:4187', 'x-site-health-read-mode': 'non-persisting-v1' },
      socket: { remoteAddress: '127.0.0.1' },
    }, response);
    return response;
  };
  for (const path of ['/health', '/v1/readiness', '/v1/project-collections', '/v1/outcomes/domains']) {
    const response = await read(path);
    assert.equal(response.status, 200, path);
    assert.equal(response.headers['x-site-health-projection-persistence'], 'disabled', path);
  }
  assert.equal(store.database.prepare('SELECT COUNT(*) AS count FROM projection_checkpoints').get().count, 0);
  assert.equal(store.listEvents().length, 0);
});

test('non-persisting route mode fails closed if the backend lacks the capability', async () => {
  let rebuilds = 0;
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))); },
    end(body) { this.body = body; },
  };
  const handler = createDashboardHandler({
    store: { projects: [], rebuildProjections() { rebuilds += 1; return {}; } },
    visibilityPortfolio: { eligible: [], scheduleIntent: {} },
  });
  const health = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, headers) { this.status = status; Object.assign(this.headers, Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]))); },
    end(body) { this.body = body; },
  };
  await handler({ url: '/health', method: 'GET', headers: { 'x-site-health-read-mode': 'non-persisting-v1' } }, health);
  assert.equal(health.status, 200);
  assert.equal(health.headers['x-site-health-projection-persistence'], undefined);
  assert.equal(rebuilds, 0);
  await handler({ url: '/v1/project-collections', method: 'GET', headers: { host: '127.0.0.1:4187', 'x-site-health-read-mode': 'non-persisting-v1' }, socket: { remoteAddress: '127.0.0.1' } }, response);
  assert.equal(response.status, 503);
  assert.equal(rebuilds, 0);
});

test('invalid bounds and ids fail before any route request', async () => {
  const calls = [];
  const fetch = fixtureFetch({}, calls);
  const tooManyRows = await handleRpcMessage({
    jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'list_project_readiness', arguments: { limit: 51 } },
  }, fetch);
  const invalidId = await handleRpcMessage({
    jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'get_project_readiness', arguments: { project_id: '../private' } },
  }, fetch);
  assert.equal(tooManyRows.result.isError, true);
  assert.equal(invalidId.result.isError, true);
  assert.equal(calls.length, 0);
});

test('older dashboard backends fail the read capability probe before projection routes run', async () => {
  const calls = [];
  const response = await handleRpcMessage({
    jsonrpc: '2.0', id: 24, method: 'tools/call', params: { name: 'list_project_readiness' },
  }, async (url) => {
    calls.push(new URL(url).pathname);
    return { status: 200, headers: {}, text: '{}' };
  });
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /Restart Site Health/u);
  assert.deepEqual(calls, ['/health']);
});

test('readiness lists cap page size and HTTP response bytes', async () => {
  const projects = Array.from({ length: 75 }, (_, index) => ({ id: `project-${index}`, name: `Project ${index}` }));
  const paged = await handleRpcMessage({
    jsonrpc: '2.0', id: 14, method: 'tools/call',
    params: { name: 'list_project_readiness', arguments: { limit: 3, offset: 4 } },
  }, fixtureFetch({ '/v1/readiness': { generatedAt: '2026-11-30T00:00:00.000Z', projects } }));
  assert.equal(paged.result.structuredContent.total, 75);
  assert.equal(paged.result.structuredContent.items.length, 3);
  assert.equal(paged.result.structuredContent.nextOffset, 7);

  const oversized = await handleRpcMessage({
    jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'list_project_readiness' },
  }, async (url) => ({
    status: 200,
    headers: { 'x-site-health-projection-persistence': 'disabled' },
    text: new URL(url).pathname === '/health' ? '{}' : 'x'.repeat(2 * 1024 * 1024 + 1),
  }));
  assert.equal(oversized.result.isError, true);
  assert.match(oversized.result.content[0].text, /2 MiB limit/u);
});
