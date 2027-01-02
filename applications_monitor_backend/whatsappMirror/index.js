/** Wires the mirror to the real env, MongoDB, Discord and Baileys. Imported by the server. */
import makeWASocket, { Browsers, downloadMediaMessage, isJidNewsletter, isJidStatusBroadcast } from 'baileys';
import mongoose from 'mongoose';
import pino from 'pino';
import { createDiscordApi } from '../discordBot/discordApi.js';
import { createAuthStore } from './authStore.js';
import { createLock } from './lock.js';
import {
  DEFAULT_EXCLUDED, DEFAULT_MANAGERS, DEFAULT_PING_COOLDOWN_MS, DEFAULT_PING_DELAY_MS, DEFAULT_PING_MAX_DELAY_MS,
  DEFAULT_REPLY_PINGS, DEFAULT_WATCHERS, createNotifier, parseHandles, parseManagerMap, parseNumbers,
} from './notify.js';
import { createDraftHandler, ensureHistoryIndexes } from './aiDraft.js';
import { createActionHandler } from './actions.js';
import { createClientFacts } from './clientFacts.js';
import { DEFAULT_ROLE_THRESHOLD, createSignalEngine, ensureSignalIndexes } from './signals.js';
import { createMirrorState, ensureMirrorIndexes, handleGroupsUpdate, handleUpsert } from './mirror.js';
import { createClientLookup } from './clientLookup.js';
import { createWhatsappRouter } from './routes.js';
import { DEFAULT_MIN_GROUPS, createTeamDetector } from './team.js';
import { createSecretBox } from './secretBox.js';
import { createSession } from './session.js';

let session = null;
let notifierRef = null;
let pingTimer = null;
let draftHandler = null;
let actionHandler = null;
/** clients-tracking frontend, for links in tags. Same order as attendance/notify.js. */
const appUrl = () => (
  process.env.APP_URL?.trim() || process.env.FRONTEND_URL?.trim() || process.env.CORS_ORIGIN?.split(',')[0]?.trim() || 'https://dashboardtracking.vercel.app'
).replace(/\/$/, '');
const openAiKey = () => String(process.env.OPENAI_API_KEY || '').trim();
const draftModel = () => String(process.env.WHATSAPP_AI_DRAFT_MODEL || process.env.OPENAI_MODEL || '').trim() || 'gpt-4o-mini';
/** How often due reply tags are looked for. */
const PING_SWEEP_MS = 20_000;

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
  const minutes = (name, fallbackMs) => {
    const raw = process.env[name];
    const n = Number(raw);
    return raw !== undefined && String(raw).trim() !== '' && Number.isFinite(n) && n >= 0 ? n * 60_000 : fallbackMs;
  };
  const notifier = discord
    ? createNotifier({
        db: getDb(),
        discord,
        // Reads each burst for signals (roles, resume, interviews, complaints). Off with WHATSAPP_SIGNALS=false.
        signals: process.env.WHATSAPP_SIGNALS === 'false' ? null : createSignalEngine({
          db: getDb(),
          apiKey: openAiKey(),
          model: draftModel(),
          facts: createClientFacts({ db: getDb() }),
          roleThreshold: Number(process.env.WHATSAPP_ROLE_COMPLAINTS) >= 1 ? Math.floor(Number(process.env.WHATSAPP_ROLE_COMPLAINTS)) : DEFAULT_ROLE_THRESHOLD,
        }),
        config: {
          appUrl: appUrl(),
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
          pingDelayMs: minutes('DISCORD_WHATSAPP_PING_DELAY_MIN', DEFAULT_PING_DELAY_MS),
          pingMaxDelayMs: minutes('DISCORD_WHATSAPP_PING_MAX_DELAY_MIN', DEFAULT_PING_MAX_DELAY_MS),
          draftButton: process.env.WHATSAPP_AI_DRAFT !== 'false',
        },
      })
    : null;
  notifierRef = notifier;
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

/** What the Claude connector (mcp/) needs from the mirror: connection status and sending text. */
export const whatsappBridge = {
  status: () => {
    try {
      return getSession().getStatus();
    } catch (err) {
      return { state: 'error', lastError: String(err?.message || err).slice(0, 200) };
    }
  },
  sendText: (jid, text) => getSession().sendText(jid, text),
};

/**
 * Handles the "AI draft" button. Pass to registerDiscordRoutes as extraInteractions.
 * Returns null for any other click, so the onboarding bot keeps its own buttons.
 */
export async function handleWhatsappInteraction(interaction) {
  if (!String(interaction?.data?.custom_id ?? '').startsWith('wa:')) return null;
  if (!getDb()) return { body: { type: 4, data: { content: 'Not ready yet, please try again.', flags: 64 } } };
  draftHandler ??= createDraftHandler({
    db: getDb(),
    applicationId: String(process.env.DISCORD_APPLICATION_ID || '').trim(),
    apiKey: openAiKey(),
    model: draftModel(),
  });
  if (!actionHandler) {
    // Loaded on first click so this module does not pull the onboarding controller in at import time.
    const { patchOnboardingJob } = await import('../controllers/onboardingController.js');
    actionHandler = createActionHandler({ db: getDb(), patchOnboardingJob });
  }
  return draftHandler.handle(interaction) || (await actionHandler.handle(interaction)) || {
    body: { type: 4, data: { content: 'Not supported.', flags: 64 } },
  };
}

/** Sends reply tags whose quiet window is over. Runs on a timer; one run at a time. */
let sweeping = false;
async function sweepPings() {
  if (sweeping || !notifierRef) return;
  sweeping = true;
  try {
    await notifierRef.sendDuePings();
  } catch (err) {
    console.error(`[whatsapp] ping sweep failed: ${String(err?.message || err).slice(0, 300)}`);
  } finally {
    sweeping = false;
  }
}

/** Call once Mongo is connected. Never throws: a WhatsApp problem must not stop the HTTP server. */
export async function startWhatsappMirror() {
  try {
    if (process.env.WHATSAPP_MIRROR_ENABLED !== 'true') return;
    await ensureMirrorIndexes(getDb());
    const days = Number(process.env.WHATSAPP_HISTORY_DAYS);
    await ensureHistoryIndexes(getDb(), days > 0 ? days : undefined);
    await ensureSignalIndexes(getDb());
    await createAuthStore({ db: getDb() }).ensureIndexes();
    getSession();
    pingTimer ??= setInterval(sweepPings, PING_SWEEP_MS);
    pingTimer.unref?.();
    await getSession().autoStart();
  } catch (err) {
    console.error(`[whatsapp] start failed: ${String(err?.message || err).slice(0, 300)}`);
  }
}

/** Closes the socket and frees the lease, giving up after `timeoutMs` so shutdown never hangs. */
export async function closeWhatsappMirror(timeoutMs = 3000) {
  if (pingTimer) clearInterval(pingTimer);
  pingTimer = null;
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
