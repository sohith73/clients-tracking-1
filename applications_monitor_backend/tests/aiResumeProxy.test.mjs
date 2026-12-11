// AI Resume relay to the dashboard backend. Run with the rest of the suite: npm test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  proxyToDashboard,
  fetchAiResumeOverview,
  fetchAiResumeConfig,
  saveAiResumeConfig,
} from '../utils/aiResumeProxy.js';

const quietLogger = () => {
  const lines = [];
  return { lines, error: (m) => lines.push(m), warn: (m) => lines.push(m), log: () => {} };
};

const fakeDashboard = (status, body, { badJson = false } = {}) => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init: { ...init, body: init.body === undefined ? undefined : JSON.parse(init.body) } });
    return {
      status,
      ok: status >= 200 && status < 300,
      json: async () => { if (badJson) throw new SyntaxError('Unexpected token <'); return body; },
    };
  };
  return { fetchImpl, calls };
};

const base = { baseUrl: 'https://dash.example/', opsKey: 'k1' };

test('overview: GET with the ops key; status and body pass through unchanged', async () => {
  const payload = { success: true, rows: [{ email: 'a@x.com', engine: 'claude' }], totals: { clients: 1, gemini: 0, claude: 1, codex: 0, pending: 0 } };
  const { fetchImpl, calls } = fakeDashboard(200, payload);
  const r = await fetchAiResumeOverview({ ...base, fetchImpl });
  assert.deepEqual(r, { status: 200, body: payload });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://dash.example/ops/ai-resume/overview');
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.headers['x-ops-key'], 'k1');
  assert.equal(calls[0].init.body, undefined);
  assert.ok(calls[0].init.signal, 'request carries an abort signal');
});

test('config GET: the email is encoded into the path', async () => {
  const { fetchImpl, calls } = fakeDashboard(200, { success: true, config: {}, recentJobs: [] });
  await fetchAiResumeConfig({ ...base, email: 'Asha+test/x@Example.com', fetchImpl });
  assert.equal(calls[0].url, 'https://dash.example/ops/ai-resume/config/asha%2Btest%2Fx%40example.com');
});

test('config PUT: forwards only prompt and engine, updatedBy is the server-side admin', async () => {
  const { fetchImpl, calls } = fakeDashboard(200, { success: true, config: { engine: 'codex' } });
  const r = await saveAiResumeConfig({
    ...base,
    email: 'a@x.com',
    input: { prompt: 'Be concise', engine: 'codex', updatedBy: 'spoofed@evil.com', email: 'other@x.com', extra: 1 },
    updatedBy: 'admin@flashfire.com',
    fetchImpl,
  });
  assert.equal(r.status, 200);
  assert.equal(calls[0].init.method, 'PUT');
  assert.equal(calls[0].init.headers['content-type'], 'application/json');
  assert.deepEqual(calls[0].init.body, { updatedBy: 'admin@flashfire.com', prompt: 'Be concise', engine: 'codex' });
});

test('config PUT: an engine-only change does not send a prompt', async () => {
  const { fetchImpl, calls } = fakeDashboard(200, { success: true });
  await saveAiResumeConfig({ ...base, email: 'a@x.com', input: { engine: 'gemini' }, updatedBy: 'admin@x.com', fetchImpl });
  assert.deepEqual(calls[0].init.body, { updatedBy: 'admin@x.com', engine: 'gemini' });
});

test('4xx answers from the dashboard pass through with their body', async () => {
  const bad = await saveAiResumeConfig({ ...base, email: 'a@x.com', input: { engine: 'gpt' }, updatedBy: 'a', fetchImpl: fakeDashboard(400, { success: false, error: 'bad engine' }).fetchImpl });
  assert.deepEqual(bad, { status: 400, body: { success: false, error: 'bad engine' } });
  const long = await saveAiResumeConfig({ ...base, email: 'a@x.com', input: { prompt: 'x' }, updatedBy: 'a', fetchImpl: fakeDashboard(422, { success: false, error: 'prompt_too_long' }).fetchImpl });
  assert.deepEqual(long, { status: 422, body: { success: false, error: 'prompt_too_long' } });
});

test('a refused ops key becomes 502, never a 401 the browser would read as a lost session', async () => {
  const logger = quietLogger();
  const r = await fetchAiResumeOverview({ ...base, fetchImpl: fakeDashboard(401, { message: 'unauthorized' }).fetchImpl, logger });
  assert.deepEqual(r, { status: 502, body: { success: false, error: 'dashboard_rejected_ops_key' } });
  assert.equal(logger.lines.length, 1);
  assert.ok(!logger.lines.join('\n').includes('k1'), 'ops key never logged');
});

test('network failure and timeout become 502 dashboard_unreachable and are logged without the key', async () => {
  const logger = quietLogger();
  const down = await fetchAiResumeOverview({ ...base, opsKey: 'secret-ops', fetchImpl: async () => { throw new Error('ECONNREFUSED'); }, logger });
  assert.deepEqual(down, { status: 502, body: { success: false, error: 'dashboard_unreachable' } });

  const hang = (url, init) => new Promise((_, reject) => {
    init.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; reject(e); });
  });
  const timedOut = await fetchAiResumeConfig({ ...base, opsKey: 'secret-ops', email: 'a@x.com', fetchImpl: hang, timeoutMs: 20, logger });
  assert.deepEqual(timedOut, { status: 502, body: { success: false, error: 'dashboard_unreachable' } });

  assert.equal(logger.lines.length, 2);
  assert.match(logger.lines[0], /ECONNREFUSED/);
  assert.match(logger.lines[1], /timed out after 20ms/);
  assert.ok(!logger.lines.join('\n').includes('secret-ops'));
});

test('a non-JSON answer (an HTML error page) becomes 502 dashboard_bad_response', async () => {
  const logger = quietLogger();
  const r = await proxyToDashboard({ ...base, path: '/ops/ai-resume/overview', fetchImpl: fakeDashboard(502, null, { badJson: true }).fetchImpl, logger });
  assert.deepEqual(r, { status: 502, body: { success: false, error: 'dashboard_bad_response' } });
});
