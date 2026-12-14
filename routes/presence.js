/**
 * routes/presence.js — online status / "last active"
 *   GET /api/presence/friends          friends + people I've messaged, with online / lastSeenAt (online first)
 *   GET /api/presence/lookup?ids=a,b   same for specific ids (only friends / DM partners; admins: anyone)
 *   PUT /api/presence/setting          { showActiveStatus: boolean } — hide/show my activity from other residents
 *   GET /api/admin/presence            admin: every approved resident's presence + online count
 */
const express = require('express');
const router  = express.Router();
const { db } = require('../utils/db');
const { requireAuth, requireAdmin } = require('../middleware/auth');
const presence = require('../utils/presence');

const isAdmin = (u) => u && (u.role === 'admin' || u.role === 'superadmin');
const pub = (r, viewerIsAdmin) => ({
  id: r.id, firstName: r.first_name, lastName: r.last_name, username: r.username, avatar: r.avatar || '',
  ...presence.snapshot(r, viewerIsAdmin),
});
const COLS = 'id, first_name, last_name, username, avatar, last_seen_at, show_active_status';

router.get('/api/presence/friends', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const ids = [...presence.audienceOf(req.user.id)];
  const me = db.prepare('SELECT show_active_status AS s FROM users WHERE id=?').get(req.user.id);
  if (!ids.length) return res.json({ users: [], showActiveStatus: me?.s !== 0 });
  const rows = db.prepare(`SELECT ${COLS} FROM users WHERE account_status='approved' AND is_active=1 AND id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  const users = rows.map(r => pub(r, false)).filter(u => !u.hidden);
  users.sort((a, b) => (b.online - a.online) || String(b.lastSeenAt || '').localeCompare(String(a.lastSeenAt || '')));
  res.json({ users, showActiveStatus: me?.s !== 0 });
});

router.get('/api/presence/lookup', requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const want = String(req.query.ids || '').split(',').map(s => s.trim()).filter(Boolean).slice(0, 50);
  const admin = isAdmin(req.user);
  const allowed = admin ? new Set(want) : new Set(want.filter(id => presence.audienceOf(req.user.id).has(id)));
  if (!allowed.size) return res.json({ users: [] });
  const list = [...allowed];
  const rows = db.prepare(`SELECT ${COLS} FROM users WHERE id IN (${list.map(() => '?').join(',')})`).all(...list);
  res.json({ users: rows.map(r => pub(r, admin)) });
});

router.put('/api/presence/setting', requireAuth, (req, res) => {
  const show = req.body && req.body.showActiveStatus === false ? 0 : 1;
  db.prepare('UPDATE users SET show_active_status=? WHERE id=?').run(show, req.user.id);
  res.json({ showActiveStatus: show === 1 });
});

router.get('/api/admin/presence', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const rows = db.prepare(`SELECT ${COLS}, role FROM users WHERE account_status='approved' AND is_active=1`).all();
  const users = rows.map(r => ({ id: r.id, role: r.role, ...presence.snapshot(r, true) }));
  res.json({ users, onlineCount: users.filter(u => u.online && u.role !== 'admin').length });
});

module.exports = router;
