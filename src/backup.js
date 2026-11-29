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

module.exports = { runBackup, listBackups };
