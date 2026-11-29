import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { handleRpcMessage } from '../scripts/mcp-local.mjs';

const serverPath = fileURLToPath(new URL('../scripts/mcp-local.mjs', import.meta.url));

function fixtureFetch(payloadByPath, calls = []) {
  return async (url, init) => {
    calls.push({ url: String(url), init });
    const payload = payloadByPath[new URL(url).pathname];
    return Response.json(payload ?? {});
  };
}

test('stdio transport performs the MCP handshake and lists read-only tools', async (t) => {
  const child = spawn(process.execPath, [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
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
  assert.deepEqual(calls.map((call) => call.url), ['http://127.0.0.1:4187/v1/readiness']);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'error');
  assert.deepEqual(calls[0].init.headers, { accept: 'application/json' });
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
    params: { name: 'list_project_collections', arguments: { project_id: 'site-health', limit: 1 } },
  }, fixtureFetch({ '/v1/project-collections': [{
    id: 'fleet', name: 'Fleet', rootDomain: 'sassmaker.com', priority: 'P1',
    projectIds: ['site-health', 'saas-maker'], description: 'omitted', path: '/private/path',
  }] }));
  assert.deepEqual(response.result.structuredContent.items, [{
    id: 'fleet', name: 'Fleet', rootDomain: 'sassmaker.com', priority: 'P1',
    projectIds: ['site-health', 'saas-maker'],
  }]);
  assert.equal(JSON.stringify(response.result.structuredContent).includes('/private/path'), false);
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
  }, async () => new Response('x'.repeat(2 * 1024 * 1024 + 1)));
  assert.equal(oversized.result.isError, true);
  assert.match(oversized.result.content[0].text, /2 MiB limit/u);
});
