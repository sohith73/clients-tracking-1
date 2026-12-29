/**
 * Single connection lease. Two processes on one WhatsApp session kick each other
 * out and can corrupt its keys, so only the lease holder may connect.
 */
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';

export const LOCK_TTL_MS = 60_000;
export const LOCK_RENEW_MS = 20_000;
const LOCK_ID = 'whatsapp';

export const makeHolderId = () => `${hostname()}:${process.pid}:${randomBytes(3).toString('hex')}`;

export function createLock({ db, holder = makeHolderId(), ttlMs = LOCK_TTL_MS, now = () => Date.now() }) {
  const col = db.collection('wa_locks');
  return {
    holder,
    /** @returns {Promise<boolean>} true when this process now holds the lease */
    async acquire() {
      const at = now();
      try {
        await col.updateOne(
          { _id: LOCK_ID, $or: [{ holder }, { expiresAt: { $lte: new Date(at) } }] },
          { $set: { holder, expiresAt: new Date(at + ttlMs) } },
          { upsert: true },
        );
        return true;
      } catch (err) {
        if (err?.code === 11000) return false; // someone else holds a live lease
        throw err;
      }
    },
    /** @returns {Promise<boolean>} false when the lease was lost */
    async renew() {
      const res = await col.updateOne({ _id: LOCK_ID, holder }, { $set: { expiresAt: new Date(now() + ttlMs) } });
      return res.matchedCount === 1;
    },
    async release() {
      await col.deleteOne({ _id: LOCK_ID, holder });
    },
    async currentHolder() {
      const doc = await col.findOne({ _id: LOCK_ID });
      return doc && doc.expiresAt.getTime() > now() ? doc.holder : null;
    },
  };
}
