/**
 * The one WhatsApp Web connection of this process.
 * States: disabled | logged_out | connecting | qr | open | conflict | error.
 * The socket, auth store and lease are injected so tests run with fakes.
 */
import { DisconnectReason } from 'baileys';
import QRCode from 'qrcode';
import { LOCK_RENEW_MS, LOCK_TTL_MS } from './lock.js';

const SILENCE_MS = 15 * 60_000;
const WATCH_EVERY_MS = 60_000;
const MAX_ATTEMPTS = 10;
const LOCK_RETRY_MS = 30_000;
const PASSIVE_STOP = new Set([DisconnectReason.forbidden, DisconnectReason.multideviceMismatch]);

export class MirrorError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * @param {object} deps
 * @param {boolean} deps.enabled
 * @param {string} [deps.configError] why the mirror cannot run even though it is enabled
 * @param {object} deps.authStore see authStore.js
 * @param {object} deps.lock see lock.js
 * @param {(auth: object) => object} deps.makeSocket returns a Baileys socket
 * @param {(sock: object, events: {upsert: object}|{groups: object[]}, info: {since: Date, me: object}) => Promise<void>} deps.onEvent
 */
export function createSession({ enabled, configError = null, authStore, lock, makeSocket, onEvent, logger = console, now = () => Date.now() }) {
  let state = !enabled ? 'disabled' : configError ? 'error' : 'logged_out';
  let lastError = enabled ? configError : null;
  let sock = null;
  let generation = 0; // events from a replaced socket are ignored
  let qrDataUrl = null;
  let pairingCode = null;
  let me = null;
  let connectedAt = null;
  let mirrorSince = null; // first open of this session; survives reconnects so offline messages are not dropped
  let lastEventAt = null;
  let lockHolder = null;
  let attempts = 0;
  let reconnectTimer = null;
  let renewTimer = null;
  let watchTimer = null;
  let lockRetryTimer = null;
  let renewedAt = 0;
  let saving = Promise.resolve();
  let opening = null;
  let closed = false;

  const describe = (err) => String(err?.message || err || 'unknown error').slice(0, 300);

  function assertUsable() {
    if (!enabled) throw new MirrorError(503, 'WhatsApp mirror is disabled (WHATSAPP_MIRROR_ENABLED is not "true")');
    if (configError) throw new MirrorError(503, configError);
    if (closed) throw new MirrorError(503, 'The server is shutting down');
  }

  function dropSocket() {
    generation++;
    clearInterval(watchTimer);
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    const old = sock;
    sock = null;
    qrDataUrl = null;
    pairingCode = null;
    connectedAt = null;
    if (old) {
      Promise.resolve()
        .then(() => old.end(undefined))
        .catch((err) => logger.warn(`[whatsapp] closing socket failed: ${describe(err)}`));
    }
  }

  async function releaseLock() {
    clearInterval(renewTimer);
    renewTimer = null;
    try {
      await lock.release();
    } catch (err) {
      logger.error(`[whatsapp] lock release failed: ${describe(err)}`);
    }
  }

  /** Stop for good until someone presses connect again. */
  async function halt(nextState, error) {
    dropSocket();
    mirrorSince = null;
    state = nextState;
    lastError = error;
    await releaseLock();
  }

  async function takeLock() {
    if (!(await lock.acquire())) {
      lockHolder = await lock.currentHolder();
      return false;
    }
    lockHolder = null;
    renewedAt = now();
    clearInterval(renewTimer);
    renewTimer = setInterval(renew, LOCK_RENEW_MS);
    renewTimer.unref?.();
    return true;
  }

  async function renew() {
    try {
      if (await lock.renew()) {
        renewedAt = now();
        return;
      }
      lockHolder = await lock.currentHolder();
      logger.error('[whatsapp] lost the connection lease, disconnecting');
      await halt('conflict', 'Another server instance took over the WhatsApp connection');
    } catch (err) {
      logger.error(`[whatsapp] lease renewal failed: ${describe(err)}`);
      if (now() - renewedAt >= LOCK_TTL_MS) await halt('error', 'Lost the database lease for the WhatsApp connection');
    }
  }

  function scheduleReconnect(delayMs) {
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      open().catch((err) => {
        logger.error(`[whatsapp] reconnect failed: ${describe(err)}`);
        retryLater(err).catch((e) => logger.error(`[whatsapp] could not schedule a retry: ${describe(e)}`));
      });
    }, delayMs);
    reconnectTimer.unref?.();
  }

  async function retryLater(error) {
    attempts++;
    if (attempts > MAX_ATTEMPTS) return halt('error', `Gave up after ${MAX_ATTEMPTS} attempts: ${describe(error)}`);
    state = 'connecting';
    lastError = describe(error);
    scheduleReconnect(Math.min(60_000, 1000 * 2 ** (attempts - 1)));
  }

  async function onClose(error) {
    const code = error?.output?.statusCode;
    dropSocket();
    const gen = generation; // a logout, connect or shutdown during an await below supersedes this close
    state = 'connecting';
    logger.warn(`[whatsapp] connection closed (code ${code ?? 'none'}): ${describe(error)}`);
    if (code === DisconnectReason.loggedOut) {
      await saving;
      await authStore.clear();
      if (gen !== generation) return;
      return halt('logged_out', 'WhatsApp logged this device out. Link it again.');
    }
    if (code === DisconnectReason.connectionReplaced) return halt('conflict', 'Another client opened this WhatsApp session');
    if (PASSIVE_STOP.has(code)) return halt('error', `WhatsApp refused the connection (code ${code})`);
    await saving;
    if (gen !== generation) return;
    if (code === DisconnectReason.restartRequired) {
      return scheduleReconnect(0);
    }
    // Not linked yet: the QR codes ran out or the pairing failed. Do not loop on new QR codes.
    const linked = await authStore.isLinked();
    if (gen !== generation) return;
    if (!linked) return halt('logged_out', 'Linking timed out. Press connect to get a new code.');
    return retryLater(error);
  }

  async function onConnectionUpdate(gen, update) {
    if (update.qr) {
      const url = await QRCode.toDataURL(update.qr);
      if (gen !== generation) return;
      qrDataUrl = url;
      state = 'qr';
    }
    if (update.connection === 'open') {
      attempts = 0;
      state = 'open';
      lastError = null;
      qrDataUrl = null;
      pairingCode = null;
      connectedAt = new Date(now());
      mirrorSince ??= connectedAt;
      me = { id: sock.user?.id || null, name: sock.user?.name || sock.user?.verifiedName || null };
    } else if (update.connection === 'close') {
      await onClose(update.lastDisconnect?.error);
    }
  }

  function watch() {
    clearInterval(watchTimer);
    lastEventAt = new Date(now());
    watchTimer = setInterval(() => {
      if (state !== 'open' || now() - lastEventAt.getTime() < SILENCE_MS) return;
      logger.warn('[whatsapp] no events for 15 minutes, reconnecting');
      dropSocket();
      state = 'connecting';
      scheduleReconnect(0);
    }, WATCH_EVERY_MS);
    watchTimer.unref?.();
  }

  async function open() {
    dropSocket();
    const gen = generation;
    state = 'connecting';
    await saving;
    const auth = await authStore.load();
    if (gen !== generation || closed) return;
    const next = makeSocket(auth.state);
    sock = next;
    watch();

    const listen = (event, handler) =>
      next.ev.on(event, (payload) => {
        if (gen !== generation) return;
        lastEventAt = new Date(now());
        Promise.resolve()
          .then(() => handler(payload))
          .catch((err) => logger.error(`[whatsapp] ${event} handler failed: ${describe(err)}`));
      });

    listen('creds.update', () => {
      saving = saving.then(auth.saveCreds).catch((err) => logger.error(`[whatsapp] saving credentials failed: ${describe(err)}`));
    });
    listen('connection.update', (update) => onConnectionUpdate(gen, update));
    const info = () => ({ since: mirrorSince ?? new Date(now()), me });
    listen('messages.upsert', (upsert) => onEvent(next, { upsert }, info()));
    listen('groups.update', (groups) => onEvent(next, { groups }, info()));
  }

  /** Connect if the lease is free. Concurrent callers share one attempt. */
  function start() {
    opening ??= (async () => {
      clearTimeout(lockRetryTimer);
      if (!(await takeLock())) {
        state = 'conflict';
        lastError = 'Another server instance holds the WhatsApp connection';
        return false;
      }
      attempts = 0;
      lastError = null;
      try {
        // Leftovers of a pairing that never completed would be treated as a login and rejected.
        if (!(await authStore.isLinked())) await authStore.clear();
        await open();
      } catch (err) {
        await halt('error', describe(err));
        throw err;
      }
      return true;
    })().finally(() => {
      opening = null;
    });
    return opening;
  }

  return {
    getStatus() {
      return { enabled, state, qrDataUrl, pairingCode, me, connectedAt, lastEventAt, lastError, lockHolder };
    },

    async connect() {
      assertUsable();
      if (state === 'open') throw new MirrorError(409, 'WhatsApp is already connected');
      if (sock || reconnectTimer) return this.getStatus();
      if (!(await start())) throw new MirrorError(409, lastError);
      return this.getStatus();
    },

    /** Boot: reconnect a linked session, waiting out the previous instance's lease if needed. */
    async autoStart() {
      if (!enabled || configError || closed || sock) return;
      let linked;
      try {
        linked = await authStore.isLinked();
      } catch (err) {
        state = 'error';
        lastError = `Stored session cannot be read (was WHATSAPP_AUTH_SECRET changed?): ${describe(err)}`;
        throw err;
      }
      if (!linked || (await start())) return;
      lockRetryTimer = setTimeout(() => {
        this.autoStart().catch((err) => logger.error(`[whatsapp] auto connect failed: ${describe(err)}`));
      }, LOCK_RETRY_MS);
      lockRetryTimer.unref?.();
    },

    /** Sends a text message from the linked number. Only works on the instance that holds the open socket. */
    async sendText(jid, text) {
      assertUsable();
      const current = sock;
      if (!current || state !== 'open') {
        throw new MirrorError(503, lockHolder ? 'WhatsApp is connected on another server instance' : 'WhatsApp is not connected');
      }
      const sent = await current.sendMessage(jid, { text });
      lastEventAt = new Date(now());
      return { id: sent?.key?.id || null };
    },

    async requestPairingCode(phone) {
      assertUsable();
      const current = sock;
      if (!current || (state !== 'qr' && state !== 'connecting') || (await authStore.isLinked())) {
        throw new MirrorError(409, 'Press connect first; a pairing code can only be requested while linking');
      }
      try {
        pairingCode = await current.requestPairingCode(phone);
      } catch (err) {
        logger.error(`[whatsapp] pairing code request failed: ${describe(err)}`);
        throw new MirrorError(503, 'WhatsApp did not issue a pairing code. Try again in a moment.');
      }
      return pairingCode;
    },

    async logout() {
      assertUsable();
      if (!(await takeLock())) throw new MirrorError(409, 'Another server instance holds the WhatsApp connection');
      const current = sock;
      generation++; // the close caused by logout must not trigger a reconnect
      let warning = null;
      try {
        if (current && state === 'open') await current.logout();
        else warning = 'Session removed here. Also remove the device under Linked devices on the phone.';
      } catch (err) {
        logger.error(`[whatsapp] logout request failed: ${describe(err)}`);
        warning = 'WhatsApp did not confirm the logout. Remove the device under Linked devices on the phone.';
      }
      dropSocket();
      await saving;
      await authStore.clear();
      me = null;
      await halt('logged_out', warning);
      return this.getStatus();
    },

    async close() {
      closed = true;
      clearTimeout(lockRetryTimer);
      if (!renewTimer && !sock) return;
      dropSocket();
      await saving;
      await releaseLock();
    },
  };
}
