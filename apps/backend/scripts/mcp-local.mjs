#!/usr/bin/env node
import { fileURLToPath } from 'node:url';

const DASHBOARD_ORIGIN = 'http://127.0.0.1:4187';
const PAGE_SIZE_MAX = 50;
const OFFSET_MAX = 10_000;
const RESPONSE_BYTES_MAX = 2 * 1024 * 1024;
const REQUEST_LINE_BYTES_MAX = 1024 * 1024;
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,79}$/u;
const PROTOCOL_VERSION = '2025-06-18';

const pageProperties = {
  limit: { type: 'integer', minimum: 1, maximum: PAGE_SIZE_MAX, description: `Maximum rows to return (1-${PAGE_SIZE_MAX}); defaults to 20.` },
  offset: { type: 'integer', minimum: 0, maximum: OFFSET_MAX, description: `Zero-based offset; defaults to 0 and is capped at ${OFFSET_MAX}.` },
};

const TOOL_DEFINITIONS = [
  {
    name: 'list_project_readiness',
    title: 'List project readiness',
    description: 'List bounded current-project readiness summaries with aggregate score and measurement coverage counts.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        query: { type: 'string', maxLength: 100, description: 'Optional substring filter for project id or name.' },
        ...pageProperties,
      },
    },
  },
  {
    name: 'get_project_readiness',
    title: 'Get project readiness',
    description: 'Look up one current project by its exact canonical project id; returns aggregate scores and coverage counts only.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['project_id'],
      properties: { project_id: { type: 'string', pattern: PROJECT_ID.source, description: 'Exact canonical project id.' } },
    },
  },
  {
    name: 'list_project_collections',
    title: 'List project collections',
    description: 'List bounded root-brand collections and their canonical project ids.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        project_id: { type: 'string', pattern: PROJECT_ID.source, description: 'Optional exact project id; returns collections containing it.' },
        ...pageProperties,
      },
    },
  },
  {
    name: 'list_domain_outcomes',
    title: 'List domain outcomes',
    description: 'List bounded domain-rating observations, optionally filtered by exact project id or domain.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: {
        project_id: { type: 'string', pattern: PROJECT_ID.source, description: 'Optional exact canonical project id.' },
        domain: { type: 'string', maxLength: 253, description: 'Optional exact domain filter.' },
        ...pageProperties,
      },
    },
  },
].map((tool) => ({
  ...tool,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
}));

function string(value, max = 160) {
  return typeof value === 'string' ? value.slice(0, max) : null;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function countMap(value) {
  const allowed = new Set(['current', 'stale', 'missing', 'invalid', 'retained', 'exempt']);
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value)
    .filter(([key, count]) => allowed.has(key) && Number.isSafeInteger(count) && count >= 0));
}

function scoreSummary(value) {
  const score = value && typeof value === 'object' ? value : {};
  const allowedStatuses = new Set(['applicable', 'unknown', 'exempt', 'assessed', 'not-assessed']);
  return {
    score: finiteNumber(score.score),
    total: finiteNumber(score.total),
    ...(score.qualified === undefined ? {} : { qualified: finiteNumber(score.qualified) }),
    ...(score.level === undefined ? {} : { level: finiteNumber(score.level) }),
    ...(score.status === undefined ? {} : { status: allowedStatuses.has(score.status) ? score.status : null }),
    ...(score.verified === undefined ? {} : { verified: finiteNumber(score.verified) }),
    ...(score.assessed === undefined ? {} : { assessed: finiteNumber(score.assessed) }),
    ...(score.applicable === undefined ? {} : { applicable: finiteNumber(score.applicable) }),
  };
}

