/**
 * The Claude connector: a remote MCP server at /mcp (Streamable HTTP, stateless, JSON responses).
 *
 * Auth is one shared API key, sent by Claude as "Authorization: Bearer <key>" (Claude's "API key" sign-in).
 * WHATSAPP_MCP_TOKEN holds it; a comma-separated list lets an old and a new key work together while rotating.
 * No key configured means the endpoint answers 503 and nothing is exposed.
 * Every tool call is written to mcp_audit (180 days).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { Router } from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createTools, ensureMcpIndexes, isUserError } from './tools.js';

export const MIN_TOKEN_LENGTH = 32;
const RESULT_MAX_CHARS = 60_000;
const REQUESTS_PER_MINUTE = 120;
const BAD_KEYS_PER_10_MIN = 20;

export const SERVER_INSTRUCTIONS = [
  'Flashfire client tracking: the WhatsApp groups with our clients, their messages, and the client database.',
  'Times are stored in UTC; the team works in IST (UTC+5:30), so show IST to people.',
  'A "group" is one client WhatsApp group. Find it with list_groups, then use its group_id.',
  'For database questions call db_collections first, then db_find, db_count or db_aggregate. Everything is read only.',
  'send_whatsapp_message writes to a real client. Always show the user the group name and the exact text first and send only after they say yes.',
].join(' ');

const digest = (s) => createHash('sha256').update(String(s)).digest();

export function parseTokens(raw) {
  return String(raw || '').split(',').map((t) => t.trim()).filter((t) => t.length >= MIN_TOKEN_LENGTH);
}

/** Fixed one-minute and ten-minute windows, in memory. Enough for one server instance. */
function windowCounter(windowMs, max, now) {
  const hits = new Map();
  return (key) => {
    const t = now();
    const cur = hits.get(key);
    if (!cur || t - cur.start >= windowMs) {
      hits.set(key, { start: t, n: 1 });
      if (hits.size > 5000) hits.clear();
      return { ok: true };
    }
    cur.n += 1;
    return cur.n > max ? { ok: false, retryAfter: Math.ceil((cur.start + windowMs - t) / 1000) } : { ok: true };
  };
}

const clip = (text) => (text.length > RESULT_MAX_CHARS
  ? `${text.slice(0, RESULT_MAX_CHARS)}\n... [cut at ${RESULT_MAX_CHARS} characters: ask for fewer rows, a smaller limit or a projection]`
  : text);

/**
 * @param {object} deps
 * @param {() => object} deps.getDb
 * @param {object} deps.whatsapp {status(), sendText(jid, text)}
 * @param {string} [deps.tokens] raw WHATSAPP_MCP_TOKEN
 * @param {object} [deps.config] passed to createTools
 */
export function createMcpRouter({ getDb, whatsapp, tokens = process.env.WHATSAPP_MCP_TOKEN, config = {}, now = () => Date.now(), logger = console }) {
  const router = Router();
  const keys = parseTokens(tokens).map(digest);
  if (String(tokens || '').trim() && !keys.length) {
    logger.error(`[mcp] WHATSAPP_MCP_TOKEN is set but shorter than ${MIN_TOKEN_LENGTH} characters, so the connector stays off`);
  }
  const perMinute = windowCounter(60_000, REQUESTS_PER_MINUTE, now);
  const badKeys = windowCounter(10 * 60_000, BAD_KEYS_PER_10_MIN, now);
  const tools = createTools({ getDb, whatsapp, config, now, logger });
  let indexes = null;

  const fail = (res, status, message, extra = {}) => res.status(status).set(extra).json({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });

  router.use((req, res, next) => {
    if (!keys.length) return fail(res, 503, 'The Claude connector is not configured on this server');
    const ip = req.ip || 'unknown';
    const header = String(req.get('authorization') || '');
    const given = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const match = given && keys.some((k) => timingSafeEqual(k, digest(given)));
    if (!match) {
      const limited = badKeys(ip);
      if (!limited.ok) return fail(res, 429, 'Too many failed attempts', { 'Retry-After': String(limited.retryAfter) });
      return fail(res, 401, 'Missing or wrong API key', { 'WWW-Authenticate': 'Bearer realm="flashfire-whatsapp"' });
    }
    const limited = perMinute('all');
    if (!limited.ok) return fail(res, 429, 'Too many requests, slow down', { 'Retry-After': String(limited.retryAfter) });
    next();
  });

  async function audit(entry) {
    try {
      await getDb()?.collection('mcp_audit').insertOne(entry);
    } catch (err) {
      logger.error(`[mcp] audit write failed: ${String(err?.message || err).slice(0, 200)}`);
    }
  }

  function buildServer() {
    const server = new McpServer({ name: 'flashfire-whatsapp', version: '1.0.0' }, { instructions: SERVER_INSTRUCTIONS });
    for (const tool of tools) {
      server.registerTool(
        tool.name,
        { title: tool.title, description: tool.description, inputSchema: tool.inputSchema, annotations: tool.annotations },
        async (args = {}) => {
          const started = now();
          const entry = { at: new Date(started), tool: tool.name, args: JSON.stringify(args).slice(0, 5000) };
          try {
            const result = await tool.run(args);
            await audit({ ...entry, ok: true, ms: now() - started });
            return { content: [{ type: 'text', text: clip(JSON.stringify(result, null, 1)) }] };
          } catch (err) {
            const known = isUserError(err);
            const message = known ? err.message : 'The server hit an error running this tool. It has been logged.';
            if (!known) logger.error(`[mcp] ${tool.name} failed: ${String(err?.stack || err).slice(0, 500)}`);
            await audit({ ...entry, ok: false, ms: now() - started, error: String(err?.message || err).slice(0, 500) });
            return { isError: true, content: [{ type: 'text', text: message }] };
          }
        },
      );
    }
    return server;
  }

  router.post('/', async (req, res) => {
    if (getDb()) {
      indexes ??= ensureMcpIndexes(getDb()).catch((err) => {
        indexes = null;
        logger.error(`[mcp] index setup failed: ${String(err?.message || err).slice(0, 200)}`);
      });
      await indexes;
    }
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logger.error(`[mcp] request failed: ${String(err?.message || err).slice(0, 300)}`);
      if (!res.headersSent) fail(res, 500, 'Internal server error');
    }
  });

  // Stateless server: no event stream to open and no session to end.
  router.all('/', (req, res) => fail(res, 405, 'Method not allowed', { Allow: 'POST' }));

  return router;
}
