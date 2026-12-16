/**
 * NoteLoPettuko — canvas sync on (re)connect
 *
 * When the data channel opens, each side sends a `sync_hello` naming the
 * block ids it holds and the ids it has deleted this session (tombstones).
 * Each side then sends the peer only what the peer is missing and removes
 * what the peer deleted, so the two canvases converge on their union without
 * ever re-sending a file both sides already have.
 *
 * Pure functions, no DOM: unit-tested in test/session-sync.test.js.
 */

// Bounds on a peer-supplied hello so a malformed one can't grow work unbounded.
export const MAX_SYNC_IDS = 5000;
const VALID_ID = /^[A-Za-z0-9_-]{1,64}$/;

const cleanIds = (list) => {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const id of list) {
    if (typeof id === 'string' && VALID_ID.test(id)) out.push(id);
    if (out.length >= MAX_SYNC_IDS) break;
  }
  return out;
};

// `protocolVersion` lets a peer notice the other side runs a newer build
// (see PROTOCOL_VERSION in signaling.js). Absent in hellos from older builds.
export function buildHello(itemIds, tombstones, protocolVersion) {
  return {
    type: 'sync_hello',
    ids: cleanIds([...itemIds]),
    deleted: cleanIds([...tombstones]),
    ...(Number.isInteger(protocolVersion) ? { protocolVersion } : {})
  };
}

// True when the peer's hello says it speaks a newer protocol than we do.
export function peerIsNewer(hello, ownVersion) {
  const v = hello && hello.protocolVersion;
  return Number.isInteger(v) && v > ownVersion;
}

/**
 * @param {Iterable<string>} localIds   ids of blocks this side holds
 * @param {object} hello                the peer's sync_hello packet
 * @returns {{ toSend: string[], toDelete: string[] }}
 *   toSend   — local blocks the peer lacks (and hasn't deleted)
 *   toDelete — local blocks the peer deleted while we were apart
 */
export function planSync(localIds, hello) {
  const peerIds = new Set(cleanIds(hello && hello.ids));
  const peerDeleted = new Set(cleanIds(hello && hello.deleted));
  const toSend = [];
  const toDelete = [];
  for (const id of localIds) {
    if (peerDeleted.has(id)) toDelete.push(id);
    else if (!peerIds.has(id)) toSend.push(id);
  }
  return { toSend, toDelete };
}
