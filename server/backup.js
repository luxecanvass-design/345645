/**
 * Плановый бэкап SQLite (shop.db) в data/backups/
 */
const fs = require('fs');
const path = require('path');
const { DB_PATH, DATA_DIR } = require('./db');

const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const KEEP = Math.max(3, +(process.env.DB_BACKUP_KEEP || 14));
const INTERVAL_MS = Math.max(
  60 * 60 * 1000,
  (+(process.env.DB_BACKUP_HOURS || 6) || 6) * 60 * 60 * 1000
);

let timer = null;

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return [
    d.getFullYear(),
    p(d.getMonth() + 1),
    p(d.getDate()),
    '-',
    p(d.getHours()),
    p(d.getMinutes()),
    p(d.getSeconds())
  ].join('');
}

function pruneOld() {
  let files = [];
  try {
    files = fs.readdirSync(BACKUP_DIR)
      .filter((f) => /^shop-.*\.db$/i.test(f))
      .map((f) => ({ f, t: fs.statSync(path.join(BACKUP_DIR, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
  } catch (_) {
    return;
  }
  for (const x of files.slice(KEEP)) {
    try { fs.unlinkSync(path.join(BACKUP_DIR, x.f)); } catch (_) {}
  }
}

function backupSqlite(reason = 'schedule') {
  try {
    if (!fs.existsSync(DB_PATH)) {
      console.warn('[BACKUP] нет файла БД:', DB_PATH);
      return null;
    }
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const dest = path.join(BACKUP_DIR, `shop-${stamp()}.db`);
    fs.copyFileSync(DB_PATH, dest);
    pruneOld();
    console.log(`[BACKUP] ${reason} → ${dest}`);
    return dest;
  } catch (e) {
    console.error('[BACKUP] fail:', e.message);
    return null;
  }
}

function startBackupSchedule() {
  if (timer) return;
  if (process.env.DB_BACKUP === '0' || process.env.DB_BACKUP === 'false') {
    console.log('[BACKUP] OFF (DB_BACKUP=0)');
    return;
  }
  backupSqlite('boot');
  timer = setInterval(() => backupSqlite('schedule'), INTERVAL_MS);
  if (typeof timer.unref === 'function') timer.unref();
  console.log(`[BACKUP] every ${Math.round(INTERVAL_MS / 3600000)}h · keep ${KEEP}`);
}

module.exports = { backupSqlite, startBackupSchedule, BACKUP_DIR };