function projectSummary(project) {
  const scores = project?.scores && typeof project.scores === 'object' ? project.scores : {};
  return {
    id: string(project?.id, 80),
    name: string(project?.name, 120),
    form: string(project?.form, 80),
    platforms: Array.isArray(project?.platforms)
      ? project.platforms.filter((item) => typeof item === 'string').slice(0, 10).map((item) => item.slice(0, 80))
      : [],
    priority: ['P0', 'P1', 'P2'].includes(project?.priority) ? project.priority : null,
    revision: Number.isSafeInteger(project?.revision) && project.revision >= 0 ? project.revision : null,
    updatedAt: string(project?.updatedAt, 40),
    scores: {
      product: {
        effort: scoreSummary(scores.product?.effort),
        results: scoreSummary(scores.product?.results),
      },
      growth: {
        effort: scoreSummary(scores.growth?.effort),
        results: scoreSummary(scores.growth?.results),
      },
    },
    measurementCoverage: countMap(project?.measurementCoverage),
  };
}

function collectionSummary(collection) {
  return {
    id: string(collection?.id, 100),
    name: string(collection?.name, 120),
    rootDomain: string(collection?.rootDomain, 253),
    priority: ['P0', 'P1', 'P2'].includes(collection?.priority) ? collection.priority : null,
    projectIds: Array.isArray(collection?.projectIds)
      ? collection.projectIds.filter((id) => typeof id === 'string' && PROJECT_ID.test(id)).slice(0, 40)
      : [],
  };
}

function domainOutcomeSummary(row) {
  const signal = row?.signal && typeof row.signal === 'object' ? row.signal : {};
  const status = ['fresh', 'stale', 'invalid', 'unavailable', 'retained', 'unknown'].includes(row?.status)
    ? row.status : 'unknown';
  return {
    domain: string(row?.domain, 253),
    projects: Array.isArray(row?.projects)
      ? row.projects.slice(0, 40).map((project) => ({
          id: string(project?.projectId, 80),
          name: string(project?.name, 120),
        }))
      : [],
    provider: string(row?.provider, 80),
    status,
    observedAt: string(row?.observedAt, 40),
    signal: {
      label: string(signal.label, 100),
      value: finiteNumber(signal.value),
      observedAt: string(signal.observedAt, 40),
      series: Array.isArray(signal.series)
        ? signal.series.slice(-12).map((point) => ({
            observedAt: string(point?.observedAt, 40),
            value: finiteNumber(point?.value),
          }))
        : [],
    },
  };
}

async function readLocal(path, fetchImpl = fetch) {
  const url = new URL(path, DASHBOARD_ORIGIN);
  if (url.origin !== DASHBOARD_ORIGIN || !['/v1/readiness', '/v1/project-collections', '/v1/outcomes/domains'].includes(url.pathname)) {
    throw new Error('Unsupported local dashboard route.');
  }
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`Local Site Health dashboard returned HTTP ${response.status}.`);
  const declaredBytes = Number(response.headers.get('content-length'));
  if (Number.isFinite(declaredBytes) && declaredBytes > RESPONSE_BYTES_MAX) {
    throw new Error('Local dashboard response exceeded the 2 MiB limit.');
  }
  let text;
  if (!response.body) {
    text = '';
  } else {
    const reader = response.body.getReader();
    const chunks = [];
    let byteCount = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        byteCount += value.byteLength;
        if (byteCount > RESPONSE_BYTES_MAX) {
          await reader.cancel();
          throw new Error('Local dashboard response exceeded the 2 MiB limit.');
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const joined = new Uint8Array(byteCount);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    text = new TextDecoder().decode(joined);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error('Local Site Health dashboard returned invalid JSON.');
  }
}

function page(items, limit, offset) {
  const selected = items.slice(offset, offset + limit);
  return {
    total: items.length,
    offset,
    limit,
    nextOffset: offset + selected.length < items.length ? offset + selected.length : null,
    items: selected,
  };
}

function toolReply(title, data) {
  const count = Array.isArray(data.items) ? data.items.length : null;
  return {
    content: [{ type: 'text', text: count === null ? title : `${title}: ${count} bounded result${count === 1 ? '' : 's'}.` }],
    structuredContent: data,
  };
}

function inputError(message) {
  return Object.assign(new Error(message), { code: 'INVALID_TOOL_ARGUMENTS' });
}

function objectArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw inputError('Tool arguments must be an object.');
  return args;
}

function rejectUnknownKeys(args, allowed) {
  const unknown = Object.keys(args).find((key) => !allowed.includes(key));
  if (unknown) throw inputError(`Unknown argument: ${unknown}.`);
}

function optionalText(value, name, max, { trim = false } = {}) {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw inputError(`${name} must be a string.`);
  const normalized = trim ? value.trim() : value;
  if (normalized.length > max) throw inputError(`${name} exceeds the ${max}-character limit.`);
  return normalized;
}

function projectId(value, name = 'project_id') {
  const normalized = optionalText(value, name, 80);
  if (normalized !== undefined && !PROJECT_ID.test(normalized)) throw inputError(`${name} must be a canonical project id.`);
  return normalized;
}

function pageArgs(args) {
  const limit = args.limit === undefined ? 20 : args.limit;
  const offset = args.offset === undefined ? 0 : args.offset;
  if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_SIZE_MAX) throw inputError(`limit must be an integer from 1 to ${PAGE_SIZE_MAX}.`);
  if (!Number.isInteger(offset) || offset < 0 || offset > OFFSET_MAX) throw inputError(`offset must be an integer from 0 to ${OFFSET_MAX}.`);
  return { limit, offset };
}

function validateArgs(name, input) {
  const args = objectArgs(input ?? {});
  if (name === 'list_project_readiness') {
    rejectUnknownKeys(args, ['query', 'limit', 'offset']);
    const query = optionalText(args.query, 'query', 100, { trim: true });
    return { query, ...pageArgs(args) };
  }
  if (name === 'get_project_readiness') {
    rejectUnknownKeys(args, ['project_id']);
    const id = projectId(args.project_id);
    if (!id) throw inputError('project_id is required.');
    return { project_id: id };
  }
  if (name === 'list_project_collections') {
    rejectUnknownKeys(args, ['project_id', 'limit', 'offset']);
    return { project_id: projectId(args.project_id), ...pageArgs(args) };
  }
  if (name === 'list_domain_outcomes') {
    rejectUnknownKeys(args, ['project_id', 'domain', 'limit', 'offset']);
    return {
      project_id: projectId(args.project_id),
      domain: optionalText(args.domain, 'domain', 253, { trim: true }),
      ...pageArgs(args),
    };
  }
  throw inputError('Unknown Site Health tool.');
}

