/**
 * Thin Discord REST client for the onboarding bot. JSON in, JSON out, with
 * retry on 429 and 5xx, and a hard rule that no message can ever ping
 * @everyone, @here or a role: allowed_mentions.parse is always empty and only
 * explicitly listed user IDs may be mentioned.
 *
 * Errors carry a safe message: never the token, never the Authorization
 * header, and the response body is truncated.
 */

/** View Channel (1024) + Send Messages (2048) + Read Message History (65536). */
export const CHANNEL_VIEWER_PERMS = '68608';
/** View Channel only, used to hide a channel from @everyone. */
export const VIEW_CHANNEL = '1024';

export class DiscordApiError extends Error {
  /**
   * @param {string} message
   * @param {{status?: number, code?: number|null, retryAfterMs?: number|null, path?: string}} [info]
   */
  constructor(message, { status, code = null, retryAfterMs = null, path } = {}) {
    super(message);
    this.name = 'DiscordApiError';
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
    this.path = path;
  }
}

const ID_RE = /^\d{5,25}$/;
const MEMBER_PAGE_SIZE = 1000;

function assertId(value, label) {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw new TypeError(`Invalid Discord ${label}: expected a numeric snowflake string`);
  }
  return value;
}

function truncate(str, max) {
  const s = typeof str === 'string' ? str : '';
  return s.length > max ? s.slice(0, max) : s;
}

function mentionPolicy(allowedUserIds) {
  const users = Array.isArray(allowedUserIds) ? allowedUserIds.map((id) => assertId(String(id), 'user id')) : [];
  return { parse: [], users };
}

function messageBody({ content, embeds, components, allowedUserIds } = {}) {
  const body = { allowed_mentions: mentionPolicy(allowedUserIds) };
  if (content !== undefined && content !== null) body.content = truncate(String(content), 2000);
  if (embeds) body.embeds = embeds;
  if (components) body.components = components;
  return body;
}

/**
 * @param {object} opts
 * @param {string} opts.token Bot token (never logged or put in errors)
 */
