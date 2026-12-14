/**
 * routes/autobackup.js — admin view of the automatic database backups (utils/autoBackup.js)
 *   GET  /api/admin/auto-backups                status + the last 30 backups
 *   POST /api/admin/auto-backups/run            back up right now
 *   GET  /api/admin/auto-backups/:id/download   the backup as a plain .db file (usable with "Restore Backup")
 */
const express = require('express');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const router = express.Router();
const { logAdminAction } = require('../utils/db');
const { requireAdmin } = require('../middleware/auth');
const autoBackup = require('../utils/autoBackup');
const log = require('../utils/logger');

router.get('/api/admin/auto-backups', requireAdmin, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(autoBackup.summary());
});

router.post('/api/admin/auto-backups/run', requireAdmin, async (req, res) => {
  try {
    const row = await autoBackup.runBackup({ reason: 'manual', by: req.user.id });
    logAdminAction(req.user.id, 'auto_backup_manual', 'system', row.id, row.file_name);
    res.json(autoBackup.summary());
  } catch (e) {
    res.status(e.code === 'BUSY' ? 409 : 500).json({ error: e.code === 'BUSY' ? e.message : `Backup failed: ${e.message}` });
  }
});

router.get('/api/admin/auto-backups/:id/download', requireAdmin, async (req, res) => {
  const row = autoBackup.getRow(req.params.id);
  if (!row || row.status === 'failed') return res.status(404).json({ error: 'Backup not found.' });
  try {
    const src = await autoBackup.openGz(row);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${row.file_name.replace(/\.gz$/, '')}"`);
    logAdminAction(req.user.id, 'auto_backup_downloaded', 'system', row.id, row.file_name);
    await pipeline(src, zlib.createGunzip(), res);
  } catch (e) {
    log.error(`[auto-backup] download failed (${row.file_name}): ${e.message}`);
    if (!res.headersSent) res.status(502).json({ error: `Could not read the backup: ${e.message}` });
    else res.destroy();
  }
});

module.exports = router;
