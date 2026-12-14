/**
 * utils/presence.js — who is online + "last active" (Messenger-style).
 *
 * • A resident is online while at least one of their sockets is connected (multi-tab / multi-device safe).
 * • This app is multi-page, so every navigation drops and re-opens a socket. Going offline therefore waits
 *   GRACE_MS before it is announced / saved, so page changes and brief mobile network drops don't flicker.
 * • last_seen_at (UTC ISO) is stored in the users table when a resident really goes offline.
 * • show_active_status = 0 hides a resident from other RESIDENTS. Admins always see everyone (dorm monitoring).
 * • Who may see whom: friends and DM partners (and admins). Never everyone.
 */
const { db } = require('./db');
const log = require('./logger');

const GRACE_MS = 15 * 1000;
const sockets = new Map();   // userId -> Set(socketId)
const timers  = new Map();   // userId -> offline grace timer
let io = null;

const isOnline = (id) => (sockets.get(id)?.size || 0) > 0;

function audienceOf(userId) {
  const ids = new Set();
  try {
    db.prepare(`SELECT user_a, user_b FROM friendships WHERE status='friends' AND (user_a=? OR user_b=?)`)
      .all(userId, userId).forEach(r => ids.add(r.user_a === userId ? r.user_b : r.user_a));
    db.prepare(`SELECT DISTINCT CASE WHEN sender_id=? THEN receiver_id ELSE sender_id END AS p
                FROM messages WHERE sender_id=? OR receiver_id=?`).all(userId, userId, userId).forEach(r => r.p && ids.add(r.p));
  } catch (e) { log.warn(`[presence] audience lookup failed: ${e.message}`); }
  return ids;
}

function emitChange(userId, online, lastSeenAt) {
  if (!io) return;
  const hidden = db.prepare('SELECT show_active_status AS s FROM users WHERE id=?').get(userId)?.s === 0;
  const payload = { userId, online, lastSeenAt: lastSeenAt || null };
  io.to('presence-admins').emit('presence:update', payload);  // verified admins always
  if (hidden) return;
  audienceOf(userId).forEach(id => io.to(`user:${id}`).emit('presence:update', payload));
}

function connect(userId, socketId) {
  if (!userId) return;
  clearTimeout(timers.get(userId)); timers.delete(userId);
  const set = sockets.get(userId) || new Set();
  const wasOnline = set.size > 0;
  set.add(socketId); sockets.set(userId, set);
  if (!wasOnline) emitChange(userId, true, null);
}

function disconnect(userId, socketId) {
  if (!userId) return;
  const set = sockets.get(userId);
  if (!set) return;
  set.delete(socketId);
  if (set.size > 0) return;
  sockets.delete(userId);
  const leftAt = new Date().toISOString();
  clearTimeout(timers.get(userId));
  timers.set(userId, setTimeout(() => {
    timers.delete(userId);
    if (isOnline(userId)) return;                // came back during the grace period
    try { db.prepare('UPDATE users SET last_seen_at=? WHERE id=?').run(leftAt, userId); }
    catch (e) { log.warn(`[presence] last_seen write failed: ${e.message}`); }
    emitChange(userId, false, leftAt);
  }, GRACE_MS));
}

/** Presence of one user as seen by a viewer (hidden → looks offline with no timestamp). */
function snapshot(row, viewerIsAdmin) {
  const hidden = row.show_active_status === 0 && !viewerIsAdmin;
  if (hidden) return { online: false, lastSeenAt: null, hidden: true };
  const online = isOnline(row.id);
  return { online, lastSeenAt: online ? null : (row.last_seen_at || null), hidden: false };
}

module.exports = { init: (server) => { io = server; }, connect, disconnect, isOnline, snapshot, audienceOf };
