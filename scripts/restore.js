'use strict';
// Restore Crew Central from a backup folder.  See docs/BACKUP.md before using this.
//
//   node scripts/restore.js --verify <backup-folder>   test a backup without changing anything
//   node scripts/restore.js <backup-folder>            restore it (the app must be STOPPED first)
//
// A restore first moves the current database and uploads aside into data/pre-restore-<time>/ so nothing is lost.
const fs = require('fs');
const path = require('path');
const { verifyBackup } = require('../src/backup');

const args = process.argv.slice(2);
const verifyOnly = args[0] === '--verify';
const src = path.resolve(verifyOnly ? args[1] || '' : args[0] || '');
const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
if (!src || !fs.existsSync(path.join(src, 'crew-central.db'))) { console.error('Give the path of a backup folder (it contains crew-central.db and uploads/).'); process.exit(2); }

const v = verifyBackup(src);
console.log(`Backup ${v.backup}: integrity ${v.integrity}, ${v.users} employee records, ${v.records} records in total, ${v.filesChecked} of ${v.totalFiles} uploaded files spot-checked.`);
for (const p of v.problems) console.log(`  PROBLEM: ${p}`);
if (!v.ok) { console.error('This backup did not pass its checks. Nothing was restored.'); process.exit(1); }
if (verifyOnly) { console.log('Restore test passed. Nothing was changed.'); process.exit(0); }

const live = path.join(dataDir, 'crew-central.db');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const aside = path.join(dataDir, `pre-restore-${stamp}`);
fs.mkdirSync(aside, { recursive: true });
for (const f of ['crew-central.db', 'crew-central.db-wal', 'crew-central.db-shm']) if (fs.existsSync(path.join(dataDir, f))) fs.renameSync(path.join(dataDir, f), path.join(aside, f));
if (fs.existsSync(path.join(dataDir, 'uploads'))) fs.renameSync(path.join(dataDir, 'uploads'), path.join(aside, 'uploads'));
fs.copyFileSync(path.join(src, 'crew-central.db'), live);
fs.cpSync(path.join(src, 'uploads'), path.join(dataDir, 'uploads'), { recursive: true });
console.log(`Restored. The previous data was kept in ${aside}. Start Crew Central again and sign in to check.`);
