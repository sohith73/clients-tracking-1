/** Wires the mirror to the real env, MongoDB, Discord and Baileys. Imported by the server. */
import makeWASocket, { Browsers, downloadMediaMessage, isJidNewsletter, isJidStatusBroadcast } from 'baileys';
import mongoose from 'mongoose';
import pino from 'pino';
import { createDiscordApi } from '../discordBot/discordApi.js';
import { createAuthStore } from './authStore.js';
import { createLock } from './lock.js';
import {
  DEFAULT_EXCLUDED, DEFAULT_MANAGERS, DEFAULT_PING_COOLDOWN_MS, DEFAULT_REPLY_PINGS, DEFAULT_WATCHERS,
  createNotifier, parseHandles, parseManagerMap, parseNumbers,
} from './notify.js';
import { createMirrorState, ensureMirrorIndexes, handleGroupsUpdate, handleUpsert } from './mirror.js';
import { createClientLookup } from './clientLookup.js';
import { createWhatsappRouter } from './routes.js';
import { DEFAULT_MIN_GROUPS, createTeamDetector } from './team.js';
import { createSecretBox } from './secretBox.js';
import { createSession } from './session.js';

let session = null;

const getDb = () => mongoose.connection.db;
const getGuildId = () => String(process.env.DISCORD_GUILD_ID || '').trim();

/** Built on first use, after dotenv and the Mongo connection are ready. */
function getSession() {
  if (session) return session;
  if (!getDb()) throw new Error('MongoDB is not connected yet');

  const enabled = process.env.WHATSAPP_MIRROR_ENABLED === 'true';
  const logger = pino({ level: 'warn' });
  let configError = null;
  let box = null;
  let discord = null;
  if (enabled) {
    try {
      if (!process.env.DISCORD_BOT_TOKEN || !getGuildId()) throw new Error('DISCORD_BOT_TOKEN and DISCORD_GUILD_ID are required');
      box = createSecretBox(process.env.WHATSAPP_AUTH_SECRET);
      discord = createDiscordApi({ token: process.env.DISCORD_BOT_TOKEN });
    } catch (err) {
      configError = err.message;
      console.error(`[whatsapp] not starting: ${configError}`);
    }
  }

  const authStore = createAuthStore({ db: getDb(), box, logger });
  const state = createMirrorState();
  const config = {
    guildId: getGuildId(),
    categoryName: String(process.env.DISCORD_WHATSAPP_CATEGORY_NAME || '').trim() || 'WhatsApp',
    roleId: String(process.env.DISCORD_WHATSAPP_ROLE_ID || '').trim(),
    botUserId: String(process.env.DISCORD_APPLICATION_ID || '').trim(),
    maxAttachmentBytes: Math.max(1, Number(process.env.DISCORD_WHATSAPP_MAX_UPLOAD_MB) || 10) * 1024 * 1024,
  };
  const pingMinutes = Number(process.env.DISCORD_WHATSAPP_PING_COOLDOWN_MIN);
  const notifier = discord
    ? createNotifier({
        db: getDb(),
        discord,
        config: {
          guildId: config.guildId,
          watchers: parseHandles(process.env.DISCORD_WHATSAPP_WATCHERS, DEFAULT_WATCHERS),
          replyPings: parseHandles(process.env.DISCORD_WHATSAPP_REPLY_PINGS, DEFAULT_REPLY_PINGS),
          managers: parseManagerMap(process.env.DISCORD_WHATSAPP_MANAGERS, DEFAULT_MANAGERS),
          // "none" clears the list.
          excluded: process.env.DISCORD_WHATSAPP_EXCLUDED_CSMS === 'none'
            ? []
            : parseHandles(process.env.DISCORD_WHATSAPP_EXCLUDED_CSMS, DEFAULT_EXCLUDED),
          teamNumbers: parseNumbers(process.env.WHATSAPP_TEAM_NUMBERS),
          pingCooldownMs: pingMinutes > 0 ? pingMinutes * 60_000 : DEFAULT_PING_COOLDOWN_MS,
        },
      })
    : null;
  const minGroups = Number(process.env.WHATSAPP_TEAM_MIN_GROUPS);
  // Mirrors client messages only, unless WHATSAPP_CLIENT_ONLY=false.
  const team = process.env.WHATSAPP_CLIENT_ONLY === 'false'
    ? null
    : createTeamDetector({
        db: getDb(),
        minGroups: Number.isInteger(minGroups) && minGroups >= 2 ? minGroups : DEFAULT_MIN_GROUPS,
        manualNumbers: parseNumbers(process.env.WHATSAPP_TEAM_NUMBERS),
      });

  const clients = createClientLookup({ db: getDb() });

  session = createSession({
    enabled,
    configError,
    authStore,
    lock: createLock({ db: getDb() }),
    makeSocket: (auth) =>
      makeWASocket({
        auth,
        logger,
        browser: Browsers.macOS('Chrome'),
        markOnlineOnConnect: false,
        syncFullHistory: false,
        shouldSyncHistoryMessage: () => false,
        shouldIgnoreJid: (jid) => isJidStatusBroadcast(jid) || isJidNewsletter(jid),
        getMessage: async () => undefined,
      }),
    onEvent: async (sock, event, { since, me }) => {
      const deps = {
        db: getDb(),
        discord,
        box,
        state,
        config,
        notifier,
        team,
        clients,
        me,
        connectedAt: since,
        now: () => Date.now(),
        logger: console,
        sock: {
          groupMetadata: (jid) => sock.groupMetadata(jid),
          fetchAllGroups: () => sock.groupFetchAllParticipating(),
          downloadMedia: (msg) => downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage }),
        },
      };
      if (event.upsert) await handleUpsert(event.upsert, deps);
      else await handleGroupsUpdate(event.groups, deps);
    },
  });
  return session;
}

export const whatsappRouter = createWhatsappRouter({ getSession, getDb, getGuildId });

/** Call once Mongo is connected. Never throws: a WhatsApp problem must not stop the HTTP server. */
export async function startWhatsappMirror() {
  try {
    if (process.env.WHATSAPP_MIRROR_ENABLED !== 'true') return;
    await ensureMirrorIndexes(getDb());
    await createAuthStore({ db: getDb() }).ensureIndexes();
    await getSession().autoStart();
  } catch (err) {
    console.error(`[whatsapp] start failed: ${String(err?.message || err).slice(0, 300)}`);
  }
}

/** Closes the socket and frees the lease, giving up after `timeoutMs` so shutdown never hangs. */
export async function closeWhatsappMirror(timeoutMs = 3000) {
  if (!session) return;
  let timer;
  try {
    await Promise.race([session.close(), new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); })]);
  } catch (err) {
    console.error(`[whatsapp] shutdown failed: ${String(err?.message || err).slice(0, 300)}`);
  } finally {
    clearTimeout(timer);
  }
}
