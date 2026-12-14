/**
 * routes/hardcopy.js — admin checklist of HARD COPY requirements per resident (+ e-mail reminders)
 *   GET    /api/admin/hardcopy                      { requirements, residents:[{…, received:{reqId:{at,by,note}}}] }
 *   POST   /api/admin/hardcopy/requirements         { label }              add a requirement
 *   PUT    /api/admin/hardcopy/requirements/:id     { label?, isActive? }  rename / hide / restore
 *   PUT    /api/admin/hardcopy/:userId/:reqId       { received: bool, note? }  tick / untick
 *   POST   /api/admin/hardcopy/remind               { userIds?: [] }  e-mail residents who still miss items (default: all)
 */
const express = require('express');
const router  = express.Router();
const { db, genId, logAdminAction } = require('../utils/db');
const { requireAdmin } = require('../middleware/auth');
const { sendHardcopyReminderEmail } = require('../utils/emailService');
const log = require('../utils/logger');

const MAX_REMINDERS_PER_CALL = 300;

function activeRequirements() {
  return db.prepare('SELECT id,label,sort_order,is_active FROM hardcopy_requirements ORDER BY is_active DESC, sort_order, created_at').all()
    .map(r => ({ id: r.id, label: r.label, isActive: !!r.is_active }));
}
function residentRows() {
  return db.prepare(`
    SELECT u.id, u.first_name, u.middle_name, u.last_name, u.email, u.permanent_address, u.avatar,
           dr.room_number, ba.bed_number
    FROM users u
    LEFT JOIN bed_assignments ba ON ba.user_id=u.id
    LEFT JOIN dorm_rooms dr ON dr.id=ba.room_id
    WHERE u.account_status='approved' AND u.is_active=1 AND u.role='user'
    ORDER BY u.last_name COLLATE NOCASE, u.first_name COLLATE NOCASE`).all();
}
function receivedMap() {
  const map = {};
  db.prepare('SELECT user_id, requirement_id, received_at, received_by, note FROM hardcopy_submissions').all()
    .forEach(r => { (map[r.user_id] ||= {})[r.requirement_id] = { at: r.received_at, by: r.received_by || '', note: r.note || '' }; });
  return map;
}

router.get('/api/admin/hardcopy', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const received = receivedMap();
  res.json({
    requirements: activeRequirements(),
    residents: residentRows().map(r => ({
      id: r.id, firstName: r.first_name, middleName: r.middle_name || '', lastName: r.last_name, email: r.email,
      avatar: r.avatar || '', permanentAddress: r.permanent_address || '',
      roomNumber: r.room_number || '', bedNumber: r.bed_number || '',
      received: received[r.id] || {},
    })),
  });
});

router.post('/api/admin/hardcopy/requirements', requireAdmin, (req, res) => {
  const label = String(req.body?.label || '').trim().slice(0, 120);
  if (!label) return res.status(400).json({ error: 'Requirement name is required.' });
  if (db.prepare('SELECT 1 FROM hardcopy_requirements WHERE lower(label)=lower(?)').get(label))
    return res.status(409).json({ error: 'That requirement already exists.' });
  const id = genId();
  const next = (db.prepare('SELECT MAX(sort_order) AS m FROM hardcopy_requirements').get().m || 0) + 1;
  db.prepare('INSERT INTO hardcopy_requirements (id,label,sort_order) VALUES (?,?,?)').run(id, label, next);
  logAdminAction(req.user.id, 'hardcopy_requirement_add', 'hardcopy', id, label);
  res.status(201).json({ requirements: activeRequirements() });
});

router.put('/api/admin/hardcopy/requirements/:id', requireAdmin, (req, res) => {
  const row = db.prepare('SELECT * FROM hardcopy_requirements WHERE id=?').get(req.params.id);
  if (!row) return res.status(404).json({ error: 'Requirement not found.' });
  const label = req.body?.label !== undefined ? String(req.body.label).trim().slice(0, 120) : row.label;
  if (!label) return res.status(400).json({ error: 'Requirement name is required.' });
  const isActive = req.body?.isActive !== undefined ? (req.body.isActive ? 1 : 0) : row.is_active;
  db.prepare('UPDATE hardcopy_requirements SET label=?, is_active=? WHERE id=?').run(label, isActive, row.id);
  logAdminAction(req.user.id, 'hardcopy_requirement_edit', 'hardcopy', row.id, `${row.label} → ${label}${isActive ? '' : ' (hidden)'}`);
  res.json({ requirements: activeRequirements() });
});

router.put('/api/admin/hardcopy/:userId/:reqId', requireAdmin, (req, res) => {
  const { userId, reqId } = req.params;
  const u = db.prepare(`SELECT id, first_name, last_name FROM users WHERE id=? AND role='user'`).get(userId);
  const r = db.prepare('SELECT id,label FROM hardcopy_requirements WHERE id=?').get(reqId);
  if (!u || !r) return res.status(404).json({ error: 'Resident or requirement not found.' });
  if (req.body?.received) {
    const note = String(req.body.note || '').trim().slice(0, 200);
    db.prepare(`INSERT INTO hardcopy_submissions (user_id,requirement_id,received_by,note) VALUES (?,?,?,?)
                ON CONFLICT(user_id,requirement_id) DO UPDATE SET received_by=excluded.received_by, note=excluded.note`)
      .run(userId, reqId, req.user.id, note);
  } else {
    db.prepare('DELETE FROM hardcopy_submissions WHERE user_id=? AND requirement_id=?').run(userId, reqId);
  }
  logAdminAction(req.user.id, req.body?.received ? 'hardcopy_received' : 'hardcopy_unmarked', 'user', userId, `${r.label} — ${u.first_name} ${u.last_name}`);
  const row = db.prepare('SELECT received_at, received_by, note FROM hardcopy_submissions WHERE user_id=? AND requirement_id=?').get(userId, reqId);
  res.json({ received: row ? { at: row.received_at, by: row.received_by || '', note: row.note || '' } : null });
});

router.post('/api/admin/hardcopy/remind', requireAdmin, async (req, res) => {
  const reqs = activeRequirements().filter(r => r.isActive);
  if (!reqs.length) return res.status(400).json({ error: 'No active requirements to remind about.' });
  const received = receivedMap();
  const only = Array.isArray(req.body?.userIds) ? new Set(req.body.userIds.map(String)) : null;
  const targets = residentRows()
    .filter(r => !only || only.has(r.id))
    .map(r => ({ r, missing: reqs.filter(q => !received[r.id]?.[q.id]).map(q => q.label) }))
    .filter(t => t.missing.length && t.r.email);
  if (!targets.length) return res.json({ sent: 0, failed: 0, skipped: 0, message: 'Everyone selected has already submitted all requirements.' });
  const batch = targets.slice(0, MAX_REMINDERS_PER_CALL);
  let sent = 0, failed = 0;
  for (const t of batch) {
    try {
      const out = await sendHardcopyReminderEmail(t.r.email, t.r.first_name, t.missing);
      if (out && out.success === false) failed++; else sent++;
    } catch (e) { failed++; log.warn(`[hardcopy] reminder failed for user ${t.r.id}: ${e.message}`); }
  }
  logAdminAction(req.user.id, 'hardcopy_reminders_sent', 'hardcopy', null, `sent=${sent} failed=${failed} of ${targets.length}`);
  res.json({ sent, failed, skipped: targets.length - batch.length });
});

module.exports = router;
