'use strict';
// Point-in-time backups of the database and uploaded files. Safe while the app is running.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

async function runBackup({ dataDir, backupDir = path.join(dataDir, 'backups'), keep = 30 }) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(backupDir, `crew-central-${stamp}`);
  fs.mkdirSync(path.join(dest, 'uploads'), { recursive: true });
  const db = new Database(path.join(dataDir, 'crew-central.db'), { readonly: true });
  await db.backup(path.join(dest, 'crew-central.db'));
  db.close();
  const up = path.join(dataDir, 'uploads');
  if (fs.existsSync(up)) fs.cpSync(up, path.join(dest, 'uploads'), { recursive: true });
  const check = new Database(path.join(dest, 'crew-central.db'), { readonly: true });
  const integrity = check.pragma('integrity_check', { simple: true });
  const users = check.prepare('SELECT COUNT(*) c FROM users').get().c;
  check.close();
  fs.writeFileSync(path.join(dest, 'BACKUP_INFO.txt'), `Crew Central backup\nCreated: ${new Date().toISOString()}\nIntegrity check: ${integrity}\nEmployee records: ${users}\n\nTo restore: stop the container, replace crew-central.db and the uploads folder in the data folder with these copies, then start it again.\n`);
  const all = fs.readdirSync(backupDir).filter((d) => d.startsWith('crew-central-')).sort();
  for (const old of all.slice(0, Math.max(0, all.length - keep))) fs.rmSync(path.join(backupDir, old), { recursive: true, force: true });
  return { dest, integrity, users };
}

function listBackups(backupDir) {
  if (!fs.existsSync(backupDir)) return [];
  return fs.readdirSync(backupDir).filter((d) => d.startsWith('crew-central-')).sort().reverse().map((d) => {
    let info = ''; try { info = fs.readFileSync(path.join(backupDir, d, 'BACKUP_INFO.txt'), 'utf8'); } catch { /* missing info */ }
    return { name: d, ok: /Integrity check: ok/.test(info), info };
  });
}

// Restore test: copies a backup into a scratch folder, opens it with the current version of Crew Central (exactly what
// a real restore does, including running any updates), checks integrity, compares record counts with the live
// database and re-checks the fingerprints of a sample of uploaded files. The live data is never touched.
function verifyBackup(backupPath, { liveDb, sample = 40 } = {}) {
  const os = require('os');
  const crypto = require('crypto');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-restore-test-'));
  const out = { backup: path.basename(backupPath), problems: [], tables: [], filesChecked: 0 };
  let db;
  try {
    fs.copyFileSync(path.join(backupPath, 'crew-central.db'), path.join(tmp, 'crew-central.db'));
    db = require('./db').open(tmp);
    out.integrity = db.pragma('integrity_check', { simple: true });
    if (out.integrity !== 'ok') out.problems.push(`Integrity check: ${out.integrity}`);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((t) => t.name);
    for (const t of tables) {
      const b = db.prepare(`SELECT COUNT(*) c FROM "${t}"`).get().c;
      let live = null;
      if (liveDb) { try { live = liveDb.prepare(`SELECT COUNT(*) c FROM "${t}"`).get().c; } catch { live = null; } }
      out.tables.push({ table: t, backup: b, live });
    }
    out.users = db.prepare('SELECT COUNT(*) c FROM users').get().c;
    out.records = out.tables.reduce((n, t) => n + t.backup, 0);
    const files = db.prepare('SELECT stored_name, sha256 FROM files ORDER BY RANDOM() LIMIT ?').all(sample);
    for (const f of files) {
      const fp = path.join(backupPath, 'uploads', path.basename(f.stored_name));
      out.filesChecked += 1;
      if (!fs.existsSync(fp)) { out.problems.push(`Uploaded file missing from backup: ${f.stored_name}`); continue; }
      const h = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
      if (h !== f.sha256) out.problems.push(`Uploaded file fingerprint does not match: ${f.stored_name}`);
    }
    out.totalFiles = db.prepare('SELECT COUNT(*) c FROM files').get().c;
  } catch (e) {
    out.problems.push(`Could not open the backup: ${e.message}`);
  } finally {
    try { if (db) db.close(); } catch { /* already closed */ }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  out.ok = out.problems.length === 0 && out.integrity === 'ok';
  return out;
}

module.exports = { runBackup, listBackups, verifyBackup };