export function createDiscordApi({
  token,
  fetchImpl = globalThis.fetch,
  baseUrl = 'https://discord.com/api/v10',
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  logger = console,
  maxRetries = 3,
} = {}) {
  if (!token || typeof token !== 'string') throw new Error('Discord bot token is required');
  if (typeof fetchImpl !== 'function') throw new Error('fetch implementation is required');

  /**
   * `body` may be a plain object (sent as JSON) or a FormData (multipart).
   * `label` replaces `path` in errors and logs when the path itself holds a secret (webhook token).
   * `secrets` are redacted from errors next to the bot token.
   * `retryUnsafe: false` stops retries after network errors and 5xx, where the request may already have been applied.
   */
  async function request(method, path, { body, query, auth = true, label = path, secrets = [], retryUnsafe = true } = {}) {
    const redact = (s) => [token, ...secrets].reduce((out, secret) => out.replaceAll(secret, '[redacted]'), s);
    let url = `${baseUrl}${path}`;
    if (query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) qs.set(k, String(v));
      const s = qs.toString();
      if (s) url += `?${s}`;
    }
    const headers = {
      ...(auth ? { Authorization: `Bot ${token}` } : {}),
      'User-Agent': 'FlashfireOnboardingBot (internal, 1.0)',
    };
    const init = { method, headers };
    if (body instanceof FormData) {
      init.body = body; // fetch sets the multipart boundary itself
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetchImpl(url, init);
      } catch (err) {
        // Network failure: retry like a 5xx, then surface a safe error.
        if (retryUnsafe && attempt < maxRetries) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw new DiscordApiError(`Discord ${method} ${label} network error: ${redact(truncate(String(err?.message || err), 120))}`, { status: 0, path: label });
      }

      if (res.status === 204) return null;

      const text = await res.text().catch(() => '');
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = null;
      }

      if (res.ok) return json;

      const code = json && typeof json.code === 'number' ? json.code : null;
      const safeBody = redact(truncate(text, 300));

      if (res.status === 429) {
        let retryAfterMs = null;
        if (json && typeof json.retry_after === 'number') retryAfterMs = Math.ceil(json.retry_after * 1000);
        else {
          const h = Number(res.headers?.get?.('retry-after'));
          if (Number.isFinite(h) && h >= 0) retryAfterMs = Math.ceil(h * 1000);
        }
        if (retryAfterMs === null) retryAfterMs = 1000;
        if (attempt < maxRetries) {
          logger?.warn?.(`[discord] 429 on ${method} ${label}, waiting ${retryAfterMs}ms`);
          await sleep(retryAfterMs);
          continue;
        }
        throw new DiscordApiError(`Discord ${method} ${label} rate limited after ${maxRetries} retries: ${safeBody}`, { status: 429, code, retryAfterMs, path: label });
      }

      if (res.status >= 500) {
        if (retryUnsafe && attempt < maxRetries) {
          await sleep(500 * 2 ** attempt);
          continue;
        }
        throw new DiscordApiError(`Discord ${method} ${label} failed with ${res.status}: ${safeBody}`, { status: res.status, code, path: label });
      }

      throw new DiscordApiError(`Discord ${method} ${label} failed with ${res.status}: ${safeBody}`, { status: res.status, code, path: label });
    }
  }

  const enc = encodeURIComponent;

  return {
    async listGuildChannels(guildId) {
      assertId(guildId, 'guild id');
      return request('GET', `/guilds/${enc(guildId)}/channels`);
    },

    async createTextChannel(guildId, { name, topic, parentId, permissionOverwrites } = {}) {
      assertId(guildId, 'guild id');
      const body = { name, type: 0 };
      if (topic) body.topic = truncate(topic, 1024);
      if (parentId) {
        assertId(parentId, 'category id');
        body.parent_id = String(parentId);
      }
      if (Array.isArray(permissionOverwrites) && permissionOverwrites.length) body.permission_overwrites = permissionOverwrites;
      return request('POST', `/guilds/${enc(guildId)}/channels`, { body });
    },

    /**
     * Lets each user see, read and write in a (private) channel. Idempotent, one PUT per user.
     * Needs Manage Roles or Administrator on the bot.
     */
    async grantChannelAccess(channelId, userIds = []) {
      assertId(channelId, 'channel id');
      for (const userId of [...new Set((userIds || []).map(String))]) {
        assertId(userId, 'user id');
        await request('PUT', `/channels/${enc(channelId)}/permissions/${enc(userId)}`, {
          body: { type: 1, allow: CHANNEL_VIEWER_PERMS, deny: '0' },
        });
      }
    },

    /** Channel category (type 4). Needs Manage Channels. */
    async createCategory(guildId, { name, permissionOverwrites } = {}) {
      assertId(guildId, 'guild id');
      const body = { name: truncate(String(name ?? ''), 100), type: 4 };
      if (Array.isArray(permissionOverwrites) && permissionOverwrites.length) body.permission_overwrites = permissionOverwrites;
      return request('POST', `/guilds/${enc(guildId)}/channels`, { body });
    },

    /** Incoming webhook for one channel. Needs Manage Webhooks. */
    async createWebhook(channelId, { name } = {}) {
      assertId(channelId, 'channel id');
      return request('POST', `/channels/${enc(channelId)}/webhooks`, { body: { name: truncate(String(name ?? ''), 80) } });
    },

    /**
     * Posts through a webhook, with optional files as multipart. Never pings anyone.
     * Only 429 is retried: after a network error or 5xx the message may already be posted.
     * @param {string} webhookId
     * @param {string} webhookToken secret, never appears in errors
     * @param {{content?: string, username?: string, avatarUrl?: string, files?: Array<{name: string, data: Buffer, contentType?: string}>}} [message]
     * @param {{wait?: boolean}} [opts] wait=true returns the created message
     */
    async executeWebhook(webhookId, webhookToken, { content, username, avatarUrl, files } = {}, { wait = true } = {}) {
      assertId(webhookId, 'webhook id');
      if (typeof webhookToken !== 'string' || !/^[\w.-]+$/.test(webhookToken)) throw new TypeError('Invalid Discord webhook token');
      const payload = { allowed_mentions: { parse: [] } };
      if (content) payload.content = truncate(String(content), 2000);
      if (username) payload.username = truncate(String(username), 80);
      if (avatarUrl) payload.avatar_url = avatarUrl;
      let body = payload;
      if (files?.length) {
        body = new FormData();
        body.append('payload_json', JSON.stringify(payload));
        files.forEach((f, i) => body.append(`files[${i}]`, new Blob([f.data], { type: f.contentType || 'application/octet-stream' }), f.name));
      }
      return request('POST', `/webhooks/${enc(webhookId)}/${enc(webhookToken)}`, {
        body,
        query: { wait },
        auth: false,
        label: `/webhooks/${webhookId}/:token`,
        secrets: [webhookToken],
        retryUnsafe: false,
      });
    },

    async getChannel(channelId) {
      assertId(channelId, 'channel id');
      return request('GET', `/channels/${enc(channelId)}`);
    },

    /** Renames a channel. Discord allows about 2 renames per 10 minutes per channel, so callers rename only on change. Needs Manage Channels. */
    async renameChannel(channelId, name) {
      assertId(channelId, 'channel id');
      return request('PATCH', `/channels/${enc(channelId)}`, { body: { name: truncate(String(name ?? ''), 100) } });
    },

    async createThread(channelId, { name, autoArchiveDuration = 10080 } = {}) {
      assertId(channelId, 'channel id');
      return request('POST', `/channels/${enc(channelId)}/threads`, {
        body: { name: truncate(String(name ?? ''), 100), auto_archive_duration: autoArchiveDuration, type: 11 },
      });
    },

    async unarchiveThread(threadId) {
      assertId(threadId, 'thread id');
      return request('PATCH', `/channels/${enc(threadId)}`, { body: { archived: false } });
    },

    async postMessage(channelId, opts = {}) {
      assertId(channelId, 'channel id');
      return request('POST', `/channels/${enc(channelId)}/messages`, { body: messageBody(opts) });
    },

    async editMessage(channelId, messageId, opts = {}) {
      assertId(channelId, 'channel id');
      assertId(messageId, 'message id');
      return request('PATCH', `/channels/${enc(channelId)}/messages/${enc(messageId)}`, { body: messageBody(opts) });
    },

    async searchGuildMembers(guildId, query, limit = 10) {
      assertId(guildId, 'guild id');
      return request('GET', `/guilds/${enc(guildId)}/members/search`, { query: { query: String(query ?? ''), limit } });
    },

    async listGuildMembers(guildId, { limit = 1000 } = {}) {
      assertId(guildId, 'guild id');
      const all = [];
      let after;
      while (all.length < limit) {
        const page = await request('GET', `/guilds/${enc(guildId)}/members`, {
          query: { limit: MEMBER_PAGE_SIZE, after },
        });
        if (!Array.isArray(page) || page.length === 0) break;
        all.push(...page);
        if (page.length < MEMBER_PAGE_SIZE) break;
        after = page[page.length - 1]?.user?.id;
        if (!after) break;
      }
      return all.slice(0, limit);
    },
  };
}
