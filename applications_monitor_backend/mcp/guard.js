/**
 * Read-only guard for the database tools of the Claude connector.
 *
 * - Only allowlisted collections can be read (DEFAULT_COLLECTIONS, or MCP_DB_COLLECTIONS to replace it).
 * - Secret-looking fields (passwords, tokens, hashes, app passwords) are removed from every result,
 *   and a query may not filter, sort, project or group on them, so they cannot be guessed either.
 * - Operators that run code or write ($where, $function, $accumulator, $out, $merge) are refused.
 */
import mongoose from 'mongoose';

const { EJSON } = mongoose.mongo.BSON;

/** Business data the team reads every day. Auth, session and mail-password collections stay out. */
export const DEFAULT_COLLECTIONS = [
  'dashboardtrackings', 'users', 'profiles', 'jobdbs', 'onboardingjobs', 'tracking_portal_users',
  'clienttodos', 'clientoperations', 'calllogs', 'clientemaillogs', 'operations', 'dashboard_managers',
  'paidnotices', 'jobaddreports', 'jobaddruns', 'campaignbookings', 'discordclientthreads',
  'wa_groups', 'wa_history', 'wa_signals', 'wa_mirrored',
];

/** Field names that hold a secret anywhere in a document. Matched per path segment. */
export const SECRET_KEY = /pass(word|wd|code)?$|passwordhash|secret|token|apikey|api_key|hash(ed)?$|cookie|privatekey|private_key|^otp$|otpcode|^auth$|creds?$/i;

const BLOCKED_OPERATORS = new Set(['$where', '$function', '$accumulator', '$out', '$merge', '$unionWith', '$graphLookup', '$expr', '$jsonSchema', '$objectToArray', '$getField', '$setField', '$unsetField', '$currentOp', '$collStats', '$indexStats', '$planCacheStats', '$listSessions']);
const ALLOWED_STAGES = new Set([
  '$match', '$group', '$sort', '$limit', '$skip', '$project', '$count', '$unwind', '$addFields', '$set',
  '$unset', '$lookup', '$sortByCount', '$bucket', '$bucketAuto', '$facet', '$replaceRoot', '$sample',
]);

export class GuardError extends Error {}

const secretPath = (path) => String(path).split('.').some((seg) => SECRET_KEY.test(seg));

export function allowedCollections(env = process.env.MCP_DB_COLLECTIONS) {
  const list = String(env || '').split(',').map((s) => s.trim()).filter(Boolean);
  return new Set(list.length ? list : DEFAULT_COLLECTIONS);
}

export function assertCollection(name, allowed) {
  if (!allowed.has(name)) {
    throw new GuardError(`Collection "${name}" is not readable through this connector. Readable: ${[...allowed].sort().join(', ')}`);
  }
}

/**
 * Walks a filter, projection, sort or pipeline and refuses secret fields and blocked operators.
 * Checks keys, and string values that reference a field ("$password").
 */
export function assertSafe(value, allowed, where = 'query') {
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (typeof node === 'string') {
      if (node.startsWith('$') && !node.startsWith('$$') && secretPath(node.slice(1))) {
        throw new GuardError(`${where} references a protected field (${node})`);
      }
      return;
    }
    if (!node || typeof node !== 'object' || node instanceof Date || node._bsontype) return;
    for (const [key, child] of Object.entries(node)) {
      if (BLOCKED_OPERATORS.has(key)) throw new GuardError(`${key} is not allowed through this connector`);
      if (key === '$lookup' && child && typeof child === 'object') {
        assertCollection(child.from, allowed);
        for (const f of [child.localField, child.foreignField]) {
          if (f && secretPath(f)) throw new GuardError(`${where} joins on a protected field (${f})`);
        }
      }
      if (!key.startsWith('$') && secretPath(key)) throw new GuardError(`${where} uses a protected field (${key})`);
      walk(child);
    }
  };
  walk(value);
}

export function assertPipeline(pipeline, allowed) {
  if (!Array.isArray(pipeline) || !pipeline.length) throw new GuardError('pipeline must be a non-empty array of stages');
  const checkStages = (stages) => {
    for (const stage of stages) {
      const keys = Object.keys(stage || {});
      if (keys.length !== 1 || !ALLOWED_STAGES.has(keys[0])) {
        throw new GuardError(`Stage ${keys.join(',') || '(empty)'} is not allowed. Allowed: ${[...ALLOWED_STAGES].join(', ')}`);
      }
      if (keys[0] === '$facet') Object.values(stage.$facet || {}).forEach((sub) => Array.isArray(sub) && checkStages(sub));
      if (keys[0] === '$lookup' && Array.isArray(stage.$lookup.pipeline)) checkStages(stage.$lookup.pipeline);
    }
  };
  checkStages(pipeline);
  assertSafe(pipeline, allowed, 'pipeline');
}

/** Extended JSON in ({"$date": ...}, {"$oid": ...}) to real Dates and ObjectIds. */
export function fromJson(value) {
  if (value === undefined || value === null) return value;
  return EJSON.deserialize(value, { relaxed: true });
}

/** Removes secret fields at any depth and turns BSON types into plain JSON. */
export function redact(doc) {
  const plain = EJSON.serialize(doc, { relaxed: true });
  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    if (Object.keys(node).length === 1 && (node.$oid || node.$date)) return node.$oid || node.$date;
    const out = {};
    for (const [key, child] of Object.entries(node)) out[key] = SECRET_KEY.test(key) ? '[hidden]' : walk(child);
    return out;
  };
  return walk(plain);
}
