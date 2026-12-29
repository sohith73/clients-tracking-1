/**
 * Baileys auth state kept in MongoDB, encrypted at rest.
 * `wa_auth` holds the credentials document, `wa_auth_keys` one document per Signal key.
 */
import { BufferJSON, initAuthCreds, makeCacheableSignalKeyStore, proto } from 'baileys';

export function createAuthStore({ db, box, logger }) {
  const creds = db.collection('wa_auth');
  const keys = db.collection('wa_auth_keys');

  const encode = (value) => box.seal(JSON.stringify(value, BufferJSON.replacer));
  const decode = (sealed) => JSON.parse(box.open(sealed), BufferJSON.reviver);

  const keyStore = {
    async get(type, ids) {
      const out = {};
      const docs = await keys.find({ type, id: { $in: ids } }).toArray();
      for (const doc of docs) {
        let value = decode(doc.value);
        if (type === 'app-state-sync-key' && value) value = proto.Message.AppStateSyncKeyData.fromObject(value);
        out[doc.id] = value;
      }
      return out;
    },
    async set(data) {
      const ops = [];
      for (const [type, byId] of Object.entries(data)) {
        for (const [id, value] of Object.entries(byId || {})) {
          if (value === null || value === undefined) ops.push({ deleteOne: { filter: { type, id } } });
          else ops.push({ updateOne: { filter: { type, id }, update: { $set: { value: encode(value) } }, upsert: true } });
        }
      }
      if (ops.length) await keys.bulkWrite(ops, { ordered: true });
    },
  };

  async function readCreds() {
    const doc = await creds.findOne({ _id: 'creds' });
    return doc ? decode(doc.data) : null;
  }

  return {
    async ensureIndexes() {
      await keys.createIndex({ type: 1, id: 1 }, { unique: true });
    },
    /** True only once a phone has actually linked this session (not for a half finished pairing). */
    async isLinked() {
      return Boolean((await readCreds())?.account);
    },
    /** A fresh `{state, saveCreds}` pair for one socket. */
    async load() {
      const current = (await readCreds()) || initAuthCreds();
      return {
        state: { creds: current, keys: makeCacheableSignalKeyStore(keyStore, logger) },
        saveCreds: async () => {
          await creds.updateOne({ _id: 'creds' }, { $set: { data: encode(current) } }, { upsert: true });
        },
      };
    },
    async clear() {
      await Promise.all([creds.deleteMany({}), keys.deleteMany({})]);
    },
    keys: keyStore,
  };
}
