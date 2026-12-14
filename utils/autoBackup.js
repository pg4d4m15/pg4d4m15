/**
 * utils/autoBackup.js — scheduled, off-site database backups.
 *
 * Why: the Railway volume (and the Railway account) is a single point of failure. Every backup is:
 *   1. a consistent hot snapshot of the live DB (SQLite backup API), verified (integrity_check + users table)
 *   2. gzip-compressed
 *   3. uploaded to Cloudinary as a PRIVATE ("authenticated") raw file — never a public URL, because the
 *      database holds resident personal data (Data Privacy Act of 2012)
 *   4. also copied to DATA_DIR/auto-backups (newest 3 kept) for fast local restores
 * The list of backups lives in the small archive-registry DB (db_archives_registry.db), NOT in connecthub.db,
 * so restoring an older database never erases the backup history.
 *
 * Schedule: once a day at BACKUP_HOUR (Asia/Manila, default 02:00). The check runs every 30 min and at boot
 * (after 2 min), so a missed slot is made up after a restart. If the newest good backup is >36 h old it runs
 * again (at most every 3 h). Env: BACKUP_ENABLED=0 to disable, BACKUP_HOUR (0-23), BACKUP_KEEP (default 14, min 3).
 */
'use strict';
const fs    = require('fs');
const path  = require('path');
const os    = require('os');
const zlib  = require('zlib');
const https = require('https');
const { pipeline } = require('stream/promises');
const Database = require('better-sqlite3');
const cloudinary = require('cloudinary').v2;
const { liveDb, archiveRegistryDb: reg, genId } = require('./db');
const { toCloudinary, hasCloudinary } = require('../middleware/upload');
const log = require('./logger');

const ENABLED    = !['0', 'false', 'off'].includes(String(process.env.BACKUP_ENABLED || '1').toLowerCase());
const HOUR       = Math.min(23, Math.max(0, parseInt(process.env.BACKUP_HOUR || '2', 10) || 0));
const KEEP       = Math.max(3, parseInt(process.env.BACKUP_KEEP || '14', 10) || 14);
const LOCAL_KEEP = 3;
const STALE_MS   = 36 * 3600 * 1000;
const RETRY_MS   = 3 * 3600 * 1000;
const DATA_DIR   = process.env.DATA_DIR || path.join(__dirname, '..');
const LOCAL_DIR  = path.join(DATA_DIR, 'auto-backups');
const FOLDER     = 'pga-damis/auto-backups';

reg.exec(`
  CREATE TABLE IF NOT EXISTS auto_backups (
    id         TEXT PRIMARY KEY,
    created_at TEXT DEFAULT (datetime('now')),
    reason     TEXT DEFAULT '',
    status     TEXT NOT NULL,            -- ok | local_only | failed
    error      TEXT DEFAULT '',
    file_name  TEXT DEFAULT '',
    size_bytes INTEGER DEFAULT 0,        -- compressed
    raw_bytes  INTEGER DEFAULT 0,        -- uncompressed .db
    storage    TEXT DEFAULT '',          -- cloudinary | local
    public_id  TEXT DEFAULT '',
    local_path TEXT DEFAULT '',
    user_count INTEGER DEFAULT 0,
    created_by TEXT DEFAULT ''
  );
`);

let running = false;
const toMs   = (s) => (s ? Date.parse(String(s).replace(' ', 'T') + 'Z') : 0);
const manila = (ms) => {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).reduce((a, x) => (a[x.type] = x.value, a), {});
  return { ymd: `${p.year}-${p.month}-${p.day}`, hour: parseInt(p.hour, 10) };
};
const newest = (where) => reg.prepare(`SELECT * FROM auto_backups ${where} ORDER BY created_at DESC, rowid DESC LIMIT 1`).get();