async function executeTool(name, input, fetchImpl = fetch) {
  try {
    const args = validateArgs(name, input);
    if (name === 'list_project_readiness') {
      const payload = await readLocal('/v1/readiness', fetchImpl);
      if (!Array.isArray(payload?.projects)) throw new Error('Readiness response did not contain a project list.');
      const needle = (args.query ?? '').toLocaleLowerCase();
      const projects = payload.projects
        .filter((project) => !needle || `${project?.id ?? ''} ${project?.name ?? ''}`.toLocaleLowerCase().includes(needle))
        .map(projectSummary);
      return toolReply('Project readiness', {
        generatedAt: string(payload.generatedAt, 40),
        ...page(projects, args.limit, args.offset),
      });
    }
    if (name === 'get_project_readiness') {
      const payload = await readLocal('/v1/readiness', fetchImpl);
      if (!Array.isArray(payload?.projects)) throw new Error('Readiness response did not contain a project list.');
      const project = payload.projects.find((item) => item?.id === args.project_id);
      if (!project) return toolReply('Project not found', { found: false, project_id: args.project_id, generatedAt: string(payload.generatedAt, 40) });
      return toolReply('Project readiness', {
        found: true,
        generatedAt: string(payload.generatedAt, 40),
        project: projectSummary(project),
      });
    }
    if (name === 'list_project_collections') {
      const payload = await readLocal('/v1/project-collections', fetchImpl);
      if (!Array.isArray(payload)) throw new Error('Project collection response was not an array.');
      const collections = payload
        .filter((item) => !args.project_id || item?.projectIds?.includes(args.project_id))
        .map(collectionSummary);
      return toolReply('Project collections', page(collections, args.limit, args.offset));
    }
    const payload = await readLocal('/v1/outcomes/domains', fetchImpl);
    if (!Array.isArray(payload?.rows)) throw new Error('Domain outcome response did not contain rows.');
    const normalizedDomain = args.domain?.toLocaleLowerCase();
    const rows = payload.rows
      .filter((item) => !args.project_id || item?.projects?.some((project) => project?.projectId === args.project_id))
      .filter((item) => !normalizedDomain || String(item?.domain ?? '').toLocaleLowerCase() === normalizedDomain)
      .map(domainOutcomeSummary);
    const source = payload.source && typeof payload.source === 'object' ? payload.source : {};
    return toolReply('Domain outcomes', {
      family: 'domains',
      sourceStatus: {
        state: ['fresh', 'stale', 'refreshing', 'failed', 'unavailable'].includes(source.state) ? source.state : 'unknown',
        cadence: string(source.cadence, 40),
        observedAt: string(source.observedAt, 40),
        lastSuccessAt: string(source.lastSuccessAt, 40),
        period: string(source.period, 80),
        resultCount: finiteNumber(source.resultCount),
      },
      generatedAt: string(payload.generatedAt, 40),
      ...page(rows, args.limit, args.offset),
    });
  } catch (error) {
    const known = error?.code === 'INVALID_TOOL_ARGUMENTS' || /^Local (Site Health|dashboard)/u.test(error?.message ?? '');
    const message = known ? error.message : 'Local Site Health dashboard request failed.';
    return { isError: true, content: [{ type: 'text', text: message }] };
  }
}

export async function handleRpcMessage(message, fetchImpl = fetch) {
  if (!message || typeof message !== 'object' || Array.isArray(message) || message.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC request.' } };
  }
  const hasId = Object.hasOwn(message, 'id');
  if (!hasId) return undefined;
  const id = message.id;
  if (!(typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id)) || id === null)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC id.' } };
  }
  const params = message.params && typeof message.params === 'object' && !Array.isArray(message.params)
    ? message.params : {};
  if (message.method === 'initialize') {
    const requested = params.protocolVersion;
    return {
      jsonrpc: '2.0', id,
      result: {
        protocolVersion: typeof requested === 'string' ? requested : PROTOCOL_VERSION,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'site-health-local-operator', version: '0.1.0' },
        instructions: 'Read-only Site Health operator views through fixed local loopback routes. Results contain explicit allowlisted summaries only; owner notes, evidence detail, paths, credentials, and mutation controls are not exposed.',
      },
    };
  }
  if (message.method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (message.method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } };
  if (message.method === 'tools/call') {
    const name = params.name;
    const args = params.arguments ?? {};
    const result = typeof name === 'string'
      ? await executeTool(name, args, fetchImpl)
      : { isError: true, content: [{ type: 'text', text: 'Tool name is required.' }] };
    return { jsonrpc: '2.0', id, result };
  }
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found.' } };
}

async function runStdio() {
  let pending = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    pending = Buffer.concat([pending, chunk]);
    let newline = pending.indexOf(0x0a);
    while (newline !== -1) {
      const line = pending.subarray(0, newline);
      pending = pending.subarray(newline + 1);
      if (line.length > REQUEST_LINE_BYTES_MAX) {
        process.stderr.write('Site Health MCP discarded an oversized stdio request.\n');
      } else if (line.length > 0) {
        let response;
        try {
          response = await handleRpcMessage(JSON.parse(line.toString('utf8')));
        } catch {
          response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } };
        }
        if (response) process.stdout.write(`${JSON.stringify(response)}\n`);
      }
      newline = pending.indexOf(0x0a);
    }
    if (pending.length > REQUEST_LINE_BYTES_MAX) {
      pending = Buffer.alloc(0);
      process.stderr.write('Site Health MCP discarded an oversized stdio request.\n');
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await runStdio();
