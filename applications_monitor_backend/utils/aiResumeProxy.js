// Relay for the AI Resume admin tab. The dashboard backend owns the per-client
// AI resume config and queue; this portal only forwards admin requests to its
// ops-gated /ops/ai-resume routes, server to server, so the ops key never
// reaches a browser.
//
// Contract with the caller: never throws, always returns { status, body }.
//   - The dashboard's status code and JSON body pass through unchanged.
//   - 401/403 from the dashboard means OPS_SECRET_KEY does not match. That is
//     a server misconfiguration, not the admin's session, so it becomes 502
//     (a passed-through 401 would look like "your login expired").
//   - A network failure or timeout becomes 502 dashboard_unreachable.
//   - A non-JSON answer becomes 502 dashboard_bad_response.

const DEFAULT_TIMEOUT_MS = 15000;

function joinUrl(baseUrl, path) {
  return `${String(baseUrl || '').replace(/\/+$/, '')}${path}`;
}

/**
 * Forward one request to the dashboard backend.
 * @param {object} o
 * @param {string} o.baseUrl   dashboard API base, e.g. https://dashboard-api.example.com
 * @param {string} o.opsKey    shared ops secret, sent as x-ops-key
 * @param {string} o.method    GET | PUT
 * @param {string} o.path      path under the base, already encoded
 * @param {object} [o.body]    JSON body for PUT
 * @param {Function} [o.fetchImpl]
 * @param {number} [o.timeoutMs]
 * @param {string} [o.context] short label for logs, never includes the key
 * @param {object} [o.logger]  console-like, injectable for tests
 */
export async function proxyToDashboard({
  baseUrl,
  opsKey,
  method = 'GET',
  path,
  body,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  context = '',
  logger = console,
}) {
  const url = joinUrl(baseUrl, path);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers = { 'x-ops-key': opsKey, accept: 'application/json' };
  const init = { method, headers, signal: controller.signal };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }

  let resp;
  try {
    resp = await fetchImpl(url, init);
  } catch (e) {
    const timedOut = e?.name === 'AbortError' || e?.name === 'TimeoutError';
    logger.error(`[ai-resume] ${context || `${method} ${path}`}: dashboard ${timedOut ? `timed out after ${timeoutMs}ms` : `unreachable (${e?.message || e})`}`);
    return { status: 502, body: { success: false, error: 'dashboard_unreachable' } };
  } finally {
    clearTimeout(timer);
  }

  let data;
  try {
    data = await resp.json();
  } catch (e) {
    logger.error(`[ai-resume] ${context || `${method} ${path}`}: dashboard answered ${resp.status} with a non-JSON body (${e?.message || e})`);
    return { status: 502, body: { success: false, error: 'dashboard_bad_response' } };
  }

  if (resp.status === 401 || resp.status === 403) {
    logger.error(`[ai-resume] ${context || `${method} ${path}`}: dashboard refused the ops key (${resp.status}); OPS_SECRET_KEY must match on both services`);
    return { status: 502, body: { success: false, error: 'dashboard_rejected_ops_key' } };
  }
  if (resp.status >= 500) {
    logger.error(`[ai-resume] ${context || `${method} ${path}`}: dashboard answered ${resp.status}`);
  }
  return { status: resp.status, body: data };
}

const emailPath = (email) => encodeURIComponent(String(email || '').trim().toLowerCase());

export function fetchAiResumeOverview(o) {
  return proxyToDashboard({ ...o, method: 'GET', path: '/ops/ai-resume/overview', context: 'overview' });
}

export function fetchAiResumeConfig({ email, ...o }) {
  return proxyToDashboard({ ...o, method: 'GET', path: `/ops/ai-resume/config/${emailPath(email)}`, context: `config GET ${email}` });
}

/**
 * Save prompt and/or engine. Only those two fields are forwarded; updatedBy is
 * always the signed-in admin, never a value the browser sent.
 */
export function saveAiResumeConfig({ email, input, updatedBy, ...o }) {
  const src = input && typeof input === 'object' ? input : {};
  const body = { updatedBy: String(updatedBy || '') };
  if (src.prompt !== undefined) body.prompt = src.prompt;
  if (src.engine !== undefined) body.engine = src.engine;
  return proxyToDashboard({ ...o, method: 'PUT', path: `/ops/ai-resume/config/${emailPath(email)}`, body, context: `config PUT ${email}` });
}