function insertRow(r) {
  reg.prepare(`INSERT INTO auto_backups (id,reason,status,error,file_name,size_bytes,raw_bytes,storage,public_id,local_path,user_count,created_by)
               VALUES (@id,@reason,@status,@error,@file_name,@size_bytes,@raw_bytes,@storage,@public_id,@local_path,@user_count,@created_by)`)
    .run({ error: '', file_name: '', size_bytes: 0, raw_bytes: 0, storage: '', public_id: '', local_path: '', user_count: 0, created_by: '', ...r });
  return reg.prepare('SELECT * FROM auto_backups WHERE id=?').get(r.id);
}

async function prune() {
  const good = reg.prepare(`SELECT * FROM auto_backups WHERE status IN ('ok','local_only') ORDER BY created_at DESC, rowid DESC`).all();
  for (const row of good.slice(KEEP)) {
    try {
      if (row.public_id) await cloudinary.uploader.destroy(row.public_id, { resource_type: 'raw', type: 'authenticated', invalidate: true });
      if (row.local_path) fs.rmSync(row.local_path, { force: true });
      reg.prepare('DELETE FROM auto_backups WHERE id=?').run(row.id);
    } catch (e) { log.warn(`[auto-backup] could not prune ${row.file_name}: ${e.message}`); }
  }
  good.slice(LOCAL_KEEP, KEEP).forEach((row) => {            // free volume space: older copies stay in the cloud only
    if (!row.local_path) return;
    try { fs.rmSync(row.local_path, { force: true }); reg.prepare("UPDATE auto_backups SET local_path='' WHERE id=?").run(row.id); } catch (_) {}
  });
  reg.prepare(`DELETE FROM auto_backups WHERE status='failed' AND id NOT IN (SELECT id FROM auto_backups WHERE status='failed' ORDER BY created_at DESC LIMIT 20)`).run();
}

async function runBackup({ reason = 'scheduled', by = '' } = {}) {
  if (running) { const e = new Error('A backup is already running.'); e.code = 'BUSY'; throw e; }
  running = true;
  const id = genId();
  const stamp  = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const fileName = `damis-auto-${stamp}.db.gz`;
  const tmpDb = path.join(os.tmpdir(), `damis-auto-${stamp}.db`);
  const tmpGz = `${tmpDb}.gz`;
  try {
    await liveDb.backup(tmpDb);                               // consistent even while residents are writing
    const chk = new Database(tmpDb, { readonly: true });
    let userCount = 0;
    try {
      const ok = chk.pragma('integrity_check', { simple: true });
      if (ok !== 'ok') throw new Error(`snapshot failed integrity_check: ${ok}`);
      userCount = chk.prepare('SELECT COUNT(*) AS c FROM users').get().c;
    } finally { chk.close(); }
    const rawBytes = fs.statSync(tmpDb).size;
    await pipeline(fs.createReadStream(tmpDb), zlib.createGzip({ level: 9 }), fs.createWriteStream(tmpGz));
    const sizeBytes = fs.statSync(tmpGz).size;

    fs.mkdirSync(LOCAL_DIR, { recursive: true });
    const localPath = path.join(LOCAL_DIR, fileName);
    fs.copyFileSync(tmpGz, localPath);

    let status = 'local_only', storage = 'local', publicId = '', error = '';
    if (hasCloudinary) {
      try {
        const up = await toCloudinary(fs.readFileSync(tmpGz), FOLDER, { resource_type: 'raw', type: 'authenticated', public_id: fileName });
        status = 'ok'; storage = 'cloudinary'; publicId = up.public_id;
      } catch (e) {
        error = `Cloud upload failed: ${e.message}`;
        log.error(`⚠ [auto-backup] ${error} — only the local copy exists!`);
      }
    } else {
      error = 'Cloudinary is not configured — this copy is only on the Railway volume.';
      log.warn(`[auto-backup] ${error}`);
    }
    const row = insertRow({ id, reason, status, error, file_name: fileName, size_bytes: sizeBytes, raw_bytes: rawBytes, storage, public_id: publicId, local_path: localPath, user_count: userCount, created_by: by });
    log.success(`💾 [auto-backup] ${fileName} — ${(rawBytes / 1048576).toFixed(2)} MB → ${(sizeBytes / 1048576).toFixed(2)} MB gz, ${userCount} users, ${storage} (${reason})`);
    await prune();
    return row;
  } catch (e) {
    log.error(`❌ [auto-backup] FAILED (${reason}): ${e.message}`);
    try { insertRow({ id, reason, status: 'failed', error: String(e.message).slice(0, 300), file_name: fileName, created_by: by }); } catch (_) {}
    throw e;
  } finally {
    running = false;
    fs.rm(tmpDb, { force: true }, () => {}); fs.rm(tmpGz, { force: true }, () => {});
  }
}

function isDue(now = Date.now()) {
  const last = newest('');
  if (!last) return { due: true, why: 'first backup' };
  const lastOk = newest("WHERE status='ok'");
  const lastTry = toMs(last.created_at), lastOkMs = lastOk ? toMs(lastOk.created_at) : 0;
  if (now - lastOkMs > STALE_MS && now - lastTry > RETRY_MS) return { due: true, why: 'overdue' };
  const m = manila(now);
  if (m.hour >= HOUR && manila(lastTry).ymd !== m.ymd) return { due: true, why: 'scheduled' };
  return { due: false };
}

const pub = (r) => ({
  id: r.id, createdAt: toMs(r.created_at) ? new Date(toMs(r.created_at)).toISOString() : null, reason: r.reason, status: r.status,
  error: r.error || '', fileName: r.file_name, sizeBytes: r.size_bytes, rawBytes: r.raw_bytes, storage: r.storage, userCount: r.user_count,
  downloadable: !!(r.local_path && fs.existsSync(r.local_path)) || !!r.public_id,
});

function summary() {
  const lastOk = newest("WHERE status='ok'"), last = newest('');
  const okMs = lastOk ? toMs(lastOk.created_at) : 0;
  return {
    enabled: ENABLED, hour: HOUR, keep: KEEP, cloud: hasCloudinary, running,
    lastOkAt: okMs ? new Date(okMs).toISOString() : null,
    lastAttempt: last ? pub(last) : null,
    stale: ENABLED && (!okMs || Date.now() - okMs > STALE_MS),
    backups: reg.prepare('SELECT * FROM auto_backups ORDER BY created_at DESC, rowid DESC LIMIT 30').all().map(pub),
  };
}

function getRow(id) { return reg.prepare('SELECT * FROM auto_backups WHERE id=?').get(id); }

/** Readable stream of the stored .db.gz (local copy first, otherwise a signed private Cloudinary URL). */
function openGz(row) {
  if (row.local_path && fs.existsSync(row.local_path)) return Promise.resolve(fs.createReadStream(row.local_path));
  if (!row.public_id) return Promise.reject(new Error('This backup file is no longer available.'));
  const url = cloudinary.url(row.public_id, { resource_type: 'raw', type: 'authenticated', sign_url: true, secure: true });
  return new Promise((resolve, reject) => {
    https.get(url, (r) => {
      if (r.statusCode !== 200) { r.resume(); return reject(new Error(`Cloud storage answered HTTP ${r.statusCode}.`)); }
      resolve(r);
    }).on('error', reject);
  });
}

function start() {
  if (!ENABLED) return log.warn('Auto backup is DISABLED (BACKUP_ENABLED=0).');
  if (!hasCloudinary) log.warn('Auto backup: Cloudinary is not configured — copies stay on the same volume only (no protection if the volume or account is lost).');
  const tick = async () => {
    try {
      const d = isDue();
      if (d.due && !running) { log.info(`[auto-backup] running (${d.why})`); await runBackup({ reason: d.why }); }
    } catch (e) { /* already logged + recorded in runBackup */ }
  };
  setTimeout(tick, 2 * 60 * 1000);
  setInterval(tick, 30 * 60 * 1000);
  log.info(`Auto backup scheduler started — daily after ${String(HOUR).padStart(2, '0')}:00 Manila time, keeping ${KEEP} (${hasCloudinary ? 'Cloudinary + volume' : 'volume only'})`);
}

module.exports = { start, runBackup, summary, getRow, openGz, isDue };
